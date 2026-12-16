import { DescribeInstancesCommand, EC2Client } from '@aws-sdk/client-ec2';
import { createHash } from 'node:crypto';
import { ExecutionAlreadyExists, SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import { GitHubApiError, githubRequest, installationToken, parseGitHubAppSecret } from './github-app';
import { actionsPath, githubTargetsFromEnvironment, hasRepo, repoOfTag, targetForRepo, type GitHubTargets } from './github-target';
import { getSecretString } from './secret';
import { REPOSITORY_TAG } from './types';

/** EventBridge から届く Spot の中断予告 (EC2) */
export interface InterruptionEvent {
  readonly source: 'aws.ec2';
  readonly 'detail-type': string;
  readonly time: string;
  readonly detail: { readonly 'instance-id': string };
}

/** 再実行を待つ Step Functions の入力 */
export interface WaiterInput {
  readonly runnerName: string;
  /** 中断が始まった時刻 (ISO 8601)。これより前に終わっていたジョブは中断で失敗したのではない */
  readonly interruptedAt: string;
  /**
   * runner の repository の名前 (instance の GitHubRepository タグの owner を除いた部分)。
   * タグの無い instance (repository を運ぶ前の版が起動したもの) では無い。待ち合わせは 1 つ目の repository を入れる
   */
  readonly repo?: string;
}

/** 再実行を待つ Step Functions から呼ぶ */
export type WaiterEvent =
  | ({ readonly action: 'findJob' } & WaiterInput)
  | { readonly action: 'rerunIfFailed'; readonly jobId: number; readonly runId: number; readonly repo?: string };

export interface GitHubJob {
  readonly id: number;
  readonly run_id: number;
  readonly run_attempt: number;
  readonly conclusion: string | null;
  readonly runner_name: string | null;
  readonly completed_at: string | null;
}

export interface GitHubRun {
  readonly id: number;
  readonly status: string;
  /** run の最新の実行の回数 */
  readonly run_attempt: number;
  readonly workflow_id: number;
  readonly head_branch: string | null;
  readonly head_sha: string;
  readonly event: string;
}

/** GitHub を呼ぶ deps は、待ち合わせの repository に向けたもの */
export interface SpotRerunDeps {
  /** instance の runner 名 (RunnerName タグ) と repository (GitHubRepository タグ)。ec2 の runner の instance でなければ undefined */
  readonly instanceRunner: (instanceId: string) => Promise<{ readonly runnerName: string; readonly repo?: string } | undefined>;
  /** ジョブが無ければ undefined */
  readonly job: (jobId: number) => Promise<GitHubJob | undefined>;
  /** 動いている run と最近の run のジョブ。読み進めた分だけ GitHub から取る */
  readonly candidateJobs: () => AsyncIterable<GitHubJob>;
  /** run が無ければ undefined */
  readonly run: (runId: number) => Promise<GitHubRun | undefined>;
  /** workflow・branch・イベントの最新の run (head_branch のある run だけで呼ぶ) */
  readonly latestRun: (run: GitHubRun) => Promise<GitHubRun | undefined>;
  /** run の失敗したジョブ (とそれに依存するジョブ) を再実行する */
  readonly rerunFailedJobs: (runId: number) => Promise<void>;
  /** run の今の実行のジョブ */
  readonly runJobs: (runId: number) => Promise<readonly GitHubJob[]>;
  /** ジョブ (とそれに依存するジョブ) を再実行する */
  readonly rerunJob: (jobId: number) => Promise<void>;
  /** run の全部のジョブを再実行する */
  readonly rerunRun: (runId: number) => Promise<void>;
  /** 再実行を待つ実行を始める。同じ名前の実行があれば何もしない */
  readonly startWaiter: (name: string, input: WaiterInput) => Promise<void>;
}

/** run を何回目の実行まで再実行するか (run_attempt がこれ未満のときだけ再実行する) */
export const MAX_RUN_ATTEMPT = 3;
/** 中断で失敗したとみなすジョブの結果 */
const RERUN_CONCLUSIONS = new Set(['failure', 'cancelled']);
/**
 * ジョブを探すときに、run のジョブの一覧を何回まで取るか (Lambda のタイムアウトと、runner の起動と共有する rate limit のため)。
 * 動いている run だけで使い切って、終わった直後の run を見ないことが無いよう分ける
 */
const CANDIDATE_JOB_REQUESTS = { inProgress: 40, recent: 20 };
/** runner 名 (`<projectName>-<runner の種類>[-<サイズ>]-<job id>-<attempt>`) の、起動のきっかけになったジョブの ID */
const RUNNER_NAME_JOB_ID = /-(\d+)-\d+$/;

/**
 * Spot の中断で失敗したジョブを再実行する。
 * runner はジョブを区別せず同じラベルの待ちジョブを取るので、runner 名からではなく、
 * GitHub のジョブの runner_name から、実際に動かしていたジョブを探す
 */
export function createSpotRerun(deps: SpotRerunDeps) {
  async function jobOf(runnerName: string): Promise<GitHubJob | undefined> {
    // 多くは起動のきっかけになったジョブを取っている
    const named = RUNNER_NAME_JOB_ID.exec(runnerName);
    const job = named ? await deps.job(Number(named[1])) : undefined;
    if (job?.runner_name === runnerName) return job;
    for await (const job of deps.candidateJobs()) {
      if (job.runner_name === runnerName) return job;
    }
    return undefined;
  }

  async function rerun(run: GitHubRun, job: GitHubJob) {
    let via = 'rerun-failed-jobs';
    try {
      // 同じ run のほかの中断されたジョブ (と、GitHub が cancelled も対象にするなら matrix の fail-fast で取り消されたジョブ) も一緒に走り直す
      await deps.rerunFailedJobs(run.id);
    } catch (error) {
      // 二次 rate limit も 403 で返る
      if (!(error instanceof GitHubApiError) || error.status >= 500 || error.status === 429 || /rate limit/i.test(error.message)) throw error;
      // 同じ run のほかの待ち合わせが先に再実行したか、失敗したジョブが無い (cancelled だけ) と断られる
      const latest = await deps.run(run.id);
      if (!latest) {
        return { done: true, rerun: false, reason: 'The run is gone' };
      }
      if (latest.status !== 'completed' || latest.run_attempt > run.run_attempt) {
        return { done: true, rerun: false, reason: 'The run was already rerun' };
      }
      const jobs = await deps.runJobs(run.id);
      // failure のジョブがあるのに断られたのは別の理由なので、やり直させる
      if (job.conclusion !== 'cancelled' || jobs.some((j) => j.conclusion === 'failure' || j.conclusion === 'timed_out')) throw error;
      // cancelled のジョブが 1 つならそれだけを走り直す。いくつもあれば (ジョブ単位では 1 つしか再実行できない) run 全体を再実行する
      if (jobs.every((j) => j.conclusion !== 'cancelled' || j.id === job.id)) {
        await deps.rerunJob(job.id);
        via = 'rerun-job';
      } else {
        await deps.rerunRun(run.id);
        via = 'rerun';
      }
    }
    console.log(JSON.stringify({ action: 'rerun', via, jobId: job.id, runId: run.id, runAttempt: run.run_attempt }));
    return { done: true, rerun: true };
  }

  return {
    interrupted: async (event: InterruptionEvent) => {
      const { time: interruptedAt, detail: { 'instance-id': instanceId } = {} } = event;
      // EC2 の中断予告だけを扱う。前の版から上げる deploy の途中では、消える前の rule から Fargate の task の停止
      // (source が aws.ecs) が届く。instance の ID の無いイベントで DescribeInstances を呼ぶと、絞り込みの無い一覧になる
      if (event.source !== 'aws.ec2' || typeof instanceId !== 'string' || !/^i-[0-9a-f]+$/.test(instanceId)) {
        return { ignored: 'Not an EC2 Spot interruption warning' };
      }
      const runner = await deps.instanceRunner(instanceId);
      if (!runner) {
        return { ignored: 'Not a target interruption' };
      }
      const { runnerName, repo } = runner;
      // ジョブは中断が終わってから探す (EC2 の runner は中断予告のあとの 2 分のうちにもジョブを取りうる)。
      // 中断の通知は何度か届くことがあるので、runner ごとに 1 つの実行だけが待つ
      // 起動し直した runner は同じ名前を使うので、中断された instance ごとに名前を分ける (実行の名前は 80 文字まで)
      const suffix = createHash('sha256').update(instanceId).digest('hex').slice(0, 8);
      await deps.startWaiter(`rerun-${runnerName}`.slice(0, 71) + `-${suffix}`, { runnerName, interruptedAt, repo });
      console.log(JSON.stringify({ action: 'interrupted', runnerName, repo, interruptedAt }));
      return { waiting: runnerName };
    },

    /** 中断された runner が動かしていたジョブを探す。見つからなければ found が false */
    findJob: async ({ runnerName, interruptedAt }: WaiterInput) => {
      const job = await jobOf(runnerName);
      // ジョブを取る前に中断された (ジョブは別の runner が取る) か、中断の前にジョブが終わっていた
      const finishedBefore = job?.completed_at != null && Date.parse(job.completed_at) < Date.parse(interruptedAt);
      console.log(JSON.stringify({ action: 'findJob', runnerName, jobId: job?.id ?? null, finishedBefore }));
      return job && !finishedBefore ? { found: true, jobId: job.id, runId: job.run_id } : { found: false };
    },

    /** run が終わっていれば、中断で失敗したジョブの run を再実行する。done が false ならまた呼ぶ */
    rerunIfFailed: async ({ jobId, runId }: { jobId: number; runId: number }) => {
      const [run, job] = await Promise.all([deps.run(runId), deps.job(jobId)]);
      if (!run || !job) {
        return { done: true, rerun: false, reason: 'The run or the job is gone' };
      }
      // 再実行は run の新しい実行を作る。同じ run のほかの中断の待ち合わせや、手での Re-run でもう再実行されていれば二重にしない
      if (run.run_attempt > job.run_attempt) {
        return { done: true, rerun: false, reason: `The run is already at attempt ${run.run_attempt}` };
      }
      // GitHub はジョブの再実行を run 全体が終わってからしか受け付けない
      if (run.status !== 'completed') {
        return { done: false };
      }
      if (!RERUN_CONCLUSIONS.has(job.conclusion ?? '')) {
        return { done: true, rerun: false, reason: `The job ended with ${job.conclusion}` };
      }
      // 中断が続いても、再実行を繰り返さない
      if (run.run_attempt >= MAX_RUN_ATTEMPT) {
        return { done: true, rerun: false, reason: `Reached the rerun limit (attempt ${MAX_RUN_ATTEMPT})` };
      }
      // 新しい push などで別のコミットの run が後にあれば、古いコミットで走り直さない (concurrency で新しい run を止めかねない)
      const latest = run.head_branch ? await deps.latestRun(run) : undefined;
      if (latest && latest.id !== run.id && latest.head_sha !== run.head_sha) {
        return { done: true, rerun: false, reason: 'A newer commit has a run for the same workflow, branch and event' };
      }
      return rerun(run, job);
    },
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
const sfn = new SFNClient({});

/** 待ち合わせの repository に向けた SpotRerun を作る (repo が無ければ 1 つ目。一覧に無い repository には向けない) */
function createDefaultSpotRerun(targets: GitHubTargets, repo: string | undefined) {
  const target = targetForRepo(targets, repo);
  const base = actionsPath(target);
  // 再実行には Actions の書き込みが要る (実行環境の中で 30 分使い回す)。中断を受ける Lambda は GitHub を呼ばない
  let token: { value: Promise<string>; expiresAt: number } | undefined;
  const github = async <T>(method: string, path: string) => {
    if (!token || token.expiresAt <= Date.now()) {
      const value = getSecretString(requiredEnv('SECRET_ID')).then((s) => installationToken(parseGitHubAppSecret(s), target, { actions: 'write' }));
      token = { value, expiresAt: Date.now() + 30 * 60 * 1000 };
      value.catch(() => (token = undefined));
    }
    return githubRequest<T>(await token.value, method, path);
  };
  const instanceTag = { key: requiredEnv('INSTANCE_TAG_KEY'), value: requiredEnv('INSTANCE_TAG_VALUE') };

  async function* jobsOf(runId: number, budget: { requests: number } = { requests: Infinity }) {
    for (let page = 1; budget.requests-- > 0; page++) {
      const { jobs } = await github<{ jobs: GitHubJob[] }>('GET', `${base}/runs/${runId}/jobs?per_page=100&page=${page}`);
      yield* jobs;
      if (jobs.length < 100) return true;
    }
    return false;
  }

  /** run の一覧の run のジョブを、上限まで返す */
  async function* jobsOfRuns(query: string, seen: Set<number>, budget: { requests: number }) {
    const { workflow_runs } = await github<{ workflow_runs: { id: number }[] }>('GET', `${base}/runs?${query}`);
    for (const run of workflow_runs.filter((r) => !seen.has(r.id))) {
      // 途中で上限に達した run は、次の一覧で見直せるよう見たことにしない
      if (!(yield* jobsOf(run.id, budget))) {
        console.log(JSON.stringify({ action: 'findJob', truncated: query }));
        return;
      }
      seen.add(run.id);
    }
  }

  const orUndefinedIfMissing = async <T>(request: Promise<T>) => {
    try {
      return await request;
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) return undefined;
      throw error;
    }
  };

  return createSpotRerun({
    instanceRunner: async (instanceId) => {
      const { Reservations = [] } = await ec2.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }));
      const tags = Reservations.flatMap((r) => r.Instances ?? []).flatMap((i) => i.Tags ?? []);
      // このスタックの runner の instance だけを扱う
      if (!tags.some((t) => t.Key === instanceTag.key && t.Value === instanceTag.value)) return undefined;
      const runnerName = tags.find((t) => t.Key === 'RunnerName')?.Value;
      if (!runnerName) return undefined;
      // タグの値は `<owner>/<repo>`。名前だけを待ち合わせに渡す (owner が違えば、一覧に無い repository として待ち合わせが終える)
      return { runnerName, repo: repoOfTag(targets, tags.find((t) => t.Key === REPOSITORY_TAG)?.Value) };
    },
    job: (jobId) => orUndefinedIfMissing(github<GitHubJob>('GET', `${base}/jobs/${jobId}`)),
    candidateJobs: async function* () {
      // 中断されたジョブの run は、探す時点で動いているか、終わった直後 (承認待ちなどほかの状態もある)
      const seen = new Set<number>();
      yield* jobsOfRuns(`status=in_progress&per_page=${CANDIDATE_JOB_REQUESTS.inProgress}`, seen, { requests: CANDIDATE_JOB_REQUESTS.inProgress });
      yield* jobsOfRuns('per_page=50', seen, { requests: CANDIDATE_JOB_REQUESTS.recent });
    },
    run: (runId) => orUndefinedIfMissing(github<GitHubRun>('GET', `${base}/runs/${runId}`)),
    latestRun: async (run) => {
      const { workflow_runs } = await github<{ workflow_runs: GitHubRun[] }>(
        'GET',
        `${base}/workflows/${run.workflow_id}/runs?event=${encodeURIComponent(run.event)}&branch=${encodeURIComponent(run.head_branch!)}&per_page=1`,
      );
      return workflow_runs[0];
    },
    rerunFailedJobs: async (runId) => {
      await github('POST', `${base}/runs/${runId}/rerun-failed-jobs`);
    },
    runJobs: async (runId) => {
      const jobs: GitHubJob[] = [];
      for await (const job of jobsOf(runId)) jobs.push(job);
      return jobs;
    },
    rerunJob: async (jobId) => {
      await github('POST', `${base}/jobs/${jobId}/rerun`);
    },
    rerunRun: async (runId) => {
      await github('POST', `${base}/runs/${runId}/rerun`);
    },
    startWaiter: async (name, input) => {
      try {
        await sfn.send(new StartExecutionCommand({ stateMachineArn: requiredEnv('WAITER_ARN'), name, input: JSON.stringify(input) }));
      } catch (error) {
        if (!(error instanceof ExecutionAlreadyExists)) throw error;
      }
    },
  });
}

/** repository ごとの SpotRerun (token を repository ごとに絞るため)。キーは repository の名前 (無ければ空文字) */
const spotReruns = new Map<string, ReturnType<typeof createSpotRerun>>();
// 環境変数の確認は最初の呼び出しまで遅らせる (テストでこのモジュールを読み込めるように)
let targets: GitHubTargets | undefined;
const instance = (repo: string | undefined) => {
  targets ??= githubTargetsFromEnvironment();
  const key = repo ?? '';
  let spotRerun = spotReruns.get(key);
  if (!spotRerun) {
    spotRerun = createDefaultSpotRerun(targets, repo);
    spotReruns.set(key, spotRerun);
  }
  return spotRerun;
};
/** EventBridge から中断を受け、待ち合わせを始める (GitHub は呼ばない) */
export const interruptedHandler = (event: InterruptionEvent) => instance(undefined).interrupted(event);
/** 再実行を待つ Step Functions から呼ぶ */
export const waiterHandler = async (event: WaiterEvent) => {
  targets ??= githubTargetsFromEnvironment();
  // 一覧から外した repository の待ち合わせ (deploy の前に始まったもの) は、GitHub を呼ばずに終える (失敗にすると 24 時間やり直し続ける)
  if (!hasRepo(targets, event.repo)) {
    console.log(JSON.stringify({ action: event.action, repo: event.repo, skipped: 'The repository is not registered anymore' }));
    return event.action === 'findJob' ? { found: false } : { done: true, rerun: false, reason: 'The repository is not registered anymore' };
  }
  return event.action === 'findJob' ? instance(event.repo).findJob(event) : instance(event.repo).rerunIfFailed(event);
};
