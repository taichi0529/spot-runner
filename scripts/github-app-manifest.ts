import { parseGitHubAppSecret, type GitHubAppSecret } from '../lambda/github-app';

/** GitHub App の名前の上限 */
const APP_NAME_MAX_LENGTH = 34;

export interface ManifestOptions {
  readonly owner: string;
  readonly repo: string;
  readonly projectName: string;
  readonly webhookUrl: string;
  readonly redirectUrl: string;
}

/**
 * App Manifest で作る GitHub App の設定。権限は runner の登録・削除 (Administration) と
 * workflow_job イベントの受信・Spot の中断で失敗したジョブの再実行 (Actions) だけにする
 * https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest
 */
export function buildManifest(options: ManifestOptions) {
  return {
    // App の名前は GitHub 全体で一意。作成画面で変えられる
    name: `${options.projectName}-${options.repo}`.slice(0, APP_NAME_MAX_LENGTH).replace(/-+$/, ''),
    url: `https://github.com/${options.owner}/${options.repo}`,
    hook_attributes: { url: options.webhookUrl, active: true },
    redirect_url: options.redirectUrl,
    public: false,
    // Actions は Spot の中断で失敗したジョブを再実行するのに書き込みが要る。
    // organization の runner に対応するときは、administration (repository の runner の登録) の代わりに
    // organization_self_hosted_runners: 'write' が要る。name と url も repository を前提にしているので見直す
    default_permissions: { administration: 'write', actions: 'write', metadata: 'read' },
    default_events: ['workflow_job'],
  };
}

/** manifest を送る先。organization と個人アカウントで URL が違う */
export function newAppUrl(owner: string, ownerType: string, state: string): string {
  const base =
    ownerType === 'Organization'
      ? `https://github.com/organizations/${encodeURIComponent(owner)}/settings/apps/new`
      : 'https://github.com/settings/apps/new';
  return `${base}?state=${encodeURIComponent(state)}`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** 開くとすぐ GitHub に manifest を POST するページ */
export function manifestFormHtml(action: string, manifest: unknown): string {
  return `<!doctype html>
<meta charset="utf-8">
<title>Create a GitHub App</title>
<form id="f" method="post" action="${escapeHtml(action)}">
  <input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">
  <button>Create the App on GitHub</button>
</form>
<script>document.getElementById('f').submit()</script>`;
}

/**
 * secret に入っている App を読む。CDK が作った空の値 (appId / privateKey とも空) のときだけ undefined を返す。
 * それ以外の読めない値で App を作り直すと、動いている App の鍵を上書きしかねないので止める
 */
export function storedApp(secretString: string): GitHubAppSecret | undefined {
  const value = JSON.parse(secretString) as Record<string, unknown> | null;
  if (value?.appId === '' && value.privateKey === '') {
    return undefined;
  }
  return parseGitHubAppSecret(secretString);
}
