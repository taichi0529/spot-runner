import { createHash } from 'node:crypto';

/**
 * lib/providers/runner-versions.ts に固定している版とハッシュを、公開されている取得先から集める。
 * 落としたファイルの SHA-256 は自分で計算し、公開されているハッシュがあれば照らし合わせる (違えば失敗する)
 */
export interface Versions {
  readonly runnerVersion: string;
  readonly runnerTarballSha256: { readonly x64: string; readonly arm64: string };
  readonly awsCliVersion: string;
  readonly awsCliSha256: { readonly x86_64: string; readonly aarch64: string };
  readonly composerVersion: string;
  readonly composerSha256: string;
  readonly phpBuilderCommit: string;
  readonly phpBuilderSha256: string;
}

export type Fetch = (url: string, init?: { headers?: Record<string, string> }) => Promise<Response>;

export interface FetchOptions {
  /** api.github.com に渡す token (無くても動くが、rate limit が 60 回 / 時になる)。ほかの取得先には渡さない */
  readonly githubToken?: string;
}

const VERSION = /^\d+\.\d+\.\d+$/;
const SHA256 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
/** GitHub の asset の digest (`sha256:<hex>`) の接頭辞 */
const DIGEST_PREFIX = 'sha256:';

const RUNNER_REPO = 'actions/runner';
const AWS_CLI_CHANGELOG = 'https://raw.githubusercontent.com/aws/aws-cli/v2/CHANGELOG.rst';
const PHP_BUILDER_REPO = 'shivammathur/php-builder';
const PHP_BUILDER_SCRIPT = 'scripts/install.sh';

/** 取得先の値を runner-versions.ts に書く前に形を確かめる (TypeScript のソースに入るので、想定外の文字を入れない) */
function expectMatch(value: unknown, pattern: RegExp, what: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new Error(`Unexpected ${what}: ${JSON.stringify(value)}`);
  }
  return value;
}

/** fetch の失敗 (`fetch failed` / `terminated`) に、どの URL で何が起きたかを付ける */
function networkError(url: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  const detail = error instanceof Error ? causeDetail(error.cause) : '';
  return new Error(`GET ${url} failed: ${message}${detail ? ` (${detail})` : ''}`, { cause: error });
}

/** 接続の失敗の原因。複数のアドレスに試した失敗 (AggregateError) は message が空なので、中の失敗をつなげる */
function causeDetail(cause: unknown): string {
  if (!(cause instanceof Error)) {
    return '';
  }
  if (cause.message) {
    return cause.message;
  }
  if (cause instanceof AggregateError && cause.errors.length > 0) {
    return cause.errors.map((error) => (error instanceof Error ? error.message : String(error))).join('; ');
  }
  const code = (cause as { code?: unknown }).code;
  return typeof code === 'string' ? code : '';
}

/** 本文を読む途中の切断にも URL を付ける */
async function readBody<T>(url: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw networkError(url, error);
  }
}

async function get(fetchFn: Fetch, url: string, headers?: Record<string, string>): Promise<Response> {
  const response = await fetchFn(url, { headers }).catch((error: unknown) => {
    throw networkError(url, error);
  });
  if (!response.ok) {
    throw new Error(`GET ${url} failed: ${response.status} ${response.statusText}`);
  }
  return response;
}

async function getJson(fetchFn: Fetch, url: string, headers?: Record<string, string>): Promise<unknown> {
  const response = await get(fetchFn, url, headers);
  const text = await readBody(url, () => response.text());
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`GET ${url} returned invalid JSON`);
  }
}

async function getText(fetchFn: Fetch, url: string): Promise<string> {
  const response = await get(fetchFn, url);
  return readBody(url, () => response.text());
}

async function githubApi(fetchFn: Fetch, path: string, options: FetchOptions): Promise<unknown> {
  const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  if (options.githubToken) {
    headers.Authorization = `Bearer ${options.githubToken}`;
  }
  return getJson(fetchFn, `https://api.github.com/${path}`, headers);
}

/** 大きいファイル (runner の tarball は 200 MB ほど) をメモリに溜めずに SHA-256 を計算する */
async function sha256Of(fetchFn: Fetch, url: string): Promise<string> {
  const response = await get(fetchFn, url);
  if (!response.body) {
    throw new Error(`GET ${url} returned no body`);
  }
  const body = response.body;
  const hash = createHash('sha256');
  await readBody(url, async () => {
    for await (const chunk of body) {
      hash.update(chunk);
    }
  });
  return hash.digest('hex');
}

/** 公開されているハッシュ (どれも小文字の hex) と計算した値を照らし合わせる。undefined (公開されていない) は飛ばす */
function verify(what: string, computed: string, published: readonly (string | undefined)[]): string {
  for (const value of published) {
    if (value !== undefined && value !== computed) {
      throw new Error(`SHA-256 mismatch for ${what}: published ${value}, downloaded file ${computed}`);
    }
  }
  return computed;
}

/** リリースノートの `<!-- BEGIN SHA linux-x64 -->...<!-- END SHA linux-x64 -->` */
export function releaseNoteSha256(body: string, platform: string): string | undefined {
  const match = body.match(new RegExp(`<!-- BEGIN SHA ${platform} -->\\s*([0-9a-f]{64})\\s*<!-- END SHA ${platform} -->`));
  return match?.[1];
}

interface Release {
  tag_name?: unknown;
  body?: unknown;
  assets?: { name?: unknown; digest?: unknown }[];
}

async function latestRunner(fetchFn: Fetch, options: FetchOptions) {
  const release = (await githubApi(fetchFn, `repos/${RUNNER_REPO}/releases/latest`, options)) as Release;
  const tag = expectMatch(release.tag_name, /^v\d+\.\d+\.\d+$/, 'runner release tag');
  const version = tag.slice(1);
  const body = typeof release.body === 'string' ? release.body : '';
  const sha256 = async (arch: 'x64' | 'arm64') => {
    const name = `actions-runner-linux-${arch}-${version}.tar.gz`;
    const noted = releaseNoteSha256(body, `linux-${arch}`);
    if (!noted) {
      throw new Error(`The runner ${tag} release notes have no SHA-256 for ${name}`);
    }
    // リリースの asset にも GitHub が計算した digest が付いている (付いていれば照らし合わせる)
    const digest = release.assets?.find((asset) => asset.name === name)?.digest;
    const assetSha256 = typeof digest === 'string' && digest.startsWith(DIGEST_PREFIX) ? digest.slice(DIGEST_PREFIX.length) : undefined;
    const computed = await sha256Of(fetchFn, `https://github.com/${RUNNER_REPO}/releases/download/${tag}/${name}`);
    return verify(name, computed, [noted, assetSha256]);
  };
  return { version, sha256: { x64: await sha256('x64'), arm64: await sha256('arm64') } };
}

/** CHANGELOG.rst の先頭の版の見出し (`2.37.11` の次の行が `======`) が最新の版 */
export function latestAwsCliVersion(changelog: string): string {
  const match = changelog.match(/^(\d+\.\d+\.\d+)\r?\n=+\r?$/m);
  return expectMatch(match?.[1], VERSION, 'AWS CLI version in CHANGELOG.rst');
}

async function latestAwsCli(fetchFn: Fetch) {
  const version = latestAwsCliVersion(await getText(fetchFn, AWS_CLI_CHANGELOG));
  // AWS CLI は SHA-256 を公開していない (PGP の署名だけ)。落としたファイルから計算した値を使う
  const sha256 = (arch: 'x86_64' | 'aarch64') => sha256Of(fetchFn, `https://awscli.amazonaws.com/awscli-exe-linux-${arch}-${version}.zip`);
  return { version, sha256: { x86_64: await sha256('x86_64'), aarch64: await sha256('aarch64') } };
}

async function latestComposer(fetchFn: Fetch) {
  // stable の先頭が最新 (2 つ目以降は LTS の系列)
  const versions = (await getJson(fetchFn, 'https://getcomposer.org/versions')) as { stable?: { version?: unknown }[] };
  const version = expectMatch(versions.stable?.[0]?.version, VERSION, 'composer version');
  const url = `https://getcomposer.org/download/${version}/composer.phar`;
  const published = expectMatch((await getText(fetchFn, `${url}.sha256sum`)).trim().split(/\s+/)[0], SHA256, 'composer SHA-256');
  return { version, sha256: verify(`composer ${version}`, await sha256Of(fetchFn, url), [published]) };
}

async function latestPhpBuilder(fetchFn: Fetch, options: FetchOptions) {
  const commits = (await githubApi(fetchFn, `repos/${PHP_BUILDER_REPO}/commits?path=${PHP_BUILDER_SCRIPT}&sha=main&per_page=1`, options)) as { sha?: unknown }[];
  const commit = expectMatch(commits[0]?.sha, COMMIT, 'php-builder commit');
  // install.sh のハッシュは公開されていない。落としたファイルから計算した値を使う
  const sha256 = await sha256Of(fetchFn, `https://raw.githubusercontent.com/${PHP_BUILDER_REPO}/${commit}/${PHP_BUILDER_SCRIPT}`);
  return { commit, sha256 };
}

/** すべての取得先から最新の版とハッシュを集める。どれか 1 つでも失敗したら全体が失敗する */
export async function fetchLatestVersions(fetchFn: Fetch, options: FetchOptions = {}): Promise<Versions> {
  const runner = await latestRunner(fetchFn, options);
  const awsCli = await latestAwsCli(fetchFn);
  const composer = await latestComposer(fetchFn);
  const phpBuilder = await latestPhpBuilder(fetchFn, options);
  return {
    runnerVersion: runner.version,
    runnerTarballSha256: runner.sha256,
    awsCliVersion: awsCli.version,
    awsCliSha256: awsCli.sha256,
    composerVersion: composer.version,
    composerSha256: composer.sha256,
    phpBuilderCommit: phpBuilder.commit,
    phpBuilderSha256: phpBuilder.sha256,
  };
}

export interface Change {
  readonly name: string;
  readonly from: string;
  readonly to: string;
}

/** `export const NAME = '...';` の値 (書き換える箇所の前・値・後ろを 3 つのグループで取る) */
const constant = (name: string) => new RegExp(`^(export const ${name} = ')([^']*)(';)$`, 'gm');
/** `export const OBJECT = { ... }` の中の `  KEY: '...',` の値 (ほかのオブジェクトの同じ名前の key には当てない) */
const member = (object: string, key: string) => new RegExp(`^(export const ${object} = \\{\\n(?:[^}\\n]*\\n)*?[ \\t]+${key}: ')([^']*)(',)$`, 'gm');

/**
 * runner-versions.ts の値だけを書き換える (コメントや並びはそのまま残す)。
 * 書き換える箇所がちょうど 1 つ見つからなければ、ファイルの形が変わったとみなして失敗する
 */
export function applyVersions(source: string, versions: Versions): { source: string; changes: Change[] } {
  const fields: [name: string, pattern: RegExp, value: string, valuePattern: RegExp][] = [
    ['RUNNER_VERSION', constant('RUNNER_VERSION'), versions.runnerVersion, VERSION],
    ['RUNNER_TARBALL_SHA256.x64', member('RUNNER_TARBALL_SHA256', 'x64'), versions.runnerTarballSha256.x64, SHA256],
    ['RUNNER_TARBALL_SHA256.arm64', member('RUNNER_TARBALL_SHA256', 'arm64'), versions.runnerTarballSha256.arm64, SHA256],
    ['AWS_CLI_VERSION', constant('AWS_CLI_VERSION'), versions.awsCliVersion, VERSION],
    ['AWS_CLI_SHA256.x86_64', member('AWS_CLI_SHA256', 'x86_64'), versions.awsCliSha256.x86_64, SHA256],
    ['AWS_CLI_SHA256.aarch64', member('AWS_CLI_SHA256', 'aarch64'), versions.awsCliSha256.aarch64, SHA256],
    ['COMPOSER_VERSION', constant('COMPOSER_VERSION'), versions.composerVersion, VERSION],
    ['COMPOSER_SHA256', constant('COMPOSER_SHA256'), versions.composerSha256, SHA256],
    ['PHP_BUILDER_COMMIT', constant('PHP_BUILDER_COMMIT'), versions.phpBuilderCommit, COMMIT],
    ['PHP_BUILDER_SHA256', constant('PHP_BUILDER_SHA256'), versions.phpBuilderSha256, SHA256],
  ];
  const changes: Change[] = [];
  let updated = source;
  for (const [name, pattern, value, valuePattern] of fields) {
    expectMatch(value, valuePattern, name);
    const matches = [...updated.matchAll(pattern)];
    if (matches.length !== 1) {
      throw new Error(`Expected exactly one ${name} in runner-versions.ts, found ${matches.length}`);
    }
    const from = matches[0][2];
    if (from !== value) {
      changes.push({ name, from, to: value });
      // 置き換え文字列の $ を特別扱いさせないよう関数で返す
      updated = updated.replace(pattern, (_, before: string, _old: string, after: string) => `${before}${value}${after}`);
    }
  }
  return { source: updated, changes };
}
