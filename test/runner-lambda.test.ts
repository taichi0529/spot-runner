import { createVerify, generateKeyPairSync } from 'node:crypto';
import { createAppJwt, parseGitHubAppSecret } from '../lambda/github-app';
import { InvalidRequestException, ResourceNotFoundException, type CreateSecretCommand, type SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { createHandler, secretsManagerJitStore } from '../lambda/runner';
import type { RunnerRequest } from '../lambda/types';

describe('createAppJwt', () => {
  test('RS256 で署名し、iss に App ID を入れる', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const now = Date.UTC(2026, 9, 21);
    const jwt = createAppJwt('12345', privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(), now);
    const [header, payload, signature] = jwt.split('.');

    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    const iat = now / 1000 - 60;
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toEqual({ iat, exp: iat + 600, iss: '12345' });
    expect(createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
  });
});

describe('parseGitHubAppSecret', () => {
  test('appId と privateKey だけを読む (前の形式の webhookSecret が残っていても使わない)', () => {
    expect(parseGitHubAppSecret('{"appId":"1","privateKey":"k","webhookSecret":"w"}')).toEqual({ appId: '1', privateKey: 'k' });
  });

  test('CDK が作った直後 (appId / privateKey が空) はどれが足りないか示す', () => {
    expect(() => parseGitHubAppSecret('{"appId":"","privateKey":""}')).toThrow('missing appId, privateKey');
  });
});

describe('runner handler', () => {
  const request: RunnerRequest = {
    provider: 'ec2',
    os: 'ubuntu',
    jobId: 111,
    runId: 222,
    runAttempt: 1,
    labels: ['self-hosted', 'TestRunner-ec2-ubuntu'],
    runnerName: 'TestRunner-ec2-ubuntu-111-1',
  };
  const runners = 'https://api.github.com/repos/my-org/my-repo/actions/runners';
  const jitStore = { put: jest.fn(async () => 'arn:jit-secret'), delete: jest.fn(async () => undefined), deleteAll: jest.fn(async () => 0) };
  const token = jest.fn(async () => 'token');
  const resetToken = jest.fn();
  const now = Date.UTC(2026, 9, 23, 0, 0, 0);
  const handler = createHandler({ targets: { scope: 'repository', owner: 'my-org', repos: ['my-repo'] }, token, resetToken, jitStore, now: () => now });
  const createJitConfig = { action: 'createJitConfig', request, connectTimeoutSeconds: 420 } as const;
  const jitRef = { runnerId: 7, secretId: 'arn:jit-secret', deadline: '2026-10-23T00:07:00.000Z' };
  const fetchMock = jest.fn<Promise<Response>, Parameters<typeof fetch>>();
  const originalFetch = global.fetch;
  const calls = () => fetchMock.mock.calls.map(([url, init]) => `${init?.method} ${url}`);

  beforeEach(() => {
    fetchMock.mockReset();
    for (const mock of [jitStore.put, jitStore.delete, jitStore.deleteAll, token, resetToken]) mock.mockClear();
    global.fetch = fetchMock as typeof fetch;
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  test('ジョブと同じラベルで JIT config を作り、JIT config は secret に置いて ID と接続の期限だけ返す', async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ id: 111, status: 'queued' }))
      .mockResolvedValueOnce(Response.json({ runner: { id: 7 }, encoded_jit_config: 'jit' }, { status: 201 }));

    await expect(handler(createJitConfig)).resolves.toEqual(jitRef);
    expect(jitStore.put).toHaveBeenCalledWith(request, 'jit');
    expect(calls()).toEqual([`GET https://api.github.com/repos/my-org/my-repo/actions/jobs/111`, `POST ${runners}/generate-jitconfig`]);
    expect(JSON.parse(fetchMock.mock.calls[1][1]?.body as string)).toEqual({
      name: 'TestRunner-ec2-ubuntu-111-1',
      runner_group_id: 1,
      labels: ['self-hosted', 'TestRunner-ec2-ubuntu'],
      work_folder: '_work',
    });
  });

  test('ジョブがどの runner にも取られないまま終わっていれば (キャンセル) runner を登録しない', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ id: 111, status: 'completed', runner_name: null }));
    await expect(handler(createJitConfig)).resolves.toEqual({ skipped: 'completed' });
    expect(calls()).toEqual([`GET https://api.github.com/repos/my-org/my-repo/actions/jobs/111`]);
    expect(jitStore.put).not.toHaveBeenCalled();
  });

  test.each([
    ['in_progress', 'TestRunner-ec2-ubuntu-999-1'],
    ['completed', 'TestRunner-ec2-ubuntu-999-1'],
  ])('ジョブが別の runner に取られていても (%s)、その runner の分の待ちジョブのために起動する', async (status, runner_name) => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ id: 111, status, runner_name }))
      .mockResolvedValueOnce(Response.json({ runner: { id: 7 }, encoded_jit_config: 'jit' }, { status: 201 }));
    await expect(handler(createJitConfig)).resolves.toEqual(jitRef);
  });

  test('前回の登録が残っていて 409 になったら、登録と前回の secret を消してから作り直す', async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ id: 111, status: 'queued' }))
      .mockResolvedValueOnce(new Response('Already exists', { status: 409 }))
      .mockResolvedValueOnce(Response.json({ runners: [{ id: 6, name: 'TestRunner-ec2-ubuntu-111-1' }] }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ runner: { id: 7 }, encoded_jit_config: 'jit' }, { status: 201 }));

    await expect(handler(createJitConfig)).resolves.toEqual(jitRef);
    expect(calls()).toEqual([
      `GET https://api.github.com/repos/my-org/my-repo/actions/jobs/111`,
      `POST ${runners}/generate-jitconfig`,
      `GET ${runners}?name=TestRunner-ec2-ubuntu-111-1`,
      `DELETE ${runners}/6`,
      `POST ${runners}/generate-jitconfig`,
    ]);
    expect(jitStore.deleteAll).toHaveBeenCalledWith('TestRunner-ec2-ubuntu-111-1');
  });

  test('409 以外のエラーは失敗させて Step Functions に再試行させる', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ id: 111, status: 'queued' })).mockResolvedValue(new Response('boom', { status: 502 }));
    await expect(handler(createJitConfig)).rejects.toThrow('502');
    expect(resetToken).not.toHaveBeenCalled();
  });

  test('token が拒否されたら (401) キャッシュを捨てて、再試行で取り直させる', async () => {
    fetchMock.mockResolvedValue(new Response('Bad credentials', { status: 401 }));
    await expect(handler(createJitConfig)).rejects.toThrow('401');
    expect(resetToken).toHaveBeenCalled();
  });

  test('後片付けは ID の分かっている secret、名前で探した secret、runner の登録の順に消す', async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ runners: [{ id: 7, name: 'TestRunner-ec2-ubuntu-111-1', status: 'offline', busy: false }] }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    await expect(handler({ action: 'deleteRunner', request: { ...request, jit: jitRef } })).resolves.toEqual({ status: 'deleted', deletedSecrets: 0 });
    expect(jitStore.delete).toHaveBeenCalledWith('arn:jit-secret');
    expect(jitStore.deleteAll).toHaveBeenCalledWith('TestRunner-ec2-ubuntu-111-1');
    expect(calls()).toEqual([`GET ${runners}?name=TestRunner-ec2-ubuntu-111-1`, `DELETE ${runners}/7`]);
  });

  test.each([
    ['online', false],
    ['offline', true],
  ])('片付けの直前に runner が接続していれば (status=%s, busy=%s) 消さずに connected を返す', async (status, busy) => {
    fetchMock.mockResolvedValueOnce(Response.json({ runners: [{ id: 7, name: 'TestRunner-ec2-ubuntu-111-1', status, busy }] }));
    await expect(handler({ action: 'deleteRunner', request: { ...request, jit: jitRef } })).resolves.toEqual({ status: 'connected', deletedSecrets: 0 });
    expect(calls()).toEqual([`GET ${runners}?name=TestRunner-ec2-ubuntu-111-1`]);
  });

  test('GitHub の token を取れなくても、secret は先に消しておく', async () => {
    token.mockRejectedValueOnce(new Error('appId が入っていません'));
    await expect(handler({ action: 'deleteRunner', request: { ...request, jit: jitRef } })).rejects.toThrow('appId');
    expect(jitStore.delete).toHaveBeenCalledWith('arn:jit-secret');
    expect(jitStore.deleteAll).toHaveBeenCalled();
  });

  test('ジョブがまだ実行中で消せなければ (422)、接続済みとみなす', async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ runners: [{ id: 7, name: 'TestRunner-ec2-ubuntu-111-1', status: 'offline', busy: false }] }))
      .mockResolvedValueOnce(new Response('Runner is still running a job', { status: 422 }));
    await expect(handler({ action: 'deleteRunner', request: { ...request, jit: jitRef } })).resolves.toMatchObject({ status: 'connected' });
  });

  test('接続を待ち切ったのに登録が消えていれば (待つ間にジョブを終えた)、起動し直さないよう gone を返す', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ runners: [] }));
    const timedOut = { ...request, jit: jitRef, error: { Error: 'RunnerNotConnected' } };
    await expect(handler({ action: 'deleteRunner', request: timedOut })).resolves.toEqual({ status: 'gone', deletedSecrets: 0 });
  });

  test('起動そのものに失敗したなら、登録が見つからなくても起動し直す (deleted)', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ runners: [] }));
    const launchFailed = { ...request, jit: jitRef, error: { Error: 'States.TaskFailed' } };
    await expect(handler({ action: 'deleteRunner', request: launchFailed })).resolves.toEqual({ status: 'deleted', deletedSecrets: 0 });
  });

  test('未知の操作は失敗させる', async () => {
    await expect(handler({ action: 'deleteIdle' } as unknown as Parameters<typeof handler>[0])).rejects.toThrow('Unknown action');
  });

  test('JIT config の取得中に失敗した (jit が無い) ときは名前で探して消す', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ runners: [{ id: 8, name: 'TestRunner-ec2-ubuntu-111-10', status: 'offline', busy: false }] }));
    await expect(handler({ action: 'deleteRunner', request })).resolves.toEqual({ status: 'deleted', deletedSecrets: 0 });
    expect(jitStore.delete).not.toHaveBeenCalled();
    expect(jitStore.deleteAll).toHaveBeenCalledWith('TestRunner-ec2-ubuntu-111-1');
    expect(calls()).toHaveLength(1);
  });

  test('削除の直前に消えていれば (404) 成功扱い', async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ runners: [{ id: 7, name: 'TestRunner-ec2-ubuntu-111-1', status: 'offline', busy: false }] }))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }));
    await expect(handler({ action: 'deleteRunner', request })).resolves.toMatchObject({ status: 'deleted' });
  });

  test('接続した runner の JIT config の secret を消す', async () => {
    await expect(handler({ action: 'deleteJitSecret', secretId: 'arn:jit-secret' })).resolves.toEqual({});
    expect(jitStore.delete).toHaveBeenCalledWith('arn:jit-secret');
  });

  test.each([
    [{ status: 'online', busy: false }, 'online'],
    [{ status: 'offline', busy: false }, 'offline'],
    [{ status: 'online', busy: true }, 'busy'],
  ])('runner の状態を返す: %j', async (runner, status) => {
    fetchMock.mockResolvedValueOnce(Response.json({ id: 7, ...runner }));
    await expect(handler({ action: 'runnerStatus', runnerId: 7 })).resolves.toEqual({ status });
    expect(calls()).toEqual([`GET ${runners}/7`]);
  });

  test('登録が消えていれば (ジョブを終えた ephemeral runner) gone', async () => {
    fetchMock.mockResolvedValueOnce(new Response('Not Found', { status: 404 }));
    await expect(handler({ action: 'runnerStatus', runnerId: 7 })).resolves.toEqual({ status: 'gone' });
  });

  describe('複数の repository (github.repos)', () => {
    const multi = createHandler({
      targets: { scope: 'repository', owner: 'my-user', repos: ['repo-a', 'Repo-B'] },
      token,
      resetToken,
      jitStore,
      now: () => now,
    });
    const repoB = 'https://api.github.com/repos/my-user/Repo-B/actions';

    test('JIT config はジョブの repository に、その repository に絞った token で作る', async () => {
      fetchMock
        .mockResolvedValueOnce(Response.json({ id: 111, status: 'queued' }))
        .mockResolvedValueOnce(Response.json({ runner: { id: 7 }, encoded_jit_config: 'jit' }, { status: 201 }));
      await expect(multi({ ...createJitConfig, request: { ...request, repo: 'repo-b' } })).resolves.toEqual(jitRef);
      expect(token).toHaveBeenCalledWith({ scope: 'repository', owner: 'my-user', repo: 'Repo-B' });
      expect(calls()).toEqual([`GET ${repoB}/jobs/111`, `POST ${repoB}/runners/generate-jitconfig`]);
    });

    test('repository の無い実行 (前の版の webhook が始めたもの) は 1 つ目の repository に向ける', async () => {
      fetchMock.mockResolvedValueOnce(Response.json({ id: 111, status: 'completed', runner_name: null }));
      await expect(multi(createJitConfig)).resolves.toEqual({ skipped: 'completed' });
      expect(calls()).toEqual(['GET https://api.github.com/repos/my-user/repo-a/actions/jobs/111']);
    });

    test('一覧から外した repository の起動 (deploy の前に始まったもの) は、GitHub を呼ばずに終える', async () => {
      const removed = { ...request, repo: 'repo-c' };
      // runner を登録せずに終える (JobStillQueued が skipped を見て成功で終わる)
      await expect(multi({ ...createJitConfig, request: removed })).resolves.toEqual({ skipped: 'RepositoryNotRegistered' });
      // 起動し直さない。JIT config の secret は残し、遅れて起動した runner がジョブを取れるようにする (reaper が 60 分で消す)
      await expect(multi({ action: 'deleteRunner', request: { ...removed, jit: jitRef } })).resolves.toEqual({ status: 'gone', deletedSecrets: 0 });
      expect(jitStore.delete).not.toHaveBeenCalled();
      expect(jitStore.deleteAll).not.toHaveBeenCalled();
      // 状態は読まずに、接続していないことにして期限まで待つ (gone にすると JIT config の secret を消し、起動中の runner を止めてしまう)
      await expect(multi({ action: 'runnerStatus', runnerId: 7, request: { repo: 'repo-c' } })).resolves.toEqual({ status: 'offline' });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(token).not.toHaveBeenCalled();
    });

    test('runner の状態と後片付けも、ジョブの repository の runner ID と名前で見る', async () => {
      fetchMock.mockResolvedValueOnce(Response.json({ id: 7, name: 'x', status: 'online', busy: true }));
      await expect(multi({ action: 'runnerStatus', runnerId: 7, request: { repo: 'Repo-B' } })).resolves.toEqual({ status: 'busy' });
      fetchMock.mockResolvedValueOnce(Response.json({ runners: [] }));
      await expect(multi({ action: 'deleteRunner', request: { ...request, repo: 'Repo-B' } })).resolves.toEqual({ status: 'deleted', deletedSecrets: 0 });
      expect(calls()).toEqual([`GET ${repoB}/runners/7`, `GET ${repoB}/runners?name=TestRunner-ec2-ubuntu-111-1`]);
    });
  });
});

describe('secretsManagerJitStore', () => {
  const request: RunnerRequest = {
    provider: 'ec2',
    os: 'ubuntu',
    jobId: 1,
    runId: 2,
    runAttempt: 1,
    labels: ['self-hosted', 'TestRunner-ec2-ubuntu'],
    runnerName: 'TestRunner-ec2-ubuntu-1-1',
  };

  /** responses は command の名前ごとの応答。配列なら呼ばれるたびに順に返す */
  function setup(responses: Record<string, unknown> = {}) {
    const send = jest.fn(async (command: { constructor: { name: string } }) => {
      const value = responses[command.constructor.name];
      const response = Array.isArray(value) ? value.shift() : value;
      if (response instanceof Error) throw response;
      return response ?? {};
    });
    const store = secretsManagerJitStore({ send } as unknown as SecretsManagerClient, {
      prefix: 'TestRunner/jit/',
      tags: { Project: 'TestRunner' },
      providerTagKey: 'TestRunner-RunnerProvider',
    });
    const inputs = (name: string) => send.mock.calls.map(([c]) => c as unknown as { constructor: { name: string }; input: unknown }).filter((c) => c.constructor.name === name).map((c) => c.input);
    return { store, inputs };
  }

  test('runner 名に乱数を付けた名前で、コスト配分タグ付きの secret を作り、ARN を返す', async () => {
    const { store, inputs } = setup({ CreateSecretCommand: { ARN: 'arn:secret' } });
    await expect(store.put(request, 'jit')).resolves.toBe('arn:secret');
    const [input] = inputs('CreateSecretCommand') as CreateSecretCommand['input'][];
    expect(input.Name).toMatch(/^TestRunner\/jit\/TestRunner-ec2-ubuntu-1-1-[0-9a-f]{32}$/);
    expect(input.SecretString).toBe('jit');
    expect(input.Tags).toEqual([
      { Key: 'Project', Value: 'TestRunner' },
      { Key: 'TestRunner-RunnerProvider', Value: 'ec2' },
    ]);
  });

  test('ARN が返らなければ失敗させる', async () => {
    const { store } = setup({ CreateSecretCommand: {} });
    await expect(store.put(request, 'jit')).rejects.toThrow('ARN');
  });

  test('runner 名で始まる secret を全ページから探し、復旧期間なしで消す', async () => {
    const { store, inputs } = setup({
      ListSecretsCommand: [
        // 絞り込んでも、空のページに NextToken だけ付いて返ることがある
        { SecretList: [], NextToken: 'next' },
        {
          SecretList: [
            { Name: 'TestRunner/jit/TestRunner-ec2-ubuntu-1-1-aaaa', ARN: 'arn:a' },
            { Name: 'TestRunner/jit/TestRunner-ec2-ubuntu-1-10-bbbb', ARN: 'arn:b' },
          ],
        },
      ],
    });
    await expect(store.deleteAll('TestRunner-ec2-ubuntu-1-1')).resolves.toBe(1);
    expect(inputs('ListSecretsCommand')).toEqual([
      { Filters: [{ Key: 'name', Values: ['TestRunner/jit/TestRunner-ec2-ubuntu-1-1-'] }], NextToken: undefined },
      { Filters: [{ Key: 'name', Values: ['TestRunner/jit/TestRunner-ec2-ubuntu-1-1-'] }], NextToken: 'next' },
    ]);
    expect(inputs('DeleteSecretCommand')).toEqual([{ SecretId: 'arn:a', ForceDeleteWithoutRecovery: true }]);
  });

  test.each([
    ['無い (ResourceNotFound)', new ResourceNotFoundException({ message: 'gone', $metadata: {} })],
    ['削除待ち', new InvalidRequestException({ message: 'You tried to perform the operation on a secret that is currently marked deleted.', $metadata: {} })],
  ])('runner が先に消していれば (%s) 成功扱い', async (_, error) => {
    const { store } = setup({ DeleteSecretCommand: error });
    await expect(store.delete('arn:a')).resolves.toBeUndefined();
  });

  test('それ以外の削除の失敗は再試行させる', async () => {
    const { store } = setup({ DeleteSecretCommand: new InvalidRequestException({ message: 'replication in progress', $metadata: {} }) });
    await expect(store.delete('arn:a')).rejects.toThrow('replication');
  });
});
