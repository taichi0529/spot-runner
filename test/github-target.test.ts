import { generateKeyPairSync } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { installationToken } from '../lambda/github-app';
import {
  actionsPath,
  githubTargetEnvironment,
  githubTargetsFromEnvironment,
  hasRepo,
  installationPath,
  repoOfTag,
  runnersPath,
  targetForRepo,
  targetForRepository,
  type GitHubTarget,
  type GitHubTargets,
} from '../lambda/github-target';
import { resolveGitHubTargets } from '../lib/config';

const target: GitHubTarget = { scope: 'repository', owner: 'my-org', repo: 'my-repo' };
const single: GitHubTargets = { scope: 'repository', owner: 'my-org', repos: ['my-repo'] };
const multiple: GitHubTargets = { scope: 'repository', owner: 'my-user', repos: ['repo-a', 'Repo-B'] };

describe('GitHub の登録先', () => {
  test('config の github (owner / repo) は、repository が 1 つの登録先になる', () => {
    expect(resolveGitHubTargets({ owner: 'my-org', repo: 'my-repo' })).toEqual(single);
  });

  test('config の github (owner / repos) は、書いた順の repository の登録先になる', () => {
    expect(resolveGitHubTargets({ owner: 'my-user', repos: ['repo-a', 'Repo-B'] })).toEqual(multiple);
  });

  test('organization (repo も repos も無い github) は、validateConfig を通さずに渡しても登録先にしない', () => {
    expect(() => resolveGitHubTargets({ owner: 'my-org' })).toThrow(/organization runners, which are not supported yet/);
  });

  test('repository の API のパス', () => {
    expect(runnersPath(target)).toBe('/repos/my-org/my-repo/actions/runners');
    expect(actionsPath(target)).toBe('/repos/my-org/my-repo/actions');
    expect(installationPath(target)).toBe('/repos/my-org/my-repo/installation');
  });

  test('repository が 1 つなら、環境変数は今までと同じ GITHUB_OWNER / GITHUB_REPO だけで、読み戻すと同じ登録先になる', () => {
    const env = githubTargetEnvironment(single);
    expect(env).toEqual({ GITHUB_OWNER: 'my-org', GITHUB_REPO: 'my-repo' });
    expect(githubTargetsFromEnvironment(env)).toEqual(single);
  });

  test('repository が 2 つ以上なら、GITHUB_REPO は 1 つ目のまま、一覧を GITHUB_REPOS に足す', () => {
    const env = githubTargetEnvironment(multiple);
    expect(env).toEqual({ GITHUB_OWNER: 'my-user', GITHUB_REPO: 'repo-a', GITHUB_REPOS: '["repo-a","Repo-B"]' });
    expect(githubTargetsFromEnvironment(env)).toEqual(multiple);
  });

  test.each([
    [{ GITHUB_REPO: 'my-repo' }, 'GITHUB_OWNER'],
    [{ GITHUB_OWNER: 'my-org' }, 'GITHUB_REPO'],
    [{ GITHUB_OWNER: 'my-org', GITHUB_REPO: '' }, 'GITHUB_REPO'],
  ])('環境変数が足りなければエラー: %j', (env, name) => {
    expect(() => githubTargetsFromEnvironment(env)).toThrow(`Environment variable ${name} is not set`);
  });

  test.each(['[]', '"repo-a"', '["repo-a", 1]', '["repo-a", ""]', '["repo-b", "repo-a"]'])('GITHUB_REPOS が壊れていればエラー: %s', (repos) => {
    expect(() => githubTargetsFromEnvironment({ GITHUB_OWNER: 'my-user', GITHUB_REPO: 'repo-a', GITHUB_REPOS: repos })).toThrow(
      'Environment variable GITHUB_REPOS is invalid',
    );
  });

  test('webhook の repository は、大文字と小文字を区別せずに一覧と比べ、一覧の表記の登録先にする', () => {
    expect(targetForRepository(single, 'My-Org/My-Repo')).toEqual(target);
    expect(targetForRepository(multiple, 'MY-USER/repo-b')).toEqual({ scope: 'repository', owner: 'my-user', repo: 'Repo-B' });
    expect(targetForRepository(multiple, 'my-user/repo-a')).toEqual({ scope: 'repository', owner: 'my-user', repo: 'repo-a' });
  });

  test.each(['my-org/other', 'other-org/my-repo', 'my-org', 'my-org/my-repo/x', ''])('一覧に無い repository は登録先にしない: %j', (fullName) => {
    expect(targetForRepository(single, fullName)).toBeUndefined();
  });

  test('instance のタグ (<owner>/<repo>) の repository の名前。owner が違えばタグの値のまま (一覧のどれとも一致しない)', () => {
    expect(repoOfTag(multiple, 'my-user/Repo-B')).toBe('Repo-B');
    expect(repoOfTag(multiple, 'MY-USER/repo-a')).toBe('repo-a');
    expect(repoOfTag(multiple, 'other-user/repo-a')).toBe('other-user/repo-a');
    expect(hasRepo(multiple, repoOfTag(multiple, 'other-user/repo-a'))).toBe(false);
    expect(repoOfTag(multiple, undefined)).toBeUndefined();
  });

  test('ジョブの repository (名前) が一覧にあるか。無ければ 1 つ目なので true', () => {
    expect(hasRepo(multiple, 'REPO-A')).toBe(true);
    expect(hasRepo(multiple, undefined)).toBe(true);
    expect(hasRepo(multiple, 'repo-c')).toBe(false);
  });

  test('ジョブの repository (名前) の登録先。無ければ 1 つ目、一覧に無ければエラー', () => {
    expect(targetForRepo(multiple, 'repo-b')).toEqual({ scope: 'repository', owner: 'my-user', repo: 'Repo-B' });
    expect(targetForRepo(multiple, undefined)).toEqual({ scope: 'repository', owner: 'my-user', repo: 'repo-a' });
    expect(() => targetForRepo(multiple, 'repo-c')).toThrow('Repository "repo-c" is not one of the registered repositories');
  });

  test('lambda/ で /repos/ のパスを組み立てるのは github-target.ts の 1 か所だけ', () => {
    const dir = path.join(__dirname, '..', 'lambda');
    const places = readdirSync(dir)
      .filter((file) => file.endsWith('.ts'))
      .flatMap((file) => {
        // コメント (説明に API のパスを書いている) は数えない
        const source = readFileSync(path.join(dir, file), 'utf8')
          .split('\n')
          .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
          .join('\n');
        return [...source.matchAll(/[`'"]\/repos\//g)].map(() => file);
      });
    expect(places).toEqual(['github-target.ts']);
  });
});

describe('installationToken', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const secret = { appId: '1', privateKey: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString() };
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ id: 42 }))
      .mockResolvedValueOnce(Response.json({ token: 'installation-token' }, { status: 201 }));
  });

  afterEach(() => {
    fetchMock.mockRestore();
  });

  test('登録先の repository の installation を探し、token をその repository と使う権限だけに絞る', async () => {
    await expect(installationToken(secret, target, { actions: 'write' })).resolves.toBe('installation-token');
    const calls = fetchMock.mock.calls.map(([url, init]) => [`${(init as RequestInit).method} ${url}`, (init as RequestInit).body]);
    expect(calls).toEqual([
      ['GET https://api.github.com/repos/my-org/my-repo/installation', undefined],
      ['POST https://api.github.com/app/installations/42/access_tokens', JSON.stringify({ repositories: ['my-repo'], permissions: { actions: 'write' } })],
    ]);
  });
});
