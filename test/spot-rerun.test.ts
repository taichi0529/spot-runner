import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { GitHubApiError } from '../lambda/github-app';
import { createSpotRerun, MAX_RUN_ATTEMPT, type GitHubJob, type GitHubRun, type InterruptionEvent, type SpotRerunDeps, type WaiterInput } from '../lambda/spot-rerun';
import type { RunnerConfig } from '../lib/config';
import { RunnerStack } from '../lib';

const NAME = 'TestRunner-ec2-ubuntu-100-1';
const job = (extra: Partial<GitHubJob> = {}): GitHubJob => ({
  id: 100,
  run_id: 70,
  run_attempt: 1,
  conclusion: 'failure',
  runner_name: NAME,
  completed_at: '2026-10-24T10:05:00Z',
  ...extra,
});
const run = (extra: Partial<GitHubRun> = {}): GitHubRun => ({
  id: 70,
  status: 'completed',
  run_attempt: 1,
  workflow_id: 5,
  head_branch: 'main',
  head_sha: 'aaa',
  event: 'push',
  ...extra,
});

function setup(
  state: { runnerName?: string; repo?: string; jobs?: Record<number, GitHubJob>; candidates?: readonly GitHubJob[]; runs?: readonly (GitHubRun | undefined)[]; latestRun?: GitHubRun; runJobs?: readonly GitHubJob[]; rerunFailedJobsError?: Error } = {},
) {
  const runs = [...(state.runs ?? [run()])];
  const jobs = state.jobs ?? { 100: job() };
  const deps = {
    instanceRunner: jest.fn(async () => (state.runnerName === undefined ? undefined : { runnerName: state.runnerName, ...(state.repo === undefined ? {} : { repo: state.repo }) })),
    job: jest.fn(async (id: number): Promise<GitHubJob | undefined> => jobs[id]),
    candidateJobs: jest.fn(async function* () {
      yield* state.candidates ?? [];
    }),
    // 呼ぶたびに次の状態の run を返す (最後の状態はそのまま)
    run: jest.fn(async () => (runs.length > 1 ? runs.shift() : runs[0])),
    latestRun: jest.fn(async (r: GitHubRun) => state.latestRun ?? r),
    rerunFailedJobs: jest.fn(async () => {
      if (state.rerunFailedJobsError) throw state.rerunFailedJobsError;
    }),
    runJobs: jest.fn(async () => state.runJobs ?? Object.values(jobs)),
    rerunJob: jest.fn(async () => undefined),
    rerunRun: jest.fn(async () => undefined),
    startWaiter: jest.fn(async (_name: string, _input: WaiterInput) => undefined),
  } satisfies SpotRerunDeps;
  return { deps, rerun: createSpotRerun(deps) };
}

const time = '2026-10-24T10:00:00Z';
const ec2Warning = { source: 'aws.ec2', 'detail-type': 'EC2 Spot Instance Interruption Warning', time, detail: { 'instance-id': 'i-1' } } as const;

describe('spot rerun: 一覧から外した repository の待ち合わせ', () => {
  test('deploy の前に始まった待ち合わせは、GitHub を呼ばずに終える (失敗にして 24 時間やり直し続けない)', async () => {
    const env = { GITHUB_OWNER: 'my-user', GITHUB_REPO: 'repo-a', GITHUB_REPOS: '["repo-a","repo-b"]' };
    const saved = { ...process.env };
    Object.assign(process.env, env);
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    try {
      let waiterHandler!: typeof import('../lambda/spot-rerun').waiterHandler;
      jest.isolateModules(() => {
        ({ waiterHandler } = require('../lambda/spot-rerun') as typeof import('../lambda/spot-rerun'));
      });
      await expect(waiterHandler({ action: 'findJob', runnerName: NAME, interruptedAt: time, repo: 'repo-c' })).resolves.toEqual({ found: false });
      await expect(waiterHandler({ action: 'rerunIfFailed', jobId: 100, runId: 70, repo: 'Repo-C' })).resolves.toEqual({
        done: true,
        rerun: false,
        reason: 'The repository is not registered anymore',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      process.env = saved;
    }
  });
});

describe('spot rerun: 中断を受けたとき', () => {
  test('中断された instance ごとに 1 つ待ち合わせを始める (ジョブは中断が終わってから探す)', async () => {
    const { deps, rerun } = setup({ runnerName: NAME });
    await expect(rerun.interrupted(ec2Warning)).resolves.toEqual({ waiting: NAME });
    expect(deps.instanceRunner).toHaveBeenCalledWith('i-1');
    expect(deps.startWaiter).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^rerun-${NAME}-[0-9a-f]{8}$`)), { runnerName: NAME, interruptedAt: time });
    expect(deps.job).not.toHaveBeenCalled();
    // 同じ中断の通知は同じ名前、同じ名前で起動し直した runner の中断は別の名前
    await rerun.interrupted(ec2Warning);
    await rerun.interrupted({ ...ec2Warning, detail: { 'instance-id': 'i-2' } });
    const [first, again, other] = deps.startWaiter.mock.calls.map(([name]) => name);
    expect(again).toBe(first);
    expect(other).not.toBe(first);
  });

  test('instance の repository (GitHubRepository タグ) を待ち合わせに渡す', async () => {
    const { deps, rerun } = setup({ runnerName: NAME, repo: 'Repo-B' });
    await rerun.interrupted(ec2Warning);
    expect(deps.startWaiter).toHaveBeenCalledWith(expect.any(String), { runnerName: NAME, interruptedAt: time, repo: 'Repo-B' });
  });

  test('実行の名前は 80 文字に収める', async () => {
    const long = `${'p'.repeat(32)}-ec2-ubuntu-12345678901234567890-12`;
    const { deps, rerun } = setup({ runnerName: long });
    await rerun.interrupted(ec2Warning);
    expect(deps.startWaiter.mock.calls[0]?.[0].length).toBeLessThanOrEqual(80);
  });

  test('このスタックの runner でない instance は無視する', async () => {
    const { deps, rerun } = setup({ runnerName: undefined });
    await expect(rerun.interrupted(ec2Warning)).resolves.toHaveProperty('ignored');
    expect(deps.startWaiter).not.toHaveBeenCalled();
  });

  test('EC2 の中断予告でないイベント (前の版から上げる deploy の途中に届く Fargate の task の停止など) は、instance を調べずに無視する', async () => {
    const { deps, rerun } = setup();
    const ecsStop = { source: 'aws.ecs', 'detail-type': 'ECS Task State Change', time, detail: { taskArn: 'arn:aws:ecs:us-west-2:1:task/c/t1' } };
    await expect(rerun.interrupted(ecsStop as unknown as InterruptionEvent)).resolves.toHaveProperty('ignored');
    await expect(rerun.interrupted({ ...ec2Warning, detail: {} } as unknown as InterruptionEvent)).resolves.toHaveProperty('ignored');
    // 空や instance の ID の形でない値も、絞り込みの無い DescribeInstances にしない
    await expect(rerun.interrupted({ ...ec2Warning, detail: { 'instance-id': '' } })).resolves.toHaveProperty('ignored');
    expect(deps.instanceRunner).not.toHaveBeenCalled();
    expect(deps.startWaiter).not.toHaveBeenCalled();
  });
});

describe('spot rerun: 中断された runner のジョブを探す', () => {
  const input = { runnerName: NAME, interruptedAt: time };

  test('多くは runner 名のジョブを取っている', async () => {
    const { deps, rerun } = setup();
    await expect(rerun.findJob(input)).resolves.toEqual({ found: true, jobId: 100, runId: 70 });
    expect(deps.job).toHaveBeenCalledWith(100);
    expect(deps.candidateJobs).not.toHaveBeenCalled();
  });

  test('runner 名のジョブを別の runner が取っていれば、動いている run と最近の run のジョブから探す', async () => {
    const { rerun } = setup({ jobs: { 100: job({ runner_name: 'other' }) }, candidates: [job({ id: 5, runner_name: 'x' }), job({ id: 9, run_id: 90 })] });
    await expect(rerun.findJob(input)).resolves.toEqual({ found: true, jobId: 9, runId: 90 });
  });

  test('runner 名のジョブが消えていても、ほかの run から探す', async () => {
    const { rerun } = setup({ jobs: {}, candidates: [job({ id: 9, run_id: 90 })] });
    await expect(rerun.findJob(input)).resolves.toEqual({ found: true, jobId: 9, runId: 90 });
  });

  test('ジョブを取る前に中断された runner は待たない (ジョブは別の runner が取る)', async () => {
    const { rerun } = setup({ jobs: { 100: job({ runner_name: 'other' }) }, candidates: [job({ runner_name: 'other' })] });
    await expect(rerun.findJob(input)).resolves.toEqual({ found: false });
  });

  test('中断の前に終わっていたジョブは待たない (本当の失敗を再実行しない)', async () => {
    const { rerun } = setup({ jobs: { 100: job({ completed_at: '2026-10-24T09:59:59Z' }) } });
    await expect(rerun.findJob(input)).resolves.toEqual({ found: false });
    await expect(setup({ jobs: { 100: job({ completed_at: null }) } }).rerun.findJob(input)).resolves.toMatchObject({ found: true });
  });
});

describe('spot rerun: run が終わったら再実行する', () => {
  const check = { jobId: 100, runId: 70 };

  test('run が終わるまでは待つ (GitHub は run が終わってからしか再実行を受け付けない)', async () => {
    const { deps, rerun } = setup({ runs: [run({ status: 'in_progress' })] });
    await expect(rerun.rerunIfFailed(check)).resolves.toEqual({ done: false });
    expect(deps.rerunFailedJobs).not.toHaveBeenCalled();
  });

  test.each(['failure', 'cancelled'])('ジョブが %s で終わっていれば、run の失敗したジョブを再実行する', async (conclusion) => {
    const { deps, rerun } = setup({ jobs: { 100: job({ conclusion }) } });
    await expect(rerun.rerunIfFailed(check)).resolves.toEqual({ done: true, rerun: true });
    expect(deps.rerunFailedJobs).toHaveBeenCalledWith(70);
  });

  test.each([
    ['ジョブが成功していた', { jobs: { 100: job({ conclusion: 'success' }) } }],
    ['同じ run のほかの中断や手での Re-run で、もう再実行された (新しい実行が終わるのを待たない)', { runs: [run({ run_attempt: 2, status: 'in_progress' })] }],
    [`run が ${MAX_RUN_ATTEMPT} 回目の実行まで中断された`, { runs: [run({ run_attempt: MAX_RUN_ATTEMPT })], jobs: { 100: job({ run_attempt: MAX_RUN_ATTEMPT }) } }],
    ['同じ workflow・branch・イベントに別のコミットの新しい run がある', { latestRun: run({ id: 71, head_sha: 'bbb' }) }],
    ['ジョブが消えた', { jobs: {} }],
    ['run が消えた', { runs: [undefined] }],
  ] as const)('%s ときは再実行しない', async (_, state) => {
    const { deps, rerun } = setup(state);
    await expect(rerun.rerunIfFailed(check)).resolves.toMatchObject({ done: true, rerun: false });
    expect(deps.rerunFailedJobs).not.toHaveBeenCalled();
  });

  test('同じコミットの新しい run (push と pull_request の両方で動く workflow など) があっても再実行する', async () => {
    const { deps, rerun } = setup({ latestRun: run({ id: 71 }) });
    await expect(rerun.rerunIfFailed(check)).resolves.toMatchObject({ rerun: true });
    expect(deps.rerunFailedJobs).toHaveBeenCalledWith(70);
  });

  test('ほかの待ち合わせが先に再実行して断られたら、再実行済みとして終わる', async () => {
    const { deps, rerun } = setup({ runs: [run(), run({ run_attempt: 2, status: 'queued' })], rerunFailedJobsError: new GitHubApiError(403, 'already') });
    await expect(rerun.rerunIfFailed(check)).resolves.toMatchObject({ done: true, rerun: false });
    expect(deps.rerunRun).not.toHaveBeenCalled();
  });

  describe('失敗したジョブが無いと断られたとき (cancelled だけの run)', () => {
    const cancelled = job({ conclusion: 'cancelled' });
    const noFailedJobs = new GitHubApiError(403, 'This workflow run cannot be retried');

    test('cancelled のジョブが中断されたものだけなら、そのジョブだけを再実行する (成功したジョブは走り直さない)', async () => {
      const { deps, rerun } = setup({ jobs: { 100: cancelled }, runJobs: [cancelled, job({ id: 101, conclusion: 'success' })], rerunFailedJobsError: noFailedJobs });
      await expect(rerun.rerunIfFailed(check)).resolves.toEqual({ done: true, rerun: true });
      expect(deps.rerunJob).toHaveBeenCalledWith(100);
      expect(deps.rerunRun).not.toHaveBeenCalled();
    });

    test('cancelled のジョブがいくつもあれば、取りこぼさないよう run 全体を再実行する', async () => {
      const { deps, rerun } = setup({ jobs: { 100: cancelled }, runJobs: [cancelled, job({ id: 101, conclusion: 'cancelled' })], rerunFailedJobsError: noFailedJobs });
      await expect(rerun.rerunIfFailed(check)).resolves.toEqual({ done: true, rerun: true });
      expect(deps.rerunRun).toHaveBeenCalledWith(70);
      expect(deps.rerunJob).not.toHaveBeenCalled();
    });

    test.each([
      ['中断されたジョブが failure', { jobs: { 100: job() } }],
      ['同じ run に failure のジョブがある', { jobs: { 100: cancelled }, runJobs: [cancelled, job({ id: 101 })] }],
      ['同じ run に timed_out のジョブがある', { jobs: { 100: cancelled }, runJobs: [cancelled, job({ id: 101, conclusion: 'timed_out' })] }],
      ['rate limit で断られた', { jobs: { 100: cancelled }, rerunFailedJobsError: new GitHubApiError(403, 'You have exceeded a secondary rate limit') }],
    ] as const)('%s ときは、別の理由で断られたのでやり直させる', async (_, state) => {
      const { deps, rerun } = setup({ rerunFailedJobsError: noFailedJobs, ...state });
      await expect(rerun.rerunIfFailed(check)).rejects.toThrow(GitHubApiError);
      expect(deps.rerunJob).not.toHaveBeenCalled();
      expect(deps.rerunRun).not.toHaveBeenCalled();
    });

    test('rate limit で断られたら、run を読み直さない', async () => {
      const { deps, rerun } = setup({ rerunFailedJobsError: new GitHubApiError(403, 'API rate limit exceeded') });
      await expect(rerun.rerunIfFailed(check)).rejects.toThrow('rate limit');
      expect(deps.run).toHaveBeenCalledTimes(1);
      expect(deps.runJobs).not.toHaveBeenCalled();
    });

    test('断られたあとに run が消えていれば終わる', async () => {
      const { deps, rerun } = setup({ jobs: { 100: cancelled }, runs: [run(), undefined], rerunFailedJobsError: noFailedJobs });
      await expect(rerun.rerunIfFailed(check)).resolves.toMatchObject({ done: true, rerun: false });
      expect(deps.rerunJob).not.toHaveBeenCalled();
    });
  });

  test('branch の無い run は、新しい run があるかを確かめない', async () => {
    const { deps, rerun } = setup({ runs: [run({ head_branch: null })], latestRun: run({ id: 71, head_sha: 'bbb' }) });
    await expect(rerun.rerunIfFailed(check)).resolves.toMatchObject({ rerun: true });
    expect(deps.latestRun).not.toHaveBeenCalled();
  });

  test('GitHub の一時的なエラーは呼び出し元 (Step Functions) にやり直させる', async () => {
    const { deps, rerun } = setup({ rerunFailedJobsError: new GitHubApiError(502, 'bad gateway') });
    await expect(rerun.rerunIfFailed(check)).rejects.toThrow('bad gateway');
    expect(deps.rerunRun).not.toHaveBeenCalled();
  });

  test(`${MAX_RUN_ATTEMPT - 1} 回目の実行までは再実行する`, async () => {
    const attempt = MAX_RUN_ATTEMPT - 1;
    const { rerun } = setup({ runs: [run({ run_attempt: attempt })], jobs: { 100: job({ run_attempt: attempt }) } });
    await expect(rerun.rerunIfFailed(check)).resolves.toMatchObject({ rerun: true });
  });
});

describe('SpotRerun construct', () => {
  const config: RunnerConfig = {
    github: { owner: 'my-org', repo: 'my-repo' },
    projectName: 'TestRunner',
    architecture: 'arm64',
  };
  const synth = (spot?: boolean) => Template.fromStack(new RunnerStack(new App(), 'Test', { config: { ...config, spot } }));
  /** Spot の中断を受ける rule (AMI の作成を受ける Image Builder の rule は除く) */
  const interruptionRules = (template: Template) =>
    Object.values(template.findResources('AWS::Events::Rule'))
      .map((r) => r.Properties.EventPattern)
      .filter((pattern) => pattern && !pattern['detail-type']?.[0]?.startsWith('EC2 Image Builder'));

  test('EC2 の Spot の中断予告だけを受ける', () => {
    expect(interruptionRules(synth())).toEqual([{ source: ['aws.ec2'], 'detail-type': ['EC2 Spot Instance Interruption Warning'] }]);
  });

  test('Spot を使わない (spot: false) なら作らない', () => {
    const template = synth(false);
    const ids = Object.keys(template.toJSON().Resources);
    expect(ids.filter((id) => id.startsWith('SpotRerun'))).toEqual([]);
    expect(interruptionRules(template)).toEqual([]);
    // 片付け (reaper) とオーケストレーターは残る
    expect(ids.some((id) => id.startsWith('Reaper'))).toBe(true);
  });

  test('待ち合わせは中断が終わってからジョブを探し、1 分ごとに run を確かめ、24 時間で打ち切る。エラーでは終わらずにやり直し、アラームを鳴らす', () => {
    const template = synth();
    const machines = template.findResources('AWS::StepFunctions::StateMachine');
    const [waiter] = Object.entries(machines).filter(([id]) => id.startsWith('SpotRerunWaiter')).map(([, r]) => r);
    const [, parts] = waiter.Properties.DefinitionString['Fn::Join'];
    const definition = JSON.parse(parts.map((p: unknown) => (typeof p === 'string' ? p : 'REF')).join(''));
    // repository を運ぶ前の版が始めた待ち合わせ ($.repo が無い) には、1 つ目の repository を入れてから始める
    expect(definition).toMatchObject({ StartAt: 'HasRepository', TimeoutSeconds: 24 * 3600 });
    expect(definition.States.HasRepository).toEqual({
      Type: 'Choice',
      Choices: [{ Variable: '$.repo', IsPresent: false, Next: 'UseFirstRepository' }],
      Default: 'WaitForShutdown',
    });
    expect(definition.States.UseFirstRepository).toEqual({ Type: 'Pass', Result: 'my-repo', ResultPath: '$.repo', Next: 'WaitForShutdown' });
    expect(definition.States.FindJob.Parameters).toMatchObject({ action: 'findJob', 'repo.$': '$.repo' });
    expect(definition.States.RerunIfFailed.Parameters).toMatchObject({ action: 'rerunIfFailed', 'repo.$': '$.repo' });
    expect(definition.States.WaitForShutdown).toMatchObject({ Seconds: 180, Next: 'FindJob' });
    expect(definition.States.FindJob.Catch).toEqual([{ ErrorEquals: ['States.ALL'], ResultPath: '$.error', Next: 'WaitForShutdown' }]);
    expect(definition.States.JobFound).toMatchObject({ Choices: [{ Variable: '$.job.found', BooleanEquals: true, Next: 'WaitForRun' }], Default: 'NoJob' });
    expect(definition.States.WaitForRun).toMatchObject({ Seconds: 60, Next: 'RerunIfFailed' });
    expect(definition.States.RerunIfFailed.Catch).toEqual([{ ErrorEquals: ['States.ALL'], ResultPath: '$.error', Next: 'WaitForRun' }]);
    expect(definition.States.RunCompleted.Choices).toEqual([{ Variable: '$.check.done', BooleanEquals: true, Next: 'Done' }]);
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      EvaluationPeriods: 6,
      DatapointsToAlarm: 1,
      Metrics: Match.arrayWith([
        Match.objectLike({ Expression: 'FILL(interrupted, 0) + FILL(waiter, 0) + FILL(failed, 0) + FILL(timedOut, 0)' }),
        Match.objectLike({ Id: 'interrupted', MetricStat: Match.objectLike({ Metric: Match.objectLike({ MetricName: 'Errors' }) }) }),
        Match.objectLike({ Id: 'waiter', MetricStat: Match.objectLike({ Metric: Match.objectLike({ MetricName: 'Errors' }) }) }),
        Match.objectLike({ Id: 'failed', MetricStat: Match.objectLike({ Metric: Match.objectLike({ MetricName: 'ExecutionsFailed' }) }) }),
        Match.objectLike({ Id: 'timedOut', MetricStat: Match.objectLike({ Metric: Match.objectLike({ MetricName: 'ExecutionsTimedOut' }) }) }),
      ]),
    });
  });

  test('GitHub App の秘密鍵は待ち合わせの Lambda だけが読む', () => {
    const template = synth();
    const policies = Object.entries(template.findResources('AWS::IAM::Policy'));
    const readers = policies
      .filter(([, p]) => JSON.stringify(p.Properties.PolicyDocument).includes('secretsmanager:GetSecretValue'))
      .map(([id]) => id)
      .filter((id) => id.startsWith('SpotRerun'));
    expect(readers).toEqual([expect.stringMatching(/^SpotRerunWaiterFunction/)]);
  });
});
