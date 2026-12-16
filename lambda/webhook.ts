import { DescribeExecutionCommand, ExecutionAlreadyExists, SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import type { APIGatewayProxyStructuredResultV2, LambdaFunctionURLEvent } from 'aws-lambda';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { DEFAULT_RUNNER_SIZE, RUNNER_SIZES, runnerTypeSpec, type RunnerSize, type RunnerType } from '../lib/config';
import { githubTargetsFromEnvironment, targetForRepository, type GitHubTargets } from './github-target';
import { getSecretString } from './secret';
import type { RunnerRequest } from './types';

export interface WebhookConfig {
  /**
   * runner の登録先。この一覧の repository のジョブだけを扱う。
   * App を入れただけの、一覧に無い repository のジョブでは起動しない (起動すると、そのジョブのコードがこのアカウントで動く)
   */
  readonly targets: GitHubTargets;
  /** runner 名の先頭に付ける名前 (projectName) */
  readonly runnerNamePrefix: string;
  /** 小文字のラベル → runner の種類とサイズ。このラベルを runs-on に含むジョブだけ runner を起動する */
  readonly labels: Readonly<Record<string, RunnerVariant>>;
}

export interface RunnerVariant {
  readonly type: RunnerType;
  readonly size: RunnerSize;
}

export type JobDecision = { readonly launch: RunnerRequest; readonly type: RunnerType } | { readonly ignore: string };

/** X-Hub-Signature-256 (`sha256=<hex>`) を webhook secret で検証する */
export function verifySignature(body: string, header: string | undefined, secret: string): boolean {
  // secret が空なら誰でも署名を作れるので、何も受け付けない
  if (!secret || !header?.startsWith('sha256=')) {
    return false;
  }
  const expected = Buffer.from(createHmac('sha256', secret).update(body).digest('hex'));
  const actual = Buffer.from(header.slice('sha256='.length));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

interface WorkflowJobPayload {
  action?: string;
  repository?: { full_name?: string };
  workflow_job?: { id?: number; run_id?: number; run_attempt?: number; labels?: unknown };
}

export function decide(eventName: string | undefined, payload: WorkflowJobPayload, config: WebhookConfig): JobDecision {
  if (eventName !== 'workflow_job' || payload.action !== 'queued') {
    return { ignore: `Ignored event: ${eventName}/${payload.action}` };
  }
  const fullName = payload.repository?.full_name ?? '';
  const target = targetForRepository(config.targets, fullName);
  if (target === undefined) {
    return { ignore: `Ignored repository: ${fullName}` };
  }
  const job = payload.workflow_job;
  const labels = Array.isArray(job?.labels) ? job.labels.filter((l): l is string => typeof l === 'string') : [];
  // runs-on がちょうど [self-hosted, <projectName>-<runner の種類>[-<サイズ>]] のジョブだけを扱う。
  // ラベルを足せるようにすると、ラベルの多いジョブ用の runner が少ないジョブを取り、元のジョブが取り残される
  // (サイズを 3 つ目のラベルにしないのも同じ理由)
  const lower = new Set(labels.map((l) => l.toLowerCase()));
  const runnerLabel = [...lower].find((l) => l !== 'self-hosted');
  const variant = runnerLabel === undefined ? undefined : new Map(Object.entries(config.labels)).get(runnerLabel);
  const spec = variant === undefined ? undefined : runnerTypeSpec(variant.type);
  // deploy の途中でコードと環境変数の版がずれ、種類やサイズの名前が合わないときも起動しない
  if (
    lower.size !== 2 ||
    !lower.has('self-hosted') ||
    runnerLabel === undefined ||
    variant === undefined ||
    spec === undefined ||
    !RUNNER_SIZES.includes(variant.size)
  ) {
    return { ignore: `Ignored labels: ${JSON.stringify(labels)}` };
  }
  const { type, size } = variant;
  // runner は決まった表記 (<projectName>-<小文字の種類とサイズ>) のラベルで登録し、runner 名にも使う
  const name = config.runnerNamePrefix + runnerLabel.slice(config.runnerNamePrefix.length);
  if (typeof job?.id !== 'number' || typeof job.run_id !== 'number') {
    return { ignore: 'workflow_job has no id / run_id' };
  }
  const runAttempt = job.run_attempt ?? 1;
  return {
    launch: {
      ...spec,
      // runner はジョブの repository に登録する (一覧の表記にする)
      repo: target.repo,
      size,
      jobId: job.id,
      runId: job.run_id,
      runAttempt,
      // ジョブのラベルで登録する (サイズを付けないラベルと -large のラベルは、同じ large でも別の runner になる)
      labels: ['self-hosted', name],
      runnerName: `${name}-${job.id}-${runAttempt}`,
    },
    type,
  };
}

/** Step Functions の実行状態。この 3 つで終わった実行は、再配信を受けたら別名で起動し直す */
const RETRYABLE_STATUSES = new Set(['FAILED', 'TIMED_OUT', 'ABORTED']);
/** StartExecution が返した開始時刻がこれより前なら、今回ではなく前の配信で起動した実行とみなす */
const ALREADY_RUNNING_MS = 5_000;
/** 同じジョブを起動し直す回数の上限 (再配信のたびに 1 回) */
export const MAX_LAUNCHES_PER_JOB = 5;

export interface WebhookDeps {
  readonly config: WebhookConfig;
  readonly webhookSecret: () => Promise<string>;
  /**
   * 実行を始め、その実行の開始時刻を返す。同じ名前の実行が終わっている (または input が違う) ときは undefined を返す。
   * Standard の StartExecution は、同じ名前・同じ input の実行が動いている間は、その実行の開始時刻を返す (起動はしない)
   */
  readonly startExecution: (name: string, input: RunnerRequest) => Promise<Date | undefined>;
  readonly executionStatus: (name: string) => Promise<string>;
}

function respond(statusCode: number, message: string): APIGatewayProxyStructuredResultV2 {
  console.log(JSON.stringify({ statusCode, message }));
  return { statusCode, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: message };
}

export function createHandler(deps: WebhookDeps) {
  return async (event: LambdaFunctionURLEvent): Promise<APIGatewayProxyStructuredResultV2> => {
    const body = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : (event.body ?? '');
    if (!verifySignature(body, event.headers['x-hub-signature-256'], await deps.webhookSecret())) {
      return respond(401, 'Signature does not match');
    }

    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      return respond(400, 'Body is not valid JSON');
    }
    if (typeof payload !== 'object' || payload === null) {
      return respond(400, 'Body is not a JSON object');
    }
    const decision = decide(event.headers['x-github-event'], payload as WorkflowJobPayload, deps.config);
    if ('ignore' in decision) {
      return respond(200, decision.ignore);
    }

    // 実行名を job と attempt ごとに固定し、webhook の再配信で runner が二重に起動しないようにする。
    // 実行名は終わってから 90 日使えないため、失敗した実行は -r2, -r3 ... の名前で起動し直す
    const { launch } = decision;
    const receivedAt = Date.now();
    const base = `${decision.type}-${launch.jobId}-${launch.runAttempt}`;
    for (let n = 1; n <= MAX_LAUNCHES_PER_JOB; n++) {
      const name = n === 1 ? base : `${base}-r${n}`;
      const startDate = await deps.startExecution(name, launch);
      if (startDate !== undefined) {
        return startDate.getTime() < receivedAt - ALREADY_RUNNING_MS
          ? respond(200, `Already started: ${name} (RUNNING)`)
          : respond(202, `Started: ${name}`);
      }
      const status = await deps.executionStatus(name);
      if (!RETRYABLE_STATUSES.has(status)) {
        return respond(200, `Already started: ${name} (${status})`);
      }
    }
    return respond(200, `Exceeded the number of relaunches (${MAX_LAUNCHES_PER_JOB}): ${base}`);
  };
}

const sfn = new SFNClient({});

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Environment variable ${name} is not set`);
  }
  return value;
}

/**
 * 環境変数のラベルの対応表を 1 つにまとめる。
 * @param runnerLabels `RUNNER_LABELS`。サイズを付けないラベル → runner の種類 (サイズを足す前と同じ形。large になる)
 * @param sizedLabels `RUNNER_SIZED_LABELS`。サイズ付きのラベル → 種類とサイズ。古い環境変数 (deploy の途中) には無い
 */
export function parseLabels(runnerLabels: string, sizedLabels: string | undefined): Record<string, RunnerVariant> {
  const unsized = Object.entries(JSON.parse(runnerLabels) as Record<string, RunnerType>).map(([label, type]) => [
    label,
    { type, size: DEFAULT_RUNNER_SIZE },
  ]);
  return { ...Object.fromEntries(unsized), ...(JSON.parse(sizedLabels ?? '{}') as Record<string, RunnerVariant>) };
}

function createDefaultHandler() {
  const stateMachineArn = requiredEnv('STATE_MACHINE_ARN');
  return createHandler({
    config: {
      targets: githubTargetsFromEnvironment(),
      runnerNamePrefix: requiredEnv('RUNNER_NAME_PREFIX'),
      labels: parseLabels(requiredEnv('RUNNER_LABELS'), process.env.RUNNER_SIZED_LABELS),
    },
    webhookSecret: () => getSecretString(requiredEnv('WEBHOOK_SECRET_ID')),
    startExecution: async (name, input) => {
      try {
        const { startDate } = await sfn.send(new StartExecutionCommand({ stateMachineArn, name, input: JSON.stringify(input) }));
        return startDate ?? new Date();
      } catch (error) {
        if (error instanceof ExecutionAlreadyExists || (error as Error | undefined)?.name === 'ExecutionAlreadyExists') {
          return undefined;
        }
        throw error;
      }
    },
    executionStatus: async (name) => {
      const executionArn = `${stateMachineArn.replace(':stateMachine:', ':execution:')}:${name}`;
      const { status } = await sfn.send(new DescribeExecutionCommand({ executionArn }));
      return status ?? 'UNKNOWN';
    },
  });
}

// 環境変数の確認は最初の呼び出しまで遅らせる (テストでこのモジュールを読み込めるように)
let defaultHandler: ReturnType<typeof createHandler> | undefined;
export const handler: ReturnType<typeof createHandler> = (event) => (defaultHandler ??= createDefaultHandler())(event);
