import {
  CreateSecretCommand,
  DeleteSecretCommand,
  InvalidRequestException,
  ListSecretsCommand,
  ResourceNotFoundException,
  type SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { randomBytes } from 'node:crypto';
import { GitHubApiError, githubRequest, installationToken, parseGitHubAppSecret } from './github-app';
import { actionsPath, githubTargetsFromEnvironment, hasRepo, runnersPath, targetForRepo, type GitHubTarget, type GitHubTargets } from './github-target';
import { getSecretString, secretsManager } from './secret';
import { RUNNER_NOT_CONNECTED, type JitConfigRef, type RunnerRequest } from './types';

/** Step Functions から呼ぶ操作 */
export type RunnerEvent =
  /** connectTimeoutSeconds 以内に runner が GitHub に接続しなければ、オーケストレーターは片付けて起動し直す */
  | { readonly action: 'createJitConfig'; readonly request: RunnerRequest; readonly connectTimeoutSeconds: number }
  /** 起動に失敗したときの後片付け。request は実行の状態そのもので、JIT config の取得中に失敗したときは jit が無い */
  | {
      readonly action: 'deleteRunner';
      readonly request: RunnerRequest & { readonly jit?: JitConfigRef; readonly error?: { readonly Error?: string } };
    }
  /** request はジョブの repository (repo) を読むためのもの。runner ID は repository ごとに振られる */
  | { readonly action: 'runnerStatus'; readonly runnerId: number; readonly request?: Pick<RunnerRequest, 'repo'> }
  /** runner が接続したら、もう要らない JIT config の secret を消す */
  | { readonly action: 'deleteJitSecret'; readonly secretId: string };

/** 一覧から外した repository の起動を終えるときの skipped の値 */
export const REMOVED_REPOSITORY = 'RepositoryNotRegistered';

/** GitHub 上の runner の状態。gone はジョブを終えて登録が消えたか、誰かが消したもの */
export type RunnerStatus = 'online' | 'offline' | 'busy' | 'gone';

/** JIT config の置き場所。Step Functions の実行履歴や CreateFleet の引数に JIT config そのものを残さないために使う */
export interface JitStore {
  /** JIT config を置き、runner に渡す secret の ID を返す */
  readonly put: (request: RunnerRequest, encodedJitConfig: string) => Promise<string>;
  /** ID の分かっている secret を消す。runner が先に消していても成功扱い */
  readonly delete: (secretId: string) => Promise<void>;
  /** runner 名の secret を探して消す (ID を返す前に Lambda が失敗した分の後片付け)。消した数を返す */
  readonly deleteAll: (runnerName: string) => Promise<number>;
}

interface JitConfig {
  readonly runnerId: number;
  /** 1 回だけ使える runner の設定。`run.sh --jitconfig` に渡す */
  readonly encodedJitConfig: string;
}

export interface RunnerDeps {
  /** 登録先の一覧。API はイベントの repository (無ければ 1 つ目) に向けて呼ぶ */
  readonly targets: GitHubTargets;
  /** その repository に絞った installation token */
  readonly token: (target: GitHubTarget) => Promise<string>;
  /** token が拒否された (401) ときに呼ぶ。App を作り直した後も古い token を使い続けないようにする */
  readonly resetToken: () => void;
  readonly jitStore: JitStore;
  readonly now?: () => number;
}

interface GitHubRunner {
  readonly id: number;
  readonly name: string;
  readonly status: 'online' | 'offline';
  readonly busy: boolean;
}

export function createHandler(deps: RunnerDeps) {
  const now = deps.now ?? Date.now;

  /** イベントの repository の API。一覧に無い repository には向けない */
  async function github(repo: string | undefined) {
    const target = targetForRepo(deps.targets, repo);
    return { token: await deps.token(target), base: runnersPath(target), jobsBase: `${actionsPath(target)}/jobs` };
  }
  type GitHub = Awaited<ReturnType<typeof github>>;

  async function findByName({ token, base }: GitHub, name: string): Promise<GitHubRunner | undefined> {
    const { runners } = await githubRequest<{ runners: GitHubRunner[] }>(token, 'GET', `${base}?name=${encodeURIComponent(name)}`);
    return runners.find((r) => r.name === name);
  }

  /** 消せたら true。ジョブを実行中で消せなかったら (422) false */
  async function deleteById({ token, base }: GitHub, id: number): Promise<boolean> {
    try {
      await githubRequest(token, 'DELETE', `${base}/${id}`);
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 422) {
        return false;
      }
      // 再試行や runner の終了で既に消えていれば目的は果たせている
      if (!(error instanceof GitHubApiError && error.status === 404)) {
        throw error;
      }
    }
    return true;
  }

  /** 名前で runner を探して削除する。無ければ何もしない */
  async function deleteByName(api: GitHub, name: string): Promise<number | undefined> {
    const runner = await findByName(api, name);
    if (runner !== undefined) {
      await deleteById(api, runner.id);
    }
    return runner?.id;
  }

  async function generateJitConfig({ token, base }: GitHub, request: RunnerRequest): Promise<JitConfig> {
    const { runner, encoded_jit_config } = await githubRequest<{ runner: { id: number }; encoded_jit_config: string }>(
      token,
      'POST',
      `${base}/generate-jitconfig`,
      // runner_group_id 1 は既定のグループ (repository の runner はこれだけ。organization では runner group を選べる)
      { name: request.runnerName, runner_group_id: 1, labels: request.labels, work_folder: '_work' },
    );
    return { runnerId: runner.id, encodedJitConfig: encoded_jit_config };
  }

  async function run(event: RunnerEvent): Promise<unknown> {
    switch (event.action) {
      case 'createJitConfig': {
        // 一覧から外した repository の、deploy の前に始まった起動。runner を登録せずに終える (JobStillQueued が skipped を見て成功で終わる)
        if (!hasRepo(deps.targets, event.request.repo)) {
          console.log(JSON.stringify({ action: event.action, runnerName: event.request.runnerName, skipped: REMOVED_REPOSITORY }));
          return { skipped: REMOVED_REPOSITORY };
        }
        const api = await github(event.request.repo);
        // 起動し直しや再配信のときには、ジョブがどの runner にも取られないままキャンセルされていることがある。
        // そのときだけ起動しない。別の runner に取られたジョブは、取った runner の分の別のジョブが runner を待っている
        const job = await githubRequest<{ status: string; runner_name: string | null }>(
          api.token,
          'GET',
          `${api.jobsBase}/${event.request.jobId}`,
        );
        if (job.status === 'completed' && !job.runner_name) {
          console.log(JSON.stringify({ action: event.action, runnerName: event.request.runnerName, skipped: job.status }));
          return { skipped: job.status };
        }
        let jit: JitConfig;
        try {
          jit = await generateJitConfig(api, event.request);
        } catch (error) {
          // 前回の呼び出しが GitHub 側では登録まで済んでいた (応答が届かずに再試行された) ときは 409 になる。
          // JIT config は登録時にしか受け取れないので、残った登録を消して作り直す
          if (!(error instanceof GitHubApiError && error.status === 409)) {
            throw error;
          }
          await deleteByName(api, event.request.runnerName);
          // 前回の呼び出しで置いた secret は、作り直した runner では使えない
          await deps.jitStore.deleteAll(event.request.runnerName);
          jit = await generateJitConfig(api, event.request);
        }
        const secretId = await deps.jitStore.put(event.request, jit.encodedJitConfig);
        // 接続を待つ期限は時刻で決める。回数で数えると、GitHub の応答が遅いときに実行全体のタイムアウト (Catch できない) を超える
        const deadline = new Date(now() + event.connectTimeoutSeconds * 1000).toISOString();
        console.log(JSON.stringify({ action: event.action, runnerId: jit.runnerId, runnerName: event.request.runnerName }));
        return { runnerId: jit.runnerId, secretId, deadline } satisfies JitConfigRef;
      }
      case 'deleteRunner': {
        const { runnerName, jit, error, repo } = event.request;
        // 一覧から外した repository の runner の登録は消さない (一覧の外に GitHub の API を向けない)。起動し直さずに終える。
        // JIT config の secret も残し、遅れて起動した runner がジョブを取れるようにする (残った secret は reaper が 60 分で消す)
        if (!hasRepo(deps.targets, repo)) {
          console.log(JSON.stringify({ action: event.action, runnerName, status: 'gone', skipped: REMOVED_REPOSITORY }));
          return { status: 'gone', deletedSecrets: 0 };
        }
        // GitHub 側の失敗で secret が残らないよう、secret を先に消す。
        // ListSecrets は作った直後の secret を返さないことがあるため、ID が分かっていればそれで消す
        if (jit?.secretId) {
          await deps.jitStore.delete(jit.secretId);
        }
        const deletedSecrets = await deps.jitStore.deleteAll(runnerName);
        const api = await github(repo);
        const runner = await findByName(api, runnerName);
        // 接続を待ち切ったのに登録が消えている: 待つ間に接続してジョブを終えた ephemeral runner。起動し直す必要はない。
        // 起動そのものに失敗したときは runner が動いていないので、消えていても起動し直す
        if (runner === undefined) {
          const status = jit && error?.Error === RUNNER_NOT_CONNECTED ? 'gone' : 'deleted';
          console.log(JSON.stringify({ action: event.action, runnerName, status, deletedSecrets }));
          return { status, deletedSecrets };
        }
        // 待ち切った直後に接続した runner を消すと、取ったジョブまで止めてしまう。接続していれば起動できたとみなす
        if (runner.busy || runner.status === 'online' || !(await deleteById(api, runner.id))) {
          console.log(JSON.stringify({ action: event.action, runnerName, runnerId: runner.id, status: 'connected' }));
          return { status: 'connected', deletedSecrets };
        }
        console.log(JSON.stringify({ action: event.action, runnerName, runnerId: runner.id, status: 'deleted', deletedSecrets }));
        return { status: 'deleted', deletedSecrets };
      }
      case 'runnerStatus': {
        // 一覧から外した repository の runner の状態は、もう読まない。接続したことにすると JIT config の secret を消して、
        // まだ読んでいない runner の起動を止めてしまうので、接続していないことにして期限まで待つ (その間に runner はジョブを取れる)。
        // 期限のあとの deleteRunner は、起動し直さずに終える
        if (!hasRepo(deps.targets, event.request?.repo)) {
          return { status: 'offline' satisfies RunnerStatus };
        }
        try {
          const { token, base } = await github(event.request?.repo);
          const runner = await githubRequest<GitHubRunner>(token, 'GET', `${base}/${event.runnerId}`);
          return { status: (runner.busy ? 'busy' : runner.status) satisfies RunnerStatus };
        } catch (error) {
          // ephemeral な runner はジョブを終えると GitHub が登録を消す
          if (error instanceof GitHubApiError && error.status === 404) {
            return { status: 'gone' satisfies RunnerStatus };
          }
          throw error;
        }
      }
      case 'deleteJitSecret': {
        await deps.jitStore.delete(event.secretId);
        return {};
      }
      default:
        throw new Error(`Unknown action: ${JSON.stringify((event as { action?: unknown }).action)}`);
    }
  }

  return async (event: RunnerEvent): Promise<unknown> => {
    try {
      return await run(event);
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 401) {
        deps.resetToken();
      }
      throw error;
    }
  };
}

/** 消そうとした secret が既に無い、または削除待ちなら、目的は果たせている */
function alreadyDeleted(error: unknown): boolean {
  return (
    error instanceof ResourceNotFoundException || (error instanceof InvalidRequestException && /marked.*delet/i.test(error.message))
  );
}

/**
 * Secrets Manager に置く。名前は `<接頭辞><runner 名>-<乱数>` にし、同じ runner の再試行でも名前がぶつからないようにする。
 * tags は全部の secret に付けるタグ、providerTagKey は provider 名を値にするタグのキー
 */
export function secretsManagerJitStore(
  client: SecretsManagerClient,
  options: { readonly prefix: string; readonly tags: Readonly<Record<string, string>>; readonly providerTagKey: string },
): JitStore {
  const namePrefix = (runnerName: string) => `${options.prefix}${runnerName}-`;
  const deleteSecret = async (secretId: string) => {
    try {
      await client.send(new DeleteSecretCommand({ SecretId: secretId, ForceDeleteWithoutRecovery: true }));
    } catch (error) {
      if (!alreadyDeleted(error)) {
        throw error;
      }
    }
  };
  return {
    put: async (request, encodedJitConfig) => {
      const tags = { ...options.tags, [options.providerTagKey]: request.provider };
      const { ARN } = await client.send(
        new CreateSecretCommand({
          Name: `${namePrefix(request.runnerName)}${randomBytes(16).toString('hex')}`,
          Description: `JIT config for ${request.runnerName}. The runner reads and deletes it at startup`,
          SecretString: encodedJitConfig,
          Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })),
        }),
      );
      if (!ARN) {
        throw new Error('CreateSecret returned no ARN');
      }
      return ARN;
    },
    delete: deleteSecret,
    deleteAll: async (runnerName) => {
      const name = namePrefix(runnerName);
      const targets: string[] = [];
      let nextToken: string | undefined;
      // 絞り込んだ一覧でも、空のページに NextToken だけ付いて返ることがある
      do {
        const page = await client.send(new ListSecretsCommand({ Filters: [{ Key: 'name', Values: [name] }], NextToken: nextToken }));
        // name フィルターは前方一致だが、念のためここでも完全な接頭辞を確かめる
        targets.push(...(page.SecretList ?? []).filter((s) => s.Name?.startsWith(name) && s.ARN).map((s) => s.ARN as string));
        nextToken = page.NextToken;
      } while (nextToken);
      for (const arn of targets) {
        await deleteSecret(arn);
      }
      return targets.length;
    },
  };
}

/**
 * installation token は 1 時間有効。runner の状態を数十回確かめるので、実行環境の中で使い回す。
 * token は repository ごとに絞るので、repository ごとに持つ
 */
const TOKEN_TTL_MS = 30 * 60 * 1000;
const cachedTokens = new Map<string, { value: string; expiresAt: number }>();

async function cachedInstallationToken(target: GitHubTarget): Promise<string> {
  const cached = cachedTokens.get(target.repo);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  const secret = parseGitHubAppSecret(await getSecretString(process.env.SECRET_ID ?? ''));
  const value = await installationToken(secret, target);
  cachedTokens.set(target.repo, { value, expiresAt: Date.now() + TOKEN_TTL_MS });
  return value;
}

function createDefaultHandler() {
  return createHandler({
    targets: githubTargetsFromEnvironment(),
    token: cachedInstallationToken,
    resetToken: () => {
      cachedTokens.clear();
    },
    jitStore: secretsManagerJitStore(secretsManager, {
      prefix: process.env.JIT_SECRET_PREFIX ?? '',
      tags: JSON.parse(process.env.JIT_SECRET_TAGS ?? '{}') as Record<string, string>,
      providerTagKey: process.env.JIT_SECRET_PROVIDER_TAG_KEY ?? '',
    }),
  });
}

// テストで import したときに環境変数を読まないよう、初めて呼ばれたときに作る
let defaultHandler: ReturnType<typeof createHandler> | undefined;

export const handler: ReturnType<typeof createHandler> = (event) => (defaultHandler ??= createDefaultHandler())(event);
