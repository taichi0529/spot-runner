import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { applyVersions, fetchLatestVersions, latestAwsCliVersion, releaseNoteSha256, type Fetch, type Versions } from '../scripts/latest-versions';

const sha256 = (content: string) => createHash('sha256').update(content).digest('hex');
const SOURCE = readFileSync(path.join(__dirname, '..', 'lib', 'providers', 'runner-versions.ts'), 'utf8');

const PHP_BUILDER_COMMIT = 'c'.repeat(40);
/** どのファイルの SHA-256 とも合わない値 */
const WRONG_SHA256 = '0'.repeat(64);

const RUNNER_RELEASE_URL = 'https://api.github.com/repos/actions/runner/releases/latest';
const RUNNER_ARM64_URL = 'https://github.com/actions/runner/releases/download/v9.1.0/actions-runner-linux-arm64-9.1.0.tar.gz';
const COMPOSER_URL = 'https://getcomposer.org/download/9.3.0/composer.phar';
const PHP_BUILDER_COMMITS_URL = 'https://api.github.com/repos/shivammathur/php-builder/commits?path=scripts/install.sh&sha=main&per_page=1';

/** runner のリリースノートに載る SHA-256 の書き方 */
const shaNote = (platform: string, hash: string) => `<!-- BEGIN SHA ${platform} -->${hash}<!-- END SHA ${platform} -->`;

/** 取得先ごとの中身。テストごとに一部を差し替える */
function upstream(overrides: Record<string, string | Response> = {}) {
  const files: Record<string, string> = {
    'https://github.com/actions/runner/releases/download/v9.1.0/actions-runner-linux-x64-9.1.0.tar.gz': 'runner-x64',
    [RUNNER_ARM64_URL]: 'runner-arm64',
    'https://awscli.amazonaws.com/awscli-exe-linux-x86_64-9.2.0.zip': 'awscli-x86_64',
    'https://awscli.amazonaws.com/awscli-exe-linux-aarch64-9.2.0.zip': 'awscli-aarch64',
    [COMPOSER_URL]: 'composer',
    [`https://raw.githubusercontent.com/shivammathur/php-builder/${PHP_BUILDER_COMMIT}/scripts/install.sh`]: 'install.sh',
  };
  const responses: Record<string, string | Response> = {
    ...files,
    [RUNNER_RELEASE_URL]: JSON.stringify({
      tag_name: 'v9.1.0',
      body: [
        `- actions-runner-linux-x64-9.1.0.tar.gz ${shaNote('linux-x64', sha256('runner-x64'))}`,
        `- actions-runner-linux-arm64-9.1.0.tar.gz ${shaNote('linux-arm64', sha256('runner-arm64'))}`,
      ].join('\n'),
      assets: [{ name: 'actions-runner-linux-x64-9.1.0.tar.gz', digest: `sha256:${sha256('runner-x64')}` }],
    }),
    'https://raw.githubusercontent.com/aws/aws-cli/v2/CHANGELOG.rst': '=========\nCHANGELOG\n=========\n\n9.2.0\n=====\n\n* change\n\n9.1.9\n=====\n',
    'https://getcomposer.org/versions': JSON.stringify({ stable: [{ version: '9.3.0' }, { version: '2.2.99' }] }),
    [`${COMPOSER_URL}.sha256sum`]: `${sha256('composer')}  composer.phar\n`,
    [PHP_BUILDER_COMMITS_URL]: JSON.stringify([{ sha: PHP_BUILDER_COMMIT }]),
    ...overrides,
  };
  const requests: { url: string; headers?: Record<string, string> }[] = [];
  const fetchFn: Fetch = async (url, init) => {
    requests.push({ url, headers: init?.headers });
    const response = responses[url];
    if (response === undefined) {
      return new Response('not found', { status: 404 });
    }
    return typeof response === 'string' ? new Response(response) : response;
  };
  return { fetchFn, requests };
}

const latest: Versions = {
  runnerVersion: '9.1.0',
  runnerTarballSha256: { x64: sha256('runner-x64'), arm64: sha256('runner-arm64') },
  awsCliVersion: '9.2.0',
  awsCliSha256: { x86_64: sha256('awscli-x86_64'), aarch64: sha256('awscli-aarch64') },
  composerVersion: '9.3.0',
  composerSha256: sha256('composer'),
  phpBuilderCommit: PHP_BUILDER_COMMIT,
  phpBuilderSha256: sha256('install.sh'),
};

describe('fetchLatestVersions', () => {
  test('各取得先の最新の版と、落としたファイルから計算したハッシュを集める', async () => {
    const { fetchFn } = upstream();
    await expect(fetchLatestVersions(fetchFn)).resolves.toEqual(latest);
  });

  test('token は api.github.com にだけ渡す', async () => {
    const { fetchFn, requests } = upstream();
    await fetchLatestVersions(fetchFn, { githubToken: 'secret-token' });
    for (const request of requests) {
      const sent = request.headers?.Authorization === 'Bearer secret-token';
      expect([request.url, sent]).toEqual([request.url, request.url.startsWith('https://api.github.com/')]);
    }
  });

  test.each([
    ['runner のリリースノート', { [RUNNER_ARM64_URL]: 'tampered' }],
    ['runner の asset の digest', {
      [RUNNER_RELEASE_URL]: JSON.stringify({
        tag_name: 'v9.1.0',
        body: `${shaNote('linux-x64', sha256('runner-x64'))}${shaNote('linux-arm64', sha256('runner-arm64'))}`,
        assets: [{ name: 'actions-runner-linux-x64-9.1.0.tar.gz', digest: `sha256:${WRONG_SHA256}` }],
      }),
    }],
    ['composer', { [COMPOSER_URL]: 'tampered' }],
  ])('落としたファイルのハッシュが公開の値 (%s) と違えば失敗する', async (_, overrides) => {
    const { fetchFn } = upstream(overrides);
    await expect(fetchLatestVersions(fetchFn)).rejects.toThrow(/mismatch/);
  });

  test('リリースノートに SHA-256 が無ければ失敗する', async () => {
    const { fetchFn } = upstream({
      [RUNNER_RELEASE_URL]: JSON.stringify({ tag_name: 'v9.1.0', body: '' }),
    });
    await expect(fetchLatestVersions(fetchFn)).rejects.toThrow('The runner v9.1.0 release notes have no SHA-256 for actions-runner-linux-x64-9.1.0.tar.gz');
  });

  test('取得に失敗したら失敗する', async () => {
    const { fetchFn } = upstream({ 'https://awscli.amazonaws.com/awscli-exe-linux-aarch64-9.2.0.zip': new Response('', { status: 404, statusText: 'Not Found' }) });
    await expect(fetchLatestVersions(fetchFn)).rejects.toThrow('GET https://awscli.amazonaws.com/awscli-exe-linux-aarch64-9.2.0.zip failed: 404 Not Found');
  });

  test('ネットワークの失敗には URL と原因を付ける', async () => {
    const { fetchFn } = upstream();
    const failing: Fetch = async (url, init) => {
      if (url === 'https://getcomposer.org/versions') {
        throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND getcomposer.org') });
      }
      return fetchFn(url, init);
    };
    await expect(fetchLatestVersions(failing)).rejects.toThrow('GET https://getcomposer.org/versions failed: fetch failed (getaddrinfo ENOTFOUND getcomposer.org)');
  });

  test('複数のアドレスに試した接続の失敗 (message が空の AggregateError) は中の失敗をつなげる', async () => {
    const { fetchFn } = upstream();
    const failing: Fetch = async (url, init) => {
      if (url === 'https://getcomposer.org/versions') {
        throw new TypeError('fetch failed', { cause: new AggregateError([new Error('connect ECONNREFUSED ::1:443'), new Error('connect ECONNREFUSED 127.0.0.1:443')], '') });
      }
      return fetchFn(url, init);
    };
    await expect(fetchLatestVersions(failing)).rejects.toThrow(
      'GET https://getcomposer.org/versions failed: fetch failed (connect ECONNREFUSED ::1:443; connect ECONNREFUSED 127.0.0.1:443)',
    );
  });

  test.each([
    ['テキストの本文', 'https://raw.githubusercontent.com/aws/aws-cli/v2/CHANGELOG.rst'],
    ['落とすファイル', 'https://getcomposer.org/download/9.3.0/composer.phar'],
  ])('%sを読む途中で切れたら URL を付けて失敗する', async (_, cutUrl) => {
    const cut = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('partial'));
            controller.error(new TypeError('terminated'));
          },
        }),
      );
    const { fetchFn } = upstream({ [cutUrl]: cut() });
    await expect(fetchLatestVersions(fetchFn)).rejects.toThrow(`GET ${cutUrl} failed: terminated`);
  });

  test('ソースに書く値の形が想定と違えば失敗する', async () => {
    const { fetchFn } = upstream({
      [PHP_BUILDER_COMMITS_URL]: JSON.stringify([{ sha: "'; process.exit(1); '" }]),
    });
    await expect(fetchLatestVersions(fetchFn)).rejects.toThrow('Unexpected php-builder commit');
  });
});

describe('applyVersions', () => {
  test('古い版を書いたファイルの版とハッシュを最新にし、コメントはそのまま残す', () => {
    const { source, changes } = applyVersions(SOURCE, latest);
    expect(changes.map((change) => change.name)).toEqual([
      'RUNNER_VERSION',
      'RUNNER_TARBALL_SHA256.x64',
      'RUNNER_TARBALL_SHA256.arm64',
      'AWS_CLI_VERSION',
      'AWS_CLI_SHA256.x86_64',
      'AWS_CLI_SHA256.aarch64',
      'COMPOSER_VERSION',
      'COMPOSER_SHA256',
      'PHP_BUILDER_COMMIT',
      'PHP_BUILDER_SHA256',
    ]);
    expect(source).toContain("export const RUNNER_VERSION = '9.1.0';");
    expect(source).toContain(`  arm64: '${latest.runnerTarballSha256.arm64}',`);
    expect(source).toContain(`  aarch64: '${latest.awsCliSha256.aarch64}',`);
    expect(source).toContain(`export const PHP_BUILDER_COMMIT = '${PHP_BUILDER_COMMIT}';`);
    // 値の行以外は変わらない
    const otherLines = (text: string) => text.split('\n').filter((line) => !/'[0-9a-f.]+'[,;]$/.test(line));
    expect(otherLines(source)).toEqual(otherLines(SOURCE));
  });

  test('すでに最新なら差が出ない', () => {
    const once = applyVersions(SOURCE, latest).source;
    expect(applyVersions(once, latest)).toEqual({ source: once, changes: [] });
  });

  test('書き換える箇所が見つからなければ失敗する', () => {
    expect(() => applyVersions(SOURCE.replace('export const COMPOSER_VERSION', 'export const COMPOSER_RELEASE'), latest)).toThrow(
      'Expected exactly one COMPOSER_VERSION in runner-versions.ts, found 0',
    );
  });
});

describe('latestAwsCliVersion / releaseNoteSha256', () => {
  test('CHANGELOG.rst の先頭の版を読む', () => {
    expect(latestAwsCliVersion('=========\nCHANGELOG\n=========\n\n2.40.1\n======\n\n* x\n\n2.40.0\n======\n')).toBe('2.40.1');
    expect(() => latestAwsCliVersion('CHANGELOG\n')).toThrow('Unexpected AWS CLI version in CHANGELOG.rst');
  });

  test('リリースノートからプラットフォームの SHA-256 を読む', () => {
    const body = `${shaNote('linux-x64', 'a'.repeat(64))}\n${shaNote('linux-arm64', 'b'.repeat(64))}`;
    expect(releaseNoteSha256(body, 'linux-arm64')).toBe('b'.repeat(64));
    expect(releaseNoteSha256(body, 'osx-x64')).toBeUndefined();
  });
});
