import { createSign } from 'node:crypto';
import { installationPath, tokenRepositories, type GitHubTarget } from './github-target';

/** Secrets Manager に入れる GitHub App の情報 (JSON) */
export interface GitHubAppSecret {
  readonly appId: string;
  readonly privateKey: string;
}

const API = 'https://api.github.com';

export class GitHubApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'GitHubApiError';
  }
}

/** secret の JSON を読み、appId と privateKey がそろっているか確かめる */
export function parseGitHubAppSecret(secretString: string): GitHubAppSecret {
  const value = JSON.parse(secretString) as Record<string, unknown> | null;
  const missing = (['appId', 'privateKey'] as const).filter((key) => typeof value?.[key] !== 'string' || value[key] === '');
  if (missing.length > 0) {
    throw new Error(`The GitHub App secret is missing ${missing.join(', ')}`);
  }
  return { appId: value?.appId as string, privateKey: value?.privateKey as string };
}

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

/** GitHub App として API を呼ぶための JWT (RS256)。時計のずれに備えて iat を 60 秒戻す */
export function createAppJwt(appId: string, privateKey: string, now = Date.now()): string {
  const iat = Math.floor(now / 1000) - 60;
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({ iat, exp: iat + 600, iss: appId }));
  const signature = createSign('RSA-SHA256').update(`${header}.${payload}`).sign(privateKey);
  return `${header}.${payload}.${base64url(signature)}`;
}

export async function githubRequest<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    // 応答が返らないまま Lambda のタイムアウトまで待たない (Step Functions に再試行させる)
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new GitHubApiError(response.status, `GitHub API ${method} ${path} returned ${response.status}: ${await response.text()}`);
  }
  // 再実行の API などは 201 で空の body を返すことがある
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/** runner の登録と削除、ジョブの状態の確認に要る権限 */
const RUNNER_PERMISSIONS = { administration: 'write', actions: 'read' } as const;

/**
 * 登録先にインストールされた GitHub App の installation token を取得する。
 * token の権限は使う分だけに絞る (App に付いている権限より狭くできる)
 */
export async function installationToken(
  secret: GitHubAppSecret,
  target: GitHubTarget,
  permissions: Readonly<Record<string, 'read' | 'write'>> = RUNNER_PERMISSIONS,
): Promise<string> {
  const jwt = createAppJwt(secret.appId, secret.privateKey);
  const installation = await githubRequest<{ id: number }>(jwt, 'GET', installationPath(target));
  const { token } = await githubRequest<{ token: string }>(jwt, 'POST', `/app/installations/${installation.id}/access_tokens`, {
    repositories: tokenRepositories(target),
    permissions,
  });
  return token;
}
