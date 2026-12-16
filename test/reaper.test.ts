import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { createReaper, type ReaperDeps, type ReaperRunner, type RunnerCompute } from '../lambda/reaper';
import { RUNNER_SIZES, RUNNER_TYPE_PATTERN, type RunnerConfig } from '../lib/config';
import { RunnerStack } from '../lib';

const MINUTE = 60_000;
const NOW = 1_800_000_000_000;

function setup(state: {
  runners?: ReaperRunner[];
  /** 名前で探したときの runner (無ければ一覧と同じ) */
  found?: Record<string, ReaperRunner | null>;
  listError?: boolean;
  jobs?: Record<number, { status: string; createdAt: number; completedAt?: number }>;
  busyOnDelete?: number[];
  instances?: RunnerCompute[];
  secrets?: { id: string; runnerName: string; createdAt: number }[];
  configured?: boolean;
  jobErrors?: number[];
}) {
  const deps = {
    listRunners: jest.fn(async (_repo?: string) => {
      if (state.listError) throw new Error('runner の一覧を読めません');
      return state.runners ?? [];
    }),
    findRunner: jest.fn(async (name: string, _repo?: string) => {
      const found = state.found?.[name];
      return found === null ? undefined : (found ?? (state.runners ?? []).find((r) => r.name === name));
    }),
    job: jest.fn(async (jobId: number) => {
      if ((state.jobErrors ?? []).includes(jobId)) throw new Error(`job ${jobId} を読めません`);
      return state.jobs?.[jobId];
    }),
    deleteRunner: jest.fn(async (id: number) => !(state.busyOnDelete ?? []).includes(id)),
    listInstances: jest.fn(async () => state.instances ?? []),
    terminateInstances: jest.fn(async () => undefined),
    listJitSecrets: jest.fn(async () => state.secrets ?? []),
    deleteSecret: jest.fn(async () => undefined),
    gitHubConfigured: jest.fn(async () => state.configured ?? true),
    now: () => NOW,
  } satisfies ReaperDeps;
  return { deps, reap: createReaper({ runnerNamePrefix: 'TestRunner', idleTimeoutMs: 30 * MINUTE }, deps) };
}

const RUNNER_NAME = new RegExp(`^(.*-(?:${RUNNER_TYPE_PATTERN})(?:-(?:${RUNNER_SIZES.join('|')}))?)-\\d+-\\d+$`);
const runner = (id: number, name: string, extra: Partial<ReaperRunner> = {}): ReaperRunner => ({
  id,
  name,
  status: 'online',
  busy: false,
  // オーケストレーターは名前の runner の種類 (とサイズ) と同じラベルで登録する
  labels: [{ name: 'self-hosted' }, { name: name.replace(RUNNER_NAME, '$1') }],
  ...extra,
});
const completedLongAgo = { status: 'completed', createdAt: NOW - 120 * MINUTE, completedAt: NOW - 60 * MINUTE };

describe('reaper: runner の登録', () => {
  test('ラベルを変える前の Ubuntu の runner の名前 (<projectName>-ec2-...) には触らない', async () => {
    const { deps, reap } = setup({
      runners: [runner(1, 'TestRunner-ec2-100-1', { labels: [{ name: 'self-hosted' }, { name: 'TestRunner-ec2' }] })],
      jobs: { 100: completedLongAgo },
    });
    await expect(reap()).resolves.toMatchObject({ deletedRunners: [] });
    expect(deps.deleteRunner).not.toHaveBeenCalled();
  });

  test('instance が無く、ジョブが終わって 10 分たった runner の登録を消す', async () => {
    const { deps, reap } = setup({
      runners: [runner(1, 'TestRunner-ec2-al2023-100-1'), runner(2, 'TestRunner-ec2-ubuntu-200-1')],
      jobs: {
        100: { status: 'completed', createdAt: NOW - 60 * MINUTE, completedAt: NOW - 11 * MINUTE },
        200: { status: 'completed', createdAt: NOW - 60 * MINUTE, completedAt: NOW - 5 * MINUTE },
      },
    });
    await expect(reap()).resolves.toMatchObject({ deletedRunners: ['TestRunner-ec2-al2023-100-1'] });
    expect(deps.deleteRunner).toHaveBeenCalledTimes(1);
  });

  test('Amazon Linux 2023 の ec2 の runner (<projectName>-ec2-al2023-...) も片付ける', async () => {
    const { reap } = setup({
      runners: [
        runner(1, 'TestRunner-ec2-al2023-100-1'),
        // ラベルが名前の種類と違うものは手で登録したもの
        runner(2, 'TestRunner-ec2-al2023-200-1', { labels: [{ name: 'self-hosted' }, { name: 'TestRunner-ec2-ubuntu' }] }),
      ],
      jobs: { 100: completedLongAgo, 200: completedLongAgo },
    });
    await expect(reap()).resolves.toMatchObject({ deletedRunners: ['TestRunner-ec2-al2023-100-1'] });
  });

  test('サイズ付きの runner (<projectName>-<種類>-<サイズ>-...) も片付ける', async () => {
    const { reap } = setup({
      runners: [
        runner(1, 'TestRunner-ec2-ubuntu-xlarge-100-1'),
        runner(2, 'TestRunner-ec2-al2023-2xlarge-200-1'),
        // サイズの無いラベルで登録したものは手で登録したもの
        runner(3, 'TestRunner-ec2-al2023-xlarge-300-1', { labels: [{ name: 'self-hosted' }, { name: 'TestRunner-ec2-al2023' }] }),
      ],
      jobs: { 100: completedLongAgo, 200: completedLongAgo, 300: completedLongAgo },
    });
    await expect(reap()).resolves.toMatchObject({ deletedRunners: ['TestRunner-ec2-ubuntu-xlarge-100-1', 'TestRunner-ec2-al2023-2xlarge-200-1'] });
  });

  test('どの AMI の runner (<projectName>-ec2-<AMI の名前>[-<サイズ>]-...) も片付ける。config から外した AMI の runner も', async () => {
    const { reap } = setup({
      runners: [
        runner(1, 'TestRunner-ec2-ubuntu-php85-100-1'),
        runner(2, 'TestRunner-ec2-ubuntu-php85-xlarge-200-1'),
        runner(3, 'TestRunner-ec2-gpu-300-1', { labels: [{ name: 'self-hosted' }, { name: 'TestRunner-ec2-gpu' }] }),
      ],
      jobs: { 100: completedLongAgo, 200: completedLongAgo, 300: completedLongAgo },
    });
    await expect(reap()).resolves.toMatchObject({
      deletedRunners: ['TestRunner-ec2-ubuntu-php85-100-1', 'TestRunner-ec2-ubuntu-php85-xlarge-200-1', 'TestRunner-ec2-gpu-300-1'],
    });
  });

  test('projectName が前方一致する同じ repository の別のスタック (<projectName>-ec2-<名前>) の runner には触らない', async () => {
    // 別のスタックの projectName は TestRunner-ec2-arm。runner 名とラベルは TestRunner-ec2-arm-<種類>[-<サイズ>]。
    // fargate は前の版のスタックの runner (この版は作らないが、同じ repository に残っていることがある)
    const other = (id: number, type: string) => runner(id, `TestRunner-ec2-arm-${type}-${id}00-1`, { labels: [{ name: 'self-hosted' }, { name: `TestRunner-ec2-arm-${type}` }] });
    const { deps, reap } = setup({
      runners: [other(1, 'ec2-ubuntu'), other(2, 'fargate'), other(3, 'ec2-ubuntu-large'), other(4, 'ec2-al2023'), other(5, 'fargate-xlarge')],
      jobs: { 100: completedLongAgo, 200: completedLongAgo, 300: completedLongAgo, 400: completedLongAgo, 500: completedLongAgo },
    });
    await expect(reap()).resolves.toMatchObject({ deletedRunners: [] });
    expect(deps.deleteRunner).not.toHaveBeenCalled();
  });

  test('ジョブを実行中 (busy) の runner、ほかのプロジェクトや手で登録した runner には触らない', async () => {
    const { deps, reap } = setup({
      runners: [
        runner(1, 'TestRunner-ec2-al2023-100-1', { busy: true }),
        runner(2, 'Other-ec2-ubuntu-100-1'),
        runner(3, 'my-laptop'),
        // 同じ形の名前でも、プロジェクトのラベルが無ければ手で登録したもの
        runner(4, 'TestRunner-ec2-ubuntu-100-1', { labels: [{ name: 'self-hosted' }, { name: 'gpu' }] }),
      ],
      jobs: { 100: completedLongAgo },
    });
    await expect(reap()).resolves.toMatchObject({ deletedRunners: [] });
    expect(deps.job).not.toHaveBeenCalled();
  });

  test('instance がまだ見張りの時間内なら、名前のジョブが終わっていても登録を消さない (別のジョブを取りうる)', async () => {
    const { deps, reap } = setup({
      runners: [runner(1, 'TestRunner-ec2-ubuntu-100-1', { status: 'offline' })],
      jobs: { 100: completedLongAgo },
      instances: [{ id: 'i-booting', runnerName: 'TestRunner-ec2-ubuntu-100-1', startedAt: NOW - 20 * MINUTE }],
    });
    await expect(reap()).resolves.toMatchObject({ deletedRunners: [], terminatedInstances: [] });
    expect(deps.job).not.toHaveBeenCalled();
  });

  test('起動中 (JIT config の secret がある) の runner は、ジョブが古くても登録を消さない (承認待ちや再配信で遅れて起動した)', async () => {
    const { reap } = setup({
      runners: [runner(1, 'TestRunner-ec2-ubuntu-100-1', { status: 'offline' })],
      jobs: { 100: { status: 'queued', createdAt: NOW - 3 * 60 * MINUTE } },
      secrets: [{ id: 'arn:s', runnerName: 'TestRunner-ec2-ubuntu-100-1', createdAt: NOW - MINUTE }],
    });
    await expect(reap()).resolves.toMatchObject({ deletedRunners: [] });
  });

  test('instance も secret も無く、ジョブが始まらないまま 1 時間たった runner と、ジョブが消えた runner を消す', async () => {
    const { reap } = setup({
      runners: [runner(1, 'TestRunner-ec2-ubuntu-100-1', { status: 'offline' }), runner(2, 'TestRunner-ec2-ubuntu-300-1'), runner(3, 'TestRunner-ec2-ubuntu-400-1', { status: 'offline' })],
      jobs: {
        100: { status: 'queued', createdAt: NOW - 61 * MINUTE },
        400: { status: 'queued', createdAt: NOW - 30 * MINUTE },
      },
    });
    await expect(reap()).resolves.toMatchObject({ deletedRunners: ['TestRunner-ec2-ubuntu-100-1', 'TestRunner-ec2-ubuntu-300-1'] });
  });

  test('消す直前にジョブを取った runner (422) は、登録が残っているものとして扱う', async () => {
    const { deps, reap } = setup({
      runners: [runner(1, 'TestRunner-ec2-al2023-100-1')],
      jobs: { 100: completedLongAgo },
      busyOnDelete: [1],
    });
    await expect(reap()).resolves.toMatchObject({ deletedRunners: [] });
    expect(deps.deleteRunner).toHaveBeenCalledWith(1, undefined);
  });

  test('1 つの runner の失敗で、ほかの片付けを止めず、最後に失敗させる (アラームで気づける)', async () => {
    const { deps, reap } = setup({
      runners: [runner(1, 'TestRunner-ec2-ubuntu-100-1'), runner(2, 'TestRunner-ec2-ubuntu-200-1')],
      jobs: { 200: completedLongAgo },
      jobErrors: [100],
      secrets: [{ id: 'arn:old', runnerName: 'x', createdAt: NOW - 61 * MINUTE }],
    });
    await expect(reap()).rejects.toThrow('1 failure(s)');
    expect(deps.deleteRunner).toHaveBeenCalledWith(2, undefined);
    expect(deps.deleteSecret).toHaveBeenCalledWith('arn:old');
  });

  test('複数の repository の runner は、それぞれの repository のジョブで決め、その repository から消す', async () => {
    const { deps, reap } = setup({
      runners: [runner(1, 'TestRunner-ec2-ubuntu-100-1', { repo: 'repo-a' }), runner(1, 'TestRunner-ec2-ubuntu-200-1', { repo: 'Repo-B' })],
      jobs: { 100: completedLongAgo, 200: completedLongAgo },
    });
    await expect(reap()).resolves.toMatchObject({ deletedRunners: ['TestRunner-ec2-ubuntu-100-1', 'TestRunner-ec2-ubuntu-200-1'] });
    expect(deps.job.mock.calls).toEqual([
      [100, 'repo-a'],
      [200, 'Repo-B'],
    ]);
    // runner ID は repository ごとに振られるので、同じ ID でも repository で区別する
    expect(deps.deleteRunner.mock.calls).toEqual([
      [1, 'repo-a'],
      [1, 'Repo-B'],
    ]);
  });

  test('projectName に正規表現の記号が入っていても、その名前の runner だけを扱う', async () => {
    const deps = setup({ runners: [runner(1, 'a.b-ec2-ubuntu-1-1'), runner(2, 'aXb-ec2-ubuntu-1-1', { labels: [{ name: 'a.b-ec2-ubuntu' }] })], jobs: {} }).deps;
    const reap = createReaper({ runnerNamePrefix: 'a.b', idleTimeoutMs: 30 * MINUTE }, deps);
    await expect(reap()).resolves.toMatchObject({ deletedRunners: ['a.b-ec2-ubuntu-1-1'] });
  });
});

describe('reaper: 複数の repository (github.repos)', () => {
  /** repository ごとの runner の一覧。値が null の repository は読めない (App を入れる前など) */
  function setupRepos(byRepo: Record<string, ReaperRunner[] | null>, instances: RunnerCompute[]) {
    const { deps } = setup({ instances, jobs: {} });
    deps.listRunners.mockImplementation(async (repo?: string) => {
      const list = byRepo[repo ?? ''];
      if (list === null) throw new Error(`${repo} の runner を読めません`);
      return (list ?? []).map((r) => ({ ...r, repo }));
    });
    deps.findRunner.mockImplementation(async (name: string, repo?: string) => (byRepo[repo ?? ''] ?? []).find((r) => r.name === name));
    return { deps, reap: createReaper({ runnerNamePrefix: 'TestRunner', idleTimeoutMs: 30 * MINUTE, repos: ['repo-a', 'Repo-B'] }, deps) };
  }
  const orphan = (id: string, repo?: string): RunnerCompute => ({ id, runnerName: `TestRunner-ec2-ubuntu-${id.length}00-1`, repo, startedAt: NOW - 20 * MINUTE });

  test('runner は repository ごとに読み、instance はその repository の中で確かめる (タグの無い instance は全部の repository で探す)', async () => {
    const { deps, reap } = setupRepos({ 'repo-a': [], 'Repo-B': [] }, [orphan('i-a', 'repo-a'), orphan('i-bb', 'repo-b'), orphan('i-old')]);
    await expect(reap()).resolves.toMatchObject({ terminatedInstances: ['i-a', 'i-bb', 'i-old'] });
    expect(deps.listRunners.mock.calls).toEqual([['repo-a'], ['Repo-B']]);
    expect(deps.findRunner.mock.calls.map(([, repo]) => repo)).toEqual(['repo-a', 'repo-b', 'repo-a', 'Repo-B']);
  });

  test('タグの無い instance は、どれかの repository を読めなければ止めない (どの repository のジョブを実行中か分からない)', async () => {
    const { deps, reap } = setupRepos({ 'repo-a': [], 'Repo-B': null }, [orphan('i-old'), orphan('i-a', 'repo-a')]);
    await expect(reap()).rejects.toThrow('1 failure(s)');
    expect(deps.terminateInstances).toHaveBeenCalledWith(['i-a']);
  });

  test('一覧から外した repository の instance は、7 時間 (自分で止まる時間) を過ぎたら、どの repository も読めなくても止める', async () => {
    const old = (id: string, repo?: string): RunnerCompute => ({ ...orphan(id, repo), startedAt: NOW - (7 * 60 + 16) * MINUTE });
    const { deps, reap } = setupRepos({ 'repo-a': null, 'Repo-B': null }, [old('i-removed', 'repo-c'), orphan('i-young', 'repo-c')]);
    await expect(reap()).rejects.toThrow('2 failure(s)');
    expect(deps.terminateInstances).toHaveBeenCalledWith(['i-removed']);
    expect(deps.findRunner).not.toHaveBeenCalled();
  });

  test('一覧にあって読めない repository の instance は、何時間たっても止めない (busy かを確かめられない)', async () => {
    const old = (id: string, repo?: string): RunnerCompute => ({ ...orphan(id, repo), startedAt: NOW - 10 * 60 * MINUTE });
    const { deps, reap } = setupRepos({ 'repo-a': [], 'Repo-B': null }, [old('i-unreadable', 'Repo-B'), old('i-old')]);
    await expect(reap()).rejects.toThrow('1 failure(s)');
    expect(deps.terminateInstances).not.toHaveBeenCalled();
  });

  test('一覧から外した repository の instance (ジョブを実行中かもしれない) は止めない', async () => {
    const { deps, reap } = setupRepos({ 'repo-a': [], 'Repo-B': [] }, [orphan('i-removed', 'repo-c'), orphan('i-a', 'repo-a')]);
    await expect(reap()).resolves.toMatchObject({ terminatedInstances: ['i-a'] });
    expect(deps.findRunner.mock.calls.map(([, repo]) => repo)).toEqual(['repo-a']);
  });

  test('読めない repository があっても、読めた repository の片付けは続け、最後に失敗させる (読めない repository の instance は止めない)', async () => {
    const { deps, reap } = setupRepos({ 'repo-a': [], 'Repo-B': null }, [orphan('i-a', 'repo-a'), orphan('i-bb', 'Repo-B')]);
    await expect(reap()).rejects.toThrow('1 failure(s)');
    expect(deps.terminateInstances).toHaveBeenCalledWith(['i-a']);
  });

  test('1 つ目の repository を読めなければ、タグの無い instance も止めない', async () => {
    const { deps, reap } = setupRepos({ 'repo-a': null, 'Repo-B': [] }, [orphan('i-old'), orphan('i-bb', 'Repo-B')]);
    await expect(reap()).rejects.toThrow('1 failure(s)');
    expect(deps.terminateInstances).toHaveBeenCalledWith(['i-bb']);
  });
});

describe('reaper: instance と secret', () => {
  beforeEach(() => jest.spyOn(console, 'log').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  test('登録の無い runner のものは起動から 15 分で、空いたまま 45 分を過ぎたものも止める。実行中のものは何時間たっても止めない', async () => {
    const { deps, reap } = setup({
      runners: [
        runner(1, 'TestRunner-ec2-ubuntu-100-1', { busy: true }),
        runner(3, 'TestRunner-ec2-ubuntu-300-1'),
      ],
      jobs: { 300: { status: 'queued', createdAt: NOW - 50 * MINUTE } },
      instances: [
        { id: 'i-booting', runnerName: 'TestRunner-ec2-ubuntu-900-1', startedAt: NOW - 10 * MINUTE },
        { id: 'i-orphan', runnerName: 'TestRunner-ec2-ubuntu-901-1', startedAt: NOW - 16 * MINUTE },
        { id: 'i-untagged', startedAt: NOW - 16 * MINUTE },
        { id: 'i-busy-long', runnerName: 'TestRunner-ec2-ubuntu-100-1', startedAt: NOW - 8 * 60 * MINUTE },
        { id: 'i-idle', runnerName: 'TestRunner-ec2-ubuntu-300-1', startedAt: NOW - 46 * MINUTE },
      ],
    });
    await expect(reap()).resolves.toMatchObject({ terminatedInstances: ['i-orphan', 'i-untagged', 'i-idle'] });
    expect(deps.terminateInstances).toHaveBeenCalledWith(['i-orphan', 'i-untagged', 'i-idle']);
  });

  test('一覧で読み飛ばした runner (ページの途中で一覧が変わった) は、止める直前に名前で確かめ直して止めない', async () => {
    const { deps, reap } = setup({
      runners: [],
      found: { 'TestRunner-ec2-ubuntu-555-1': runner(9, 'TestRunner-ec2-ubuntu-555-1', { busy: true }) },
      instances: [{ id: 'i-busy-hidden', runnerName: 'TestRunner-ec2-ubuntu-555-1', startedAt: NOW - 8 * 60 * MINUTE }],
    });
    await expect(reap()).resolves.toMatchObject({ terminatedInstances: [] });
    expect(deps.findRunner).toHaveBeenCalledWith('TestRunner-ec2-ubuntu-555-1', undefined);
  });

  test('一覧に無くても、確かめ直したときに登録があれば (空いていて 45 分以内) 止めない', async () => {
    const { reap } = setup({
      runners: [],
      found: { 'TestRunner-ec2-ubuntu-100-1': runner(1, 'TestRunner-ec2-ubuntu-100-1', { status: 'offline' }) },
      instances: [{ id: 'i-booting', runnerName: 'TestRunner-ec2-ubuntu-100-1', startedAt: NOW - 20 * MINUTE }],
    });
    await expect(reap()).resolves.toMatchObject({ terminatedInstances: [] });
  });

  test('止めるのに失敗した instance と消せなかった secret は、結果に入れず最後に失敗させる', async () => {
    const { deps, reap } = setup({
      instances: [{ id: 'i-orphan', runnerName: 'TestRunner-ec2-ubuntu-901-1', startedAt: NOW - 16 * MINUTE }],
      secrets: [{ id: 'arn:old', runnerName: 'x', createdAt: NOW - 61 * MINUTE }],
    });
    deps.terminateInstances.mockRejectedValueOnce(new Error('terminate'));
    deps.deleteSecret.mockRejectedValueOnce(new Error('delete'));
    const run = reap();
    await expect(run).rejects.toThrow('2 failure(s)');
    const log = jest.mocked(console.log).mock.calls.map(([line]) => String(line)).find((line) => line.includes('"action":"reap"'));
    expect(JSON.parse(log ?? '{}')).toMatchObject({ terminatedInstances: [], deletedSecrets: 0 });
  });

  test('確かめ直しに失敗したら止めず、最後に失敗させる', async () => {
    const { deps, reap } = setup({
      runners: [],
      instances: [{ id: 'i-unknown', runnerName: 'TestRunner-ec2-ubuntu-100-1', startedAt: NOW - 46 * MINUTE }],
    });
    deps.findRunner.mockRejectedValueOnce(new Error('GitHub が応答しません'));
    await expect(reap()).rejects.toThrow('GitHub が応答しません');
    expect(deps.terminateInstances).not.toHaveBeenCalled();
  });

  test.each([
    ['instance の一覧', 'listInstances', { instances: [{ id: 'i-young', runnerName: 'TestRunner-ec2-ubuntu-100-1', startedAt: NOW - 20 * MINUTE }] }],
    ['secret の一覧', 'listJitSecrets', { secrets: [{ id: 'arn:s', runnerName: 'TestRunner-ec2-ubuntu-100-1', createdAt: NOW - MINUTE }] }],
  ] as [string, 'listInstances' | 'listJitSecrets', Parameters<typeof setup>[0]][])('%s を読めなかった回は、runner の登録を消さない (残すべき登録を見分けられない)', async (_, failing, extra) => {
    const { deps, reap } = setup({
      runners: [runner(1, 'TestRunner-ec2-ubuntu-100-1', { status: 'offline' })],
      jobs: { 100: completedLongAgo },
      ...extra,
    });
    deps[failing].mockRejectedValueOnce(new Error(`${failing} が失敗しました`));
    await expect(reap()).rejects.toThrow(failing);
    expect(deps.deleteRunner).not.toHaveBeenCalled();
  });

  test('GitHub App の secret を読めなければ、何も止めず消さずに失敗させる', async () => {
    const { deps, reap } = setup({
      runners: [runner(1, 'TestRunner-ec2-ubuntu-100-1')],
      jobs: { 100: completedLongAgo },
      instances: [{ id: 'i-orphan', runnerName: 'TestRunner-ec2-ubuntu-902-1', startedAt: NOW - 16 * MINUTE }],
    });
    deps.gitHubConfigured.mockRejectedValueOnce(new Error('AccessDenied'));
    await expect(reap()).rejects.toThrow('AccessDenied');
    expect(deps.terminateInstances).not.toHaveBeenCalled();
    expect(deps.deleteRunner).not.toHaveBeenCalled();
  });

  test('runner の一覧を読めなければ、instance を止めず (何時間たっていても)、secret は片付けて最後に失敗させる', async () => {
    const { deps, reap } = setup({
      listError: true,
      instances: [{ id: 'i-maybe-busy', runnerName: 'TestRunner-ec2-ubuntu-1-1', startedAt: NOW - 8 * 60 * MINUTE }],
      secrets: [{ id: 'arn:old', runnerName: 'x', createdAt: NOW - 61 * MINUTE }],
    });
    await expect(reap()).rejects.toThrow('runner の一覧を読めません');
    expect(deps.terminateInstances).not.toHaveBeenCalled();
    expect(deps.deleteSecret).toHaveBeenCalledWith('arn:old');
  });

  test('instance の一覧を読めなくても、secret は片付ける', async () => {
    const { deps, reap } = setup({
      secrets: [{ id: 'arn:old', runnerName: 'x', createdAt: NOW - 61 * MINUTE }],
    });
    deps.listInstances.mockRejectedValueOnce(new Error('DescribeInstances が失敗しました'));
    await expect(reap()).rejects.toThrow('DescribeInstances');
    expect(deps.deleteSecret).toHaveBeenCalledWith('arn:old');
  });

  test('GitHub App を入れる前は GitHub を見ず、secret だけ片付ける', async () => {
    const { deps, reap } = setup({
      configured: false,
      instances: [{ id: 'i-unknown', runnerName: 'TestRunner-ec2-ubuntu-1-1', startedAt: NOW - 20 * MINUTE }],
      secrets: [
        { id: 'arn:old', runnerName: 'x', createdAt: NOW - 61 * MINUTE },
        { id: 'arn:new', runnerName: 'y', createdAt: NOW - 5 * MINUTE },
      ],
    });
    await expect(reap()).resolves.toMatchObject({ terminatedInstances: [], deletedSecrets: 1 });
    expect(deps.listRunners).not.toHaveBeenCalled();
    expect(deps.deleteSecret).toHaveBeenCalledWith('arn:old');
  });
});

describe('Reaper construct', () => {
  const config: RunnerConfig = {
    github: { owner: 'my-org', repo: 'my-repo' },
    projectName: 'TestRunner',
    architecture: 'arm64',
    ec2Images: ['ubuntu', { name: 'ubuntu-php85', os: 'ubuntu', php: '8.5' }],
  };
  const synth = () => Template.fromStack(new RunnerStack(new App(), 'Test', { config }));

  test('10 分ごとに動き、runner の instance だけを止められる', () => {
    const template = synth();
    template.hasResourceProperties('AWS::Events::Rule', { ScheduleExpression: 'rate(10 minutes)' });
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          RUNNER_NAME_PREFIX: 'TestRunner',
          JIT_SECRET_PREFIX: 'TestRunner/jit/', INSTANCE_TAG_KEY: 'TestRunner-RunnerProvider', INSTANCE_TAG_VALUE: 'ec2',
        }),
      },
      Tags: Match.arrayWith([{ Key: 'TestRunner-RunnerProvider', Value: 'shared' }]),
    });
    const statements = Object.entries(template.findResources('AWS::IAM::Policy'))
      .filter(([id]) => id.startsWith('ReaperFunction'))
      .flatMap(([, p]) => p.Properties.PolicyDocument.Statement as { Action: string | string[]; Condition?: unknown }[]);
    expect(statements.find((s) => s.Action === 'ec2:TerminateInstances')?.Condition).toEqual({
      StringEquals: { 'aws:ResourceTag/TestRunner-RunnerProvider': 'ec2' },
      Null: { 'aws:ResourceTag/RunnerName': 'false' },
    });
    expect(statements.flatMap((s) => [s.Action].flat()).filter((action) => !/^(?:ec2|secretsmanager):/.test(action))).toEqual([]);
  });

  test('reaper は 5 分まで動き、Lambda の非同期の再試行はしない', () => {
    const template = synth();
    template.hasResourceProperties('AWS::Lambda::EventInvokeConfig', { MaximumRetryAttempts: 0 });
    template.hasResourceProperties('AWS::Lambda::Function', {
      Timeout: 300,
      Environment: { Variables: Match.objectLike({ RUNNER_IDLE_TIMEOUT_SECONDS: '1800' }) },
    });
  });

  test('起動の失敗・タイムアウト、webhook と reaper のエラーでアラームが ALARM になる', () => {
    const template = synth();
    for (const metricName of ['ExecutionsFailed', 'ExecutionsTimedOut']) {
      template.hasResourceProperties('AWS::CloudWatch::Alarm', {
        Namespace: 'AWS/States',
        MetricName: metricName,
        Threshold: 1,
        // 直近 30 分のうち 1 回でも起きれば ALARM
        Period: 300,
        EvaluationPeriods: 6,
        DatapointsToAlarm: 1,
        ComparisonOperator: 'GreaterThanOrEqualToThreshold',
        TreatMissingData: 'notBreaching',
      });
    }
    expect(Object.values(template.findResources('AWS::CloudWatch::Alarm', { Properties: { MetricName: 'Errors', Namespace: 'AWS/Lambda' } }))).toHaveLength(2);
  });
});
