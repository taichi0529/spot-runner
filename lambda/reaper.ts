import { DescribeInstancesCommand, EC2Client, TerminateInstancesCommand } from '@aws-sdk/client-ec2';
import { DeleteSecretCommand, InvalidRequestException, ListSecretsCommand, ResourceNotFoundException } from '@aws-sdk/client-secrets-manager';
import { RUNNER_SIZES, RUNNER_TYPE_PATTERN } from '../lib/config';
import { GitHubApiError, githubRequest, installationToken, parseGitHubAppSecret } from './github-app';
import { actionsPath, githubTargetsFromEnvironment, repoOfTag, runnersPath, targetForRepo, type GitHubTarget } from './github-target';
import { getSecretString, secretsManager } from './secret';
import { REPOSITORY_TAG } from './types';

/** GitHub 上の runner */
export interface ReaperRunner {
  readonly id: number;
  readonly name: string;
  readonly status: 'online' | 'offline';
  readonly busy: boolean;
  readonly labels: readonly { readonly name: string }[];
  /** 登録先の repository の名前 (runner ID もジョブもその repository のもの)。無ければ 1 つ目 */
  readonly repo?: string;
}

/** runner を動かしている EC2 instance */
export interface RunnerCompute {
  readonly id: string;
  /** 起動時に付けた runner 名 (タグ)。無ければ undefined */
  readonly runnerName?: string;
  /** ジョブの repository の名前 (GitHubRepository タグの owner を除いた部分)。タグの無い instance (前の版が起動したもの) は 1 つ目の repository */
  readonly repo?: string;
  readonly startedAt: number;
}

export interface ReaperDeps {
  /** repository の runner (repo が無ければ 1 つ目の repository) */
  readonly listRunners: (repo?: string) => Promise<readonly ReaperRunner[]>;
  /** repository の中で名前で runner を探す (一覧はページの途中で変わると読み飛ばすので、止める直前に確かめ直す)。無ければ undefined */
  readonly findRunner: (name: string, repo?: string) => Promise<ReaperRunner | undefined>;
  /** runner の repository のジョブの状態。無ければ (消えたジョブ) undefined */
  readonly job: (jobId: number, repo?: string) => Promise<{ status: string; createdAt: number; completedAt?: number } | undefined>;
  /** runner の repository から登録を消す。消せたら true。ジョブを実行中で消せなければ false */
  readonly deleteRunner: (runnerId: number, repo?: string) => Promise<boolean>;
  readonly listInstances: () => Promise<readonly RunnerCompute[]>;
  readonly terminateInstances: (ids: readonly string[]) => Promise<void>;
  /** JIT config の secret。runnerName は名前から取った runner 名 */
  readonly listJitSecrets: () => Promise<readonly { id: string; runnerName: string; createdAt: number }[]>;
  readonly deleteSecret: (id: string) => Promise<void>;
  /** GitHub App の App ID と秘密鍵が入っているか (入れる前は GitHub を見ない)。secret を読めなければ失敗させる */
  readonly gitHubConfigured: () => Promise<boolean>;
  readonly now?: () => number;
}

export interface ReaperConfig {
  /** runner 名の接頭辞 (projectName)。`<接頭辞>-<runner の種類>-<job id>-<attempt>` の runner だけを扱う */
  readonly runnerNamePrefix: string;
  /** runner がジョブを待つ時間 (runner/supervise.sh)。これを過ぎても動いている instance は空いたまま残ったもの */
  readonly idleTimeoutMs: number;
  /** 登録先の repository の名前 (1 つ目がタグの無い instance の repository)。無ければ repository を区別しない (1 つだけ) */
  readonly repos?: readonly string[];
}

const MINUTE = 60 * 1000;
/** ジョブが終わってから、その runner の登録を消すまで (ジョブを終えた runner は自分で消えるので、残るのは空いたもの) */
const AFTER_JOB_COMPLETED = 10 * MINUTE;
/** ジョブが待ったままで runner も instance も無いとき、登録を消すまで (オーケストレーターは 30 分以内に諦める) */
const STALE_REGISTRATION = 60 * MINUTE;
/** 登録の無い instance を止めるまで (オーケストレーターの接続待ちの 7 分と起動の時間を含む) */
const UNREGISTERED_COMPUTE = 15 * MINUTE;
/** runner の起動 (instance の起動と runner のインストール) にかかる時間の見込み */
const BOOT_MARGIN = 15 * MINUTE;
/**
 * instance は起動から 7 時間で自分で止まる (runner/ec2/user-data.sh の shutdown -h +420)。それより長いジョブは動かせないので、
 * これを過ぎても動いている instance は、user data が走らなかったなどで止まれなかったもの。
 * GitHub で確かめられない、一覧から外した repository の instance だけを、これを過ぎたら止める
 */
const MAX_INSTANCE_AGE = 7 * 60 * MINUTE + BOOT_MARGIN;
/** JIT config の secret はふつう数分で消える。これより古いものは取り残し */
const STALE_JIT_SECRET = 60 * MINUTE;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 取り残された runner の登録・EC2 instance・JIT config の secret を片付ける。
 * - ジョブを実行中 (busy) の runner と、その instance には触らない
 * - instance がまだ動いている runner の登録は消さない (空いた runner は supervise.sh が自分で止める。
 *   runner はジョブを区別せず同じラベルの待ちジョブを取るので、名前のジョブが終わっていても別のジョブを取りうる)
 * - 起動中 (JIT config の secret がある) の runner の登録も消さない
 */
export function createReaper(config: ReaperConfig, deps: ReaperDeps) {
  const now = deps.now ?? Date.now;
  const types = RUNNER_TYPE_PATTERN;
  const sizes = RUNNER_SIZES.map(escapeRegExp).join('|');
  const namePattern = new RegExp(`^${escapeRegExp(config.runnerNamePrefix)}-((?:${types})(?:-(?:${sizes}))?)-(\\d+)-\\d+$`);
  // オーケストレーターが登録した runner は、名前の種類 (とサイズ) と同じラベルを持つ。手で登録した同じ形の名前の runner には触らない
  const parse = (runner: ReaperRunner) => {
    const match = namePattern.exec(runner.name);
    const label = `${config.runnerNamePrefix}-${match?.[1]}`.toLowerCase();
    return match && runner.labels.some((l) => l.name.toLowerCase() === label) ? { jobId: Number(match[2]) } : undefined;
  };

  return async () => {
    const at = now();
    const errors: unknown[] = [];
    /** 失敗を記録して、ほかの片付けは続ける (最後にまとめて失敗させ、アラームで気づけるようにする) */
    const attempt = async <T>(call: () => Promise<T>, fallback: T): Promise<T> => {
      try {
        return await call();
      } catch (error) {
        errors.push(error);
        return fallback;
      }
    };

    // 読めなかった一覧は undefined (空と区別する。空だと「何も動いていない」とみなしてしまう)
    const [instances, secrets] = await Promise.all([attempt(deps.listInstances, undefined), attempt(deps.listJitSecrets, undefined)]);
    const result = { deletedRunners: [] as string[], terminatedInstances: [] as string[], deletedSecrets: 0 };

    // 1. 古い JIT config の secret (GitHub を見なくても決められる)
    for (const secret of (secrets ?? []).filter((s) => at - s.createdAt > STALE_JIT_SECRET)) {
      if (await attempt(async () => (await deps.deleteSecret(secret.id), true), false)) result.deletedSecrets++;
    }

    const repos = config.repos ?? [undefined];
    const repoKey = (repo: string | undefined) => (repo ?? '').toLowerCase();
    const age = (c: RunnerCompute) => at - c.startedAt;
    // 2a. 一覧から外した repository (owner の違うタグも) の instance。GitHub では確かめられないので、自分で止まる時間を過ぎたものだけを止める
    // (GitHub を見ずに決められるので、GitHub を読む前に済ませる。どの repository も読めなくても止める)
    const registered = (repo: string) => config.repos === undefined || config.repos.some((r) => repoKey(r) === repoKey(repo));
    const abandoned = (instances ?? []).filter((c) => c.repo !== undefined && !registered(c.repo) && age(c) > MAX_INSTANCE_AGE).map((c) => c.id);
    if (abandoned.length > 0 && (await attempt(async () => (await deps.terminateInstances(abandoned), true), false))) {
      result.terminatedInstances.push(...abandoned);
    }

    const github = await attempt(deps.gitHubConfigured, false);
    // runner の一覧は repository ごとに読む。読めなかった repository (App を入れる前、外した後など) の分だけ、登録で決める片付けをしない
    const listedRepos = new Set<string>();
    const runners: ReaperRunner[] = [];
    for (const repo of github ? repos : []) {
      const list = await attempt(() => deps.listRunners(repo), undefined);
      if (list) {
        runners.push(...list);
        listedRepos.add(repoKey(repo));
      }
    }
    // GitHub が見えないときは、runner の登録で決める片付けをしない (実行中の runner を止めないため)
    if (listedRepos.size > 0) {
      const listed = new Map(runners.map((r) => [r.name, r]));
      // runner の一覧を読めた repository の instance か。repository のタグの無い instance (前の版が起動したもの) は、
      // どの repository のものか分からないので、全部の repository を読めたときだけ。一覧から外した repository の instance
      // (ジョブを実行中かもしれない) は読めないものとして扱う (2a で扱う)。一覧にあって読めない repository の instance は、何時間たっても止めない
      const readable = (c: RunnerCompute) => (c.repo === undefined ? listedRepos.size === repos.length : listedRepos.has(repoKey(c.repo)));
      // 2b. instance (GitHub の呼び出しで時間が尽きる前に済ませる)
      const candidate = (c: RunnerCompute) => {
        if (!readable(c)) return false;
        const runner = c.runnerName ? listed.get(c.runnerName) : undefined;
        if (runner?.busy) return false;
        return age(c) > UNREGISTERED_COMPUTE && (!runner || age(c) > config.idleTimeoutMs + BOOT_MARGIN);
      };
      // 一覧はページの途中で変わると読み飛ばすので、止める直前に名前で確かめ直す (タグの無い instance は全部の repository で探す)
      const confirm = async (c: RunnerCompute) => {
        if (!c.runnerName) return true;
        let runner: ReaperRunner | undefined;
        for (const repo of c.repo === undefined ? repos : [c.repo]) {
          runner ??= await deps.findRunner(c.runnerName, repo);
        }
        if (runner?.busy) return false;
        return !runner || age(c) > config.idleTimeoutMs + BOOT_MARGIN;
      };
      const confirmedInstances: string[] = [];
      for (const instance of (instances ?? []).filter(candidate)) {
        if (await attempt(() => confirm(instance), false)) confirmedInstances.push(instance.id);
      }
      if (confirmedInstances.length > 0 && (await attempt(async () => (await deps.terminateInstances(confirmedInstances), true), false))) {
        result.terminatedInstances.push(...confirmedInstances);
      }

      // 3. runner の登録。instance が見張りの時間内で動いている runner と、起動中 (secret がある) の runner は残す。
      // どれかの一覧を読めなければ、残すべき登録を見分けられないので何も消さない
      if (!instances || !secrets) {
        return finish();
      }
      const stopped = new Set(result.terminatedInstances);
      const launched = new Set(instances.filter((c) => !stopped.has(c.id) && age(c) <= config.idleTimeoutMs + BOOT_MARGIN).map((c) => c.runnerName));
      const launching = new Set(secrets.map((s) => s.runnerName));
      for (const runner of runners) {
        const managed = parse(runner);
        if (!managed || runner.busy || launched.has(runner.name) || launching.has(runner.name)) {
          continue;
        }
        await attempt(async () => {
          const job = await deps.job(managed.jobId, runner.repo);
          const stale =
            job === undefined ||
            (job.status === 'completed' && at - (job.completedAt ?? job.createdAt) > AFTER_JOB_COMPLETED) ||
            (job.status !== 'in_progress' && at - job.createdAt > STALE_REGISTRATION);
          // 消す直前にジョブを取っていれば (422) 消さない
          if (stale && (await deps.deleteRunner(runner.id, runner.repo))) {
            result.deletedRunners.push(runner.name);
          }
        }, undefined);
      }
    }

    return finish();

    function finish() {
      console.log(JSON.stringify({ action: 'reap', ...result, errors: errors.length }));
      if (errors.length > 0) {
        // アラーム (ReaperErrorsAlarm) で気づけるよう、片付けを最後までしてから失敗させる
        throw new AggregateError(errors, `Cleanup had ${errors.length} failure(s): ${errors.map(String).join(' / ')}`);
      }
      return result;
    }
  };
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Environment variable ${name} is not set`);
  }
  return value;
}

const ec2 = new EC2Client({});

function createDefaultReaper() {
  const targets = githubTargetsFromEnvironment();
  const jitSecretPrefix = requiredEnv('JIT_SECRET_PREFIX');
  // 呼び出しごとに作り直すので、token は呼び出しごとに repository ごとに 1 回取る (token は repository に絞る)
  const tokens = new Map<string, Promise<string>>();
  const github = async <T>(target: GitHubTarget, method: string, path: string) => {
    let token = tokens.get(target.repo);
    if (!token) {
      token = getSecretString(requiredEnv('SECRET_ID')).then((s) => installationToken(parseGitHubAppSecret(s), target));
      tokens.set(target.repo, token);
    }
    return githubRequest<T>(await token, method, path);
  };
  // JIT config の secret の名前は `<接頭辞><runner 名>-<乱数 32 桁>`
  const secretRunnerName = (name: string) => name.slice(jitSecretPrefix.length).replace(/-[0-9a-f]{32}$/, '');
  const instanceTag = { key: requiredEnv('INSTANCE_TAG_KEY'), value: requiredEnv('INSTANCE_TAG_VALUE') };
  return createReaper(
    {
      runnerNamePrefix: requiredEnv('RUNNER_NAME_PREFIX'),
      idleTimeoutMs: Number(requiredEnv('RUNNER_IDLE_TIMEOUT_SECONDS')) * 1000,
      repos: targets.repos,
    },
    {
      gitHubConfigured: async () => {
        // secret を読めないのは失敗 (アラームを鳴らす)。中身がまだ空なら、GitHub App を入れる前
        const secret = await getSecretString(requiredEnv('SECRET_ID'));
        try {
          parseGitHubAppSecret(secret);
          return true;
        } catch {
          console.log(JSON.stringify({ action: 'reap', skipped: 'The App ID and private key of the GitHub App are not stored yet' }));
          return false;
        }
      },
      // 1 つの repository の runner。ページの途中で読めなくなれば、その repository は読めなかったことにする
      listRunners: async (repo) => {
        const target = targetForRepo(targets, repo);
        const runners: ReaperRunner[] = [];
        for (let page = 1; ; page++) {
          const { runners: batch } = await github<{ runners: ReaperRunner[] }>(target, 'GET', `${runnersPath(target)}?per_page=100&page=${page}`);
          runners.push(...batch.map((r) => ({ ...r, repo: target.repo })));
          if (batch.length < 100) return runners;
        }
      },
      findRunner: async (name, repo) => {
        const target = targetForRepo(targets, repo);
        const { runners } = await github<{ runners: ReaperRunner[] }>(target, 'GET', `${runnersPath(target)}?name=${encodeURIComponent(name)}`);
        const runner = runners.find((r) => r.name === name);
        return runner && { ...runner, repo: target.repo };
      },
      job: async (jobId, repo) => {
        const target = targetForRepo(targets, repo);
        try {
          const job = await github<{ status: string; created_at: string; completed_at: string | null }>(target, 'GET', `${actionsPath(target)}/jobs/${jobId}`);
          return {
            status: job.status,
            createdAt: Date.parse(job.created_at),
            completedAt: job.completed_at ? Date.parse(job.completed_at) : undefined,
          };
        } catch (error) {
          if (error instanceof GitHubApiError && error.status === 404) return undefined;
          throw error;
        }
      },
      deleteRunner: async (runnerId, repo) => {
        const target = targetForRepo(targets, repo);
        try {
          await github(target, 'DELETE', `${runnersPath(target)}/${runnerId}`);
          return true;
        } catch (error) {
          if (error instanceof GitHubApiError && error.status === 404) return true;
          if (error instanceof GitHubApiError && error.status === 422) return false;
          throw error;
        }
      },
      listInstances: async () => {
        const instances: RunnerCompute[] = [];
        let nextToken: string | undefined;
        do {
          const page = await ec2.send(
            new DescribeInstancesCommand({
              Filters: [
                { Name: `tag:${instanceTag.key}`, Values: [instanceTag.value] },
                // オーケストレーターが起動した instance だけ (AMI を作る Image Builder の instance にも provider のタグは付く)
                { Name: 'tag-key', Values: ['RunnerName'] },
                { Name: 'instance-state-name', Values: ['pending', 'running'] },
              ],
              NextToken: nextToken,
            }),
          );
          for (const instance of (page.Reservations ?? []).flatMap((r) => r.Instances ?? [])) {
            if (instance.InstanceId && instance.LaunchTime) {
              instances.push({
                id: instance.InstanceId,
                runnerName: instance.Tags?.find((t) => t.Key === 'RunnerName')?.Value,
                repo: repoOfTag(targets, instance.Tags?.find((t) => t.Key === REPOSITORY_TAG)?.Value),
                startedAt: instance.LaunchTime.getTime(),
              });
            }
          }
          nextToken = page.NextToken;
        } while (nextToken);
        return instances;
      },
      terminateInstances: async (ids) => {
        await ec2.send(new TerminateInstancesCommand({ InstanceIds: [...ids] }));
      },
      listJitSecrets: async () => {
        const secrets: { id: string; runnerName: string; createdAt: number }[] = [];
        let nextToken: string | undefined;
        do {
          const page = await secretsManager.send(new ListSecretsCommand({ Filters: [{ Key: 'name', Values: [jitSecretPrefix] }], NextToken: nextToken }));
          for (const secret of page.SecretList ?? []) {
            if (secret.ARN && secret.Name?.startsWith(jitSecretPrefix) && secret.CreatedDate) {
              secrets.push({ id: secret.ARN, runnerName: secretRunnerName(secret.Name), createdAt: secret.CreatedDate.getTime() });
            }
          }
          nextToken = page.NextToken;
        } while (nextToken);
        return secrets;
      },
      deleteSecret: async (id) => {
        try {
          await secretsManager.send(new DeleteSecretCommand({ SecretId: id, ForceDeleteWithoutRecovery: true }));
        } catch (error) {
          // 片付けている間に runner やオーケストレーターが消していれば、目的は果たせている
          const gone = error instanceof ResourceNotFoundException || (error instanceof InvalidRequestException && /marked.*delet/i.test(error.message));
          if (!gone) throw error;
        }
      },
    },
  );
}

// 環境変数の確認は最初の呼び出しまで遅らせる (テストでこのモジュールを読み込めるように)
export const handler = async () => createDefaultReaper()();
