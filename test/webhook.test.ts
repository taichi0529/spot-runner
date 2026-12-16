import type { LambdaFunctionURLEvent } from 'aws-lambda';
import { createHmac } from 'node:crypto';
import type { RunnerRequest } from '../lambda/types';
import { createHandler, decide, MAX_LAUNCHES_PER_JOB, parseLabels, verifySignature, type RunnerVariant, type WebhookConfig } from '../lambda/webhook';

const SECRET = 'webhook-secret';
const config: WebhookConfig = {
  targets: { scope: 'repository', owner: 'my-org', repos: ['my-repo'] },
  runnerNamePrefix: 'TestRunner',
  labels: {
    'testrunner-ec2-ubuntu': { type: 'ec2-ubuntu', size: 'large' },
    'testrunner-ec2-ubuntu-large': { type: 'ec2-ubuntu', size: 'large' },
    'testrunner-ec2-ubuntu-xlarge': { type: 'ec2-ubuntu', size: 'xlarge' },
    'testrunner-ec2-al2023': { type: 'ec2-al2023', size: 'large' },
    'testrunner-ec2-mine': { type: 'ec2-mine', size: 'large' },
    'testrunner-ec2-mine-xlarge': { type: 'ec2-mine', size: 'xlarge' },
  },
};

function sign(body: string, secret = SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

function payload(overrides: { action?: string; labels?: unknown; repo?: string } = {}) {
  return {
    action: overrides.action ?? 'queued',
    repository: { full_name: overrides.repo ?? 'my-org/my-repo' },
    workflow_job: { id: 111, run_id: 222, run_attempt: 2, labels: overrides.labels ?? ['self-hosted', 'TestRunner-ec2-mine'] },
  };
}

function event(body: string, headers: Record<string, string>, isBase64Encoded = false): LambdaFunctionURLEvent {
  return { body: isBase64Encoded ? Buffer.from(body).toString('base64') : body, headers, isBase64Encoded } as LambdaFunctionURLEvent;
}

describe('verifySignature', () => {
  const body = '{"a":1}';

  test('正しい署名を受け付ける', () => {
    expect(verifySignature(body, sign(body), SECRET)).toBe(true);
  });

  test.each([
    ['ヘッダーが無い', undefined],
    ['sha1 形式', `sha1=${createHmac('sha1', SECRET).update(body).digest('hex')}`],
    ['別の secret', sign(body, 'other')],
    ['長さが違う', 'sha256=abcd'],
  ])('不正な署名を弾く: %s', (_, header) => {
    expect(verifySignature(body, header, SECRET)).toBe(false);
  });

  test('secret が空なら、空の鍵で作った署名も弾く', () => {
    expect(verifySignature(body, sign(body, ''), '')).toBe(false);
  });
});

describe('decide', () => {
  test('自前ラベルの queued ジョブは起動する', () => {
    expect(decide('workflow_job', payload(), config)).toEqual({
      launch: {
        provider: 'ec2',
        repo: 'my-repo',
        os: 'mine',
        size: 'large',
        jobId: 111,
        runId: 222,
        runAttempt: 2,
        labels: ['self-hosted', 'TestRunner-ec2-mine'],
        runnerName: 'TestRunner-ec2-mine-111-2',
      },
      type: 'ec2-mine',
    });
  });

  test('ラベルの大文字小文字は区別せず、runner は決まった表記のラベルで登録する', () => {
    expect(decide('workflow_job', payload({ labels: ['Self-Hosted', 'testrunner-ec2-ubuntu'] }), config)).toMatchObject({
      launch: { provider: 'ec2', os: 'ubuntu', labels: ['self-hosted', 'TestRunner-ec2-ubuntu'] },
    });
  });

  test('config の AMI はラベル <projectName>-ec2-<AMI の名前>[-<サイズ>] で選ぶ', () => {
    const labels = { ...config.labels, 'testrunner-ec2-ubuntu-php85-xlarge': { type: 'ec2-ubuntu-php85', size: 'xlarge' } } as const;
    expect(decide('workflow_job', payload({ labels: ['self-hosted', 'TestRunner-ec2-ubuntu-php85-xlarge'] }), { ...config, labels })).toMatchObject({
      launch: { provider: 'ec2', os: 'ubuntu-php85', size: 'xlarge', labels: ['self-hosted', 'TestRunner-ec2-ubuntu-php85-xlarge'] },
      type: 'ec2-ubuntu-php85',
    });
  });

  test('ec2 の OS はラベルで選ぶ (<projectName>-ec2-ubuntu は Ubuntu、<projectName>-ec2-al2023 は Amazon Linux 2023)', () => {
    expect(decide('workflow_job', payload({ labels: ['self-hosted', 'TestRunner-ec2-al2023'] }), config)).toEqual({
      launch: {
        provider: 'ec2',
        repo: 'my-repo',
        os: 'al2023',
        size: 'large',
        jobId: 111,
        runId: 222,
        runAttempt: 2,
        labels: ['self-hosted', 'TestRunner-ec2-al2023'],
        runnerName: 'TestRunner-ec2-al2023-111-2',
      },
      type: 'ec2-al2023',
    });
  });

  test.each([
    ['TestRunner-ec2-ubuntu-xlarge', 'ec2-ubuntu', 'xlarge'],
    ['TestRunner-ec2-mine-xlarge', 'ec2-mine', 'xlarge'],
    ['TestRunner-ec2-ubuntu-large', 'ec2-ubuntu', 'large'],
  ])('サイズはラベルの末尾で選ぶ: %s', (label, type, size) => {
    expect(decide('workflow_job', payload({ labels: ['self-hosted', label] }), config)).toEqual({
      launch: expect.objectContaining({ size, labels: ['self-hosted', label], runnerName: `${label}-111-2` }),
      type,
    });
  });

  test('サイズ付きのラベルも大文字小文字は区別せず、決まった表記で登録する', () => {
    expect(decide('workflow_job', payload({ labels: ['self-hosted', 'TESTRUNNER-EC2-Mine-XLarge'] }), config)).toMatchObject({
      launch: { size: 'xlarge', labels: ['self-hosted', 'TestRunner-ec2-mine-xlarge'], runnerName: 'TestRunner-ec2-mine-xlarge-111-2' },
    });
  });

  describe('複数の repository (github.repos)', () => {
    const multiple: WebhookConfig = { ...config, targets: { scope: 'repository', owner: 'my-user', repos: ['repo-a', 'Repo-B'] } };

    test.each([
      ['my-user/repo-a', 'repo-a'],
      ['my-user/Repo-B', 'Repo-B'],
      ['MY-USER/repo-b', 'Repo-B'],
    ])('一覧の repository のジョブは、その repository に登録する runner を起動する: %s', (repository, repo) => {
      expect(decide('workflow_job', payload({ repo: repository }), multiple)).toMatchObject({
        launch: { repo, runnerName: 'TestRunner-ec2-mine-111-2' },
      });
    });

    test.each(['my-user/repo-c', 'other-user/repo-a', 'my-user'])('一覧に無い repository のジョブでは起動しない: %s', (repository) => {
      expect(decide('workflow_job', payload({ repo: repository }), multiple)).toEqual({ ignore: `Ignored repository: ${repository}` });
    });
  });

  test.each([
    ['queued 以外', 'workflow_job', payload({ action: 'completed' })],
    ['workflow_job 以外', 'push', payload()],
    ['別の repository', 'workflow_job', payload({ repo: 'someone/else' })],
    ['ubuntu-latest', 'workflow_job', payload({ labels: ['ubuntu-latest'] })],
    ['CodeBuild のラベル', 'workflow_job', payload({ labels: ['codebuild-TestRunner-codebuild-1-1'] })],
    ['ラベルを変える前の Ubuntu の ec2', 'workflow_job', payload({ labels: ['self-hosted', 'TestRunner-ec2'] })],
    ['self-hosted が無い', 'workflow_job', payload({ labels: ['TestRunner-ec2-ubuntu'] })],
    ['runner のラベルが 2 つ', 'workflow_job', payload({ labels: ['self-hosted', 'TestRunner-ec2-ubuntu', 'TestRunner-ec2-mine'] })],
    ['ラベルが配列でない', 'workflow_job', payload({ labels: 'self-hosted' })],
    ['他のラベルも付いている', 'workflow_job', payload({ labels: ['self-hosted', 'TestRunner-ec2-mine', 'linux'] })],
    ['prototype のメンバー名', 'workflow_job', payload({ labels: ['self-hosted', 'constructor'] })],
    ['config に無い AMI', 'workflow_job', payload({ labels: ['self-hosted', 'TestRunner-ec2-gpu'] })],
    ['config に無いサイズ', 'workflow_job', payload({ labels: ['self-hosted', 'TestRunner-ec2-ubuntu-2xlarge'] })],
    ['サイズを 3 つ目のラベルにした', 'workflow_job', payload({ labels: ['self-hosted', 'TestRunner-ec2-ubuntu', 'xlarge'] })],
  ])('対象外は無視する: %s', (_, eventName, body) => {
    expect(decide(eventName, body, config)).toHaveProperty('ignore');
  });

  test.each([
    ['種類が今のコードに無い', { type: 'ec2', size: 'large' }],
    ['provider の分からない種類', { type: 'codebuild', size: 'large' }],
    ['サイズが今のコードに無い', { type: 'ec2-mine', size: '4xlarge' }],
    ['サイズを入れる前の形 (ラベル → 種類)', 'ec2-mine'],
  ])('環境変数のラベルが今のコードと合わなければ無視する (deploy の途中): %s', (_, variant) => {
    const stale = { ...config, labels: { 'testrunner-ec2-mine': variant as unknown as RunnerVariant } };
    expect(decide('workflow_job', payload(), stale)).toHaveProperty('ignore');
  });
});

describe('parseLabels', () => {
  const unsized = JSON.stringify({ 'testrunner-ec2-mine': 'ec2-mine' });

  test('サイズを付けないラベルは large、サイズ付きのラベルは書いたサイズ', () => {
    expect(parseLabels(unsized, JSON.stringify({ 'testrunner-ec2-mine-xlarge': { type: 'ec2-mine', size: 'xlarge' } }))).toEqual({
      'testrunner-ec2-mine': { type: 'ec2-mine', size: 'large' },
      'testrunner-ec2-mine-xlarge': { type: 'ec2-mine', size: 'xlarge' },
    });
  });

  test('サイズを足す前の環境変数 (RUNNER_SIZED_LABELS が無い) でも、サイズを付けないラベルのジョブは起動する (deploy の途中)', () => {
    const labels = parseLabels(unsized, undefined);
    expect(labels).toEqual({ 'testrunner-ec2-mine': { type: 'ec2-mine', size: 'large' } });
    expect(decide('workflow_job', payload(), { ...config, labels })).toHaveProperty('launch');
  });
});

describe('handler', () => {
  /** existing: 既にある実行の状態。RUNNING は StartExecution が冪等に成功し、過去の開始時刻を返す */
  function setup(existing: Record<string, string> = {}) {
    const startExecution = jest.fn(async (name: string, _input: RunnerRequest) => {
      if (!(name in existing)) return new Date();
      return existing[name] === 'RUNNING' ? new Date(Date.now() - 60_000) : undefined;
    });
    const executionStatus = jest.fn(async (name: string) => existing[name]);
    const handler = createHandler({ config, webhookSecret: async () => SECRET, startExecution, executionStatus });
    return { handler, startExecution };
  }

  function signed(body: unknown, isBase64Encoded = false) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return event(text, { 'x-github-event': 'workflow_job', 'x-hub-signature-256': sign(text) }, isBase64Encoded);
  }

  test('署名が不正なら 401 を返し何もしない', async () => {
    const { handler, startExecution } = setup();
    const body = JSON.stringify(payload());
    const result = await handler(event(body, { 'x-github-event': 'workflow_job', 'x-hub-signature-256': sign(body, 'other') }));
    expect(result.statusCode).toBe(401);
    expect(startExecution).not.toHaveBeenCalled();
  });

  test('対象外のジョブは 200 を返し何もしない', async () => {
    const { handler, startExecution } = setup();
    expect((await handler(signed(payload({ labels: ['ubuntu-latest'] })))).statusCode).toBe(200);
    expect(startExecution).not.toHaveBeenCalled();
  });

  test('対象のジョブは job と attempt ごとに固定の名前で Step Functions を起動する (base64 の body も読む)', async () => {
    const { handler, startExecution } = setup();
    expect((await handler(signed(payload(), true))).statusCode).toBe(202);
    expect(startExecution).toHaveBeenCalledWith('ec2-mine-111-2', expect.objectContaining({ provider: 'ec2', os: 'mine', jobId: 111 }));
  });

  test('実行名には runner の種類を使う (同じジョブ番号でも OS ごとに別の名前)', async () => {
    const { handler, startExecution } = setup();
    await handler(signed(payload({ labels: ['self-hosted', 'TestRunner-ec2-al2023'] })));
    expect(startExecution).toHaveBeenCalledWith('ec2-al2023-111-2', expect.objectContaining({ provider: 'ec2', os: 'al2023' }));
  });

  test.each(['RUNNING', 'SUCCEEDED'])('同じ実行が %s なら 200 を返し、起動し直さない', async (status) => {
    const { handler, startExecution } = setup({ 'ec2-mine-111-2': status });
    const result = await handler(signed(payload()));
    expect(result).toMatchObject({ statusCode: 200, body: expect.stringContaining('Already started') });
    expect(startExecution).toHaveBeenCalledTimes(1);
  });

  test.each(['FAILED', 'TIMED_OUT', 'ABORTED'])('前の実行が %s なら、再配信で別名の実行を起動する', async (status) => {
    const { handler, startExecution } = setup({ 'ec2-mine-111-2': status, 'ec2-mine-111-2-r2': 'FAILED' });
    expect((await handler(signed(payload()))).statusCode).toBe(202);
    expect(startExecution.mock.calls.map(([name]) => name)).toEqual(['ec2-mine-111-2', 'ec2-mine-111-2-r2', 'ec2-mine-111-2-r3']);
  });

  test('起動し直す回数には上限がある', async () => {
    const names = ['ec2-mine-111-2', ...Array.from({ length: MAX_LAUNCHES_PER_JOB - 1 }, (_, i) => `ec2-mine-111-2-r${i + 2}`)];
    const { handler, startExecution } = setup(Object.fromEntries(names.map((n) => [n, 'FAILED'])));
    expect((await handler(signed(payload()))).statusCode).toBe(200);
    expect(startExecution).toHaveBeenCalledTimes(MAX_LAUNCHES_PER_JOB);
  });

  test.each([
    ['JSON でない', 'not json'],
    ['object でない', 'null'],
  ])('署名は正しいが %s なら 400', async (_, body) => {
    const { handler } = setup();
    expect((await handler(signed(body))).statusCode).toBe(400);
  });
});
