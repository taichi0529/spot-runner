/**
 * runner 用の GitHub App を App Manifest で作り、App ID と秘密鍵を secret に入れる。
 *
 *   npx spot-runner create-github-app --profile=<AWS profile> --stack=<スタックの名前> --region=<スタックの env.region>
 *
 * (repo の中では npm run create-github-app -- <同じオプション>。CLI の入口は scripts/cli.ts)
 *
 * 1. deploy 済みのスタックの出力から Webhook URL・secret 名・repository (owner / repo)・projectName を読む
 * 2. ブラウザで GitHub の作成画面を開く (Create を押すのは利用者)
 * 3. 戻ってきた code を App ID / 秘密鍵に交換して secret に入れる
 * 4. App の webhook secret を CDK が生成した値 (webhook 用の secret) にそろえ、content type を JSON にする
 * 5. ブラウザでインストール画面を開き、repository にインストールされるまで待つ
 *
 * secret に App ID と秘密鍵が入っていれば 2, 3 を飛ばすので、途中で止まっても同じコマンドでやり直せる
 */
import { GetSecretValueCommand, PutSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseArgs, promisify } from 'node:util';
import { createAppJwt, githubRequest, GitHubApiError, type GitHubAppSecret } from '../lambda/github-app';
import { installationPath, targetForRepo } from '../lambda/github-target';
import { isValidProjectName, resolveGitHubTargets, validateGitHubRepo } from '../lib/config';
import { buildManifest, manifestFormHtml, newAppUrl, storedApp } from './github-app-manifest';

const run = promisify(execFile);
const WAIT_MS = 10 * 60 * 1000;
// aws CLI の引数に渡すので、オプションと取り違えない形だけ受け付ける
const STACK_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9-]{0,127}$/;
const REGION_PATTERN = /^[a-z]{2,5}(-[a-z]+)+-\d{1,2}$/;

async function aws(profile: string, args: string[]): Promise<string> {
  const { stdout } = await run('aws', [...args, '--profile', profile]);
  return stdout.trim();
}

/**
 * aws CLI で解決した認証情報を SDK に渡す (CLI が対応する profile ならそのまま使える)。
 * ブラウザの操作を待つ間に切れないよう、SDK が期限を見て取り直す
 */
function secretsManager(profile: string, region: string): SecretsManagerClient {
  return new SecretsManagerClient({
    region,
    credentials: async () => {
      const exported = JSON.parse(await aws(profile, ['configure', 'export-credentials', '--format', 'process'])) as {
        AccessKeyId: string;
        SecretAccessKey: string;
        SessionToken?: string;
        Expiration?: string;
      };
      return {
        accessKeyId: exported.AccessKeyId,
        secretAccessKey: exported.SecretAccessKey,
        sessionToken: exported.SessionToken,
        expiration: exported.Expiration ? new Date(exported.Expiration) : undefined,
      };
    },
  });
}

interface StackOutputs {
  webhookUrl: string;
  secretName: string;
  webhookSecretName: string;
  projectName: string;
  /** repo は 1 つ目 (App の名前に使う)、repos は全部 */
  github: { owner: string; repo: string; repos: string[] };
}

async function stackOutputs(profile: string, region: string, stackName: string): Promise<StackOutputs> {
  const outputs = JSON.parse(
    await aws(profile, ['cloudformation', 'describe-stacks', '--region', region, '--stack-name', stackName, '--query', 'Stacks[0].Outputs', '--output', 'json']),
  ) as { OutputKey: string; OutputValue: string }[] | null;
  // オーケストレーターの出力のキーには CDK のハッシュが付くので前方一致で探す
  const find = (prefix: string) => outputs?.find((o) => o.OutputKey.startsWith(prefix))?.OutputValue;
  const webhookUrl = find('OrchestratorWebhookUrl');
  const secretName = find('OrchestratorSecretName');
  const webhookSecretName = find('OrchestratorWebhookSecretName');
  if (!webhookUrl || !secretName || !webhookSecretName) {
    throw new Error(`Stack ${stackName} has no orchestrator outputs. Deploy it first (check the stack name and the region)`);
  }
  // RunnerStack 直下の出力のキーは construct の id のまま
  const exact = (key: string) => outputs?.find((o) => o.OutputKey === key)?.OutputValue;
  const projectName = exact('ProjectName');
  const owner = exact('GitHubOwner');
  const repo = exact('GitHubRepo');
  if (!projectName || !owner || !repo) {
    throw new Error(`Stack ${stackName} has no ProjectName / GitHubOwner / GitHubRepo outputs. Deploy it again with this version`);
  }
  // GitHubRepos (カンマ区切り) は複数の repository に対応した版の出力。前の版のスタックには無く、repository は GitHubRepo の 1 つ
  const repos = exact('GitHubRepos')?.split(',') ?? [repo];
  // 出力は URL と GitHub API のパスに入るので、スタックを作ったときと同じ検証をしておく
  const errors = [...new Set([repo, ...repos].flatMap((r) => validateGitHubRepo({ owner, repo: r })))];
  if (repos[0] !== repo) {
    errors.push(`GitHubRepos does not start with GitHubRepo: ${JSON.stringify(repos)}`);
  }
  if (!isValidProjectName(projectName)) {
    errors.push(`projectName is invalid: ${JSON.stringify(projectName)}`);
  }
  if (errors.length > 0) {
    throw new Error(`Stack ${stackName} has invalid outputs:\n- ${errors.join('\n- ')}`);
  }
  return { webhookUrl, secretName, webhookSecretName, projectName, github: { owner, repo, repos } };
}

function openBrowser(url: string): void {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  execFile(command, [url], () => {
    // 開けなくても、表示した URL を手で開けばよい
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** localhost で manifest のフォームを出し、GitHub から戻ってきた code を受け取る */
async function receiveManifestCode(newAppAction: (redirectUrl: string) => { action: string; manifest: unknown }, state: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let redirectUrl = '';
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const send = (status: number, body: string, then?: () => void) => {
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' }).end(body, then);
      };
      if (url.pathname === '/') {
        const { action, manifest } = newAppAction(redirectUrl);
        send(200, manifestFormHtml(action, manifest));
      } else if (url.pathname === '/callback' && url.searchParams.get('state') === state && url.searchParams.get('code')) {
        const code = url.searchParams.get('code') as string;
        send(200, '<meta charset="utf-8"><p>Created the GitHub App. Continue in the terminal.</p>', () => finish(() => resolve(code)));
      } else {
        send(400, '<meta charset="utf-8"><p>Invalid request</p>');
      }
    });
    const timer = setTimeout(() => finish(() => reject(new Error('Timed out waiting for the GitHub App to be created (10 minutes)'))), WAIT_MS);
    const finish = (done: () => void) => {
      clearTimeout(timer);
      server.close();
      server.closeAllConnections();
      done();
    };
    // 外から届かないよう loopback だけで待つ
    server.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      redirectUrl = `${base}/callback`;
      console.log(`Opening the GitHub App creation page in your browser. If it does not open, open ${base}/`);
      console.log('Check the name and click "Create GitHub App"');
      openBrowser(`${base}/`);
    });
  });
}

interface CreatedApp {
  id: number;
  slug: string;
  pem: string;
  html_url: string;
  owner: { login: string };
}

/**
 * manifest の code を App の情報に交換する。認証は要らず、code は 1 時間・1 回だけ使える。
 * 秘密鍵を受け取れるのはこの 1 回だけなので、GitHub 側の一時的な失敗は待って繰り返す
 */
async function convertManifest(code: string): Promise<CreatedApp> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, {
      method: 'POST',
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    });
    if (response.ok) {
      const app = (await response.json()) as CreatedApp;
      if (!app.pem) {
        throw new Error(`The App was created, but its private key was not received. Delete ${app.html_url} and try again`);
      }
      return app;
    }
    if ((response.status === 429 || response.status >= 500) && attempt < 5) {
      await sleep(attempt * 5000);
      continue;
    }
    // body には code が含まれうるので出さない
    throw new Error(`Could not receive the App details (${response.status}). Delete the created App in the GitHub Developer settings and try again`);
  }
}

/** 作成した App で webhook を受けられるようにする。manifest では webhook secret と content type を決められない */
async function configureWebhook(jwt: string, webhookUrl: string, webhookSecret: string, appUrl: string): Promise<void> {
  try {
    // webhook Lambda は JSON の body だけ読むので content_type は json にする
    await githubRequest(jwt, 'PATCH', '/app/hook/config', { url: webhookUrl, content_type: 'json', secret: webhookSecret });
  } catch (error) {
    throw new Error(`Could not configure the App webhook. Run the same command again (${appUrl}): ${error}`);
  }
  const hook = await githubRequest<{ url?: string; content_type?: string }>(jwt, 'GET', '/app/hook/config');
  if (hook.url !== webhookUrl || hook.content_type !== 'json') {
    throw new Error(`The App webhook is not configured as expected (url=${hook.url}, content_type=${hook.content_type}). Run the same command again`);
  }
}

/**
 * 登録先の全部の repository に App がインストールされるまで待つ。
 * organization の runner に対応するときは、確かめる API が `/orgs/<org>/installation` になり、
 * 案内も「All repositories」か runner を使う repository を選ぶ形に変わる (登録先は organization 全体になる)
 */
async function waitForInstallation(jwt: () => string, owner: string, repos: readonly string[], installUrl: string): Promise<void> {
  const targets = resolveGitHubTargets({ owner, repos });
  /** まだ App が入っていない repository */
  const missing = async () => {
    const result: string[] = [];
    for (const repo of repos) {
      try {
        await githubRequest(jwt(), 'GET', installationPath(targetForRepo(targets, repo)));
      } catch (error) {
        if (!(error instanceof GitHubApiError && error.status === 404)) throw error;
        result.push(repo);
      }
    }
    return result;
  };
  let left = await missing();
  if (left.length === 0) return;

  // 一部の repository にだけ入っているときも、同じページから選び直せる (入っている App の設定のページに移る)
  console.log(`Opening the installation page. Choose "Only select repositories" and select ${repositoryNames(owner, repos)}: ${installUrl}`);
  openBrowser(installUrl);
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(5000);
    left = await missing();
    if (left.length === 0) return;
  }
  throw new Error(`Timed out waiting for the installation (10 minutes). Install the App on ${repositoryNames(owner, left)} from ${installUrl}`);
}

/** 案内に出す repository の一覧 (`owner/repo` のカンマ区切り) */
function repositoryNames(owner: string, repos: readonly string[]): string {
  return repos.map((r) => `${owner}/${r}`).join(', ');
}

const USAGE = `Usage: spot-runner create-github-app --profile=<AWS profile> --stack=<stack name> --region=<env.region of the stack>

Creates the GitHub App for a deployed RunnerStack from an App Manifest, stores its App ID and private key
in the stack's secret, sets the App webhook, and waits until the App is installed on the repositories.
Needs the AWS CLI (v2) and a browser. Run it again with the same options to resume after a failure.

Options:
  --profile  AWS CLI profile to use
  --stack    Name of the deployed stack
  --region   Region of the stack (its env.region)
  --help     Show this help`;

/** spot-runner create-github-app の本体。args は サブコマンドより後ろの引数 */
export async function createGitHubApp(args: string[]): Promise<void> {
  let profile: string | undefined;
  let stackName: string | undefined;
  let region: string | undefined;
  let help: boolean | undefined;
  try {
    ({ profile, stack: stackName, region, help } = parseArgs({
      args,
      options: { profile: { type: 'string' }, stack: { type: 'string' }, region: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    }).values);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : error}\n${USAGE}`);
  }
  if (help) {
    console.log(USAGE);
    return;
  }
  // リージョンは必ず指定させる。環境変数や profile のリージョンに頼ると、スタックの env.region と食い違ったときに
  // 別のリージョンの同じ名前のスタック (リージョンを移す前の古いスタックなど) の webhook と secret を書き換えてしまう
  if (!profile || profile.startsWith('-') || !stackName || !region) {
    throw new Error(USAGE);
  }
  if (!STACK_NAME_PATTERN.test(stackName)) {
    throw new Error(`Invalid stack name: ${JSON.stringify(stackName)}\n${USAGE}`);
  }
  if (!REGION_PATTERN.test(region)) {
    throw new Error(`Invalid region: ${JSON.stringify(region)} (e.g. us-west-2)`);
  }

  // リージョンを移すときに、古いリージョンのスタックへ webhook を付け替えないよう、使うリージョンを見せる
  console.log(`Using stack ${stackName} in ${region}`);
  const { webhookUrl, secretName, webhookSecretName, projectName, github } = await stackOutputs(profile, region, stackName);
  const client = secretsManager(profile, region);
  const readSecret = async (secretId: string) => (await client.send(new GetSecretValueCommand({ SecretId: secretId }))).SecretString ?? '';
  // App を作る前に、webhook secret を読めることを確かめておく
  const webhookSecret = await readSecret(webhookSecretName);
  if (!webhookSecret) {
    throw new Error(`${webhookSecretName} is empty. Check that it is the secret created by cdk deploy`);
  }
  let secret: GitHubAppSecret | undefined;
  try {
    secret = storedApp(await readSecret(secretName));
  } catch (error) {
    throw new Error(`Cannot read the value of ${secretName}. To start over, set it to {"appId":"","privateKey":""}: ${error instanceof Error ? error.message : error}`);
  }

  if (secret) {
    console.log(`Resuming with the App in ${secretName} (App ID ${secret.appId})`);
  } else {
    const ownerResponse = await fetch(`https://api.github.com/users/${encodeURIComponent(github.owner)}`);
    if (!ownerResponse.ok) {
      throw new Error(`Could not look up ${github.owner} on GitHub (${ownerResponse.status})`);
    }
    const owner = (await ownerResponse.json()) as { type: string };
    const state = randomBytes(16).toString('hex');
    const code = await receiveManifestCode(
      (redirectUrl) => ({
        action: newAppUrl(github.owner, owner.type, state),
        manifest: buildManifest({ ...github, projectName, webhookUrl, redirectUrl }),
      }),
      state,
    );
    const app = await convertManifest(code);
    console.log(`Created the GitHub App: ${app.html_url} (App ID ${app.id})`);
    // 個人アカウントの App は、ブラウザでログインしているアカウントに作られる
    if (app.owner.login.toLowerCase() !== github.owner.toLowerCase()) {
      throw new Error(`The App was created under ${app.owner.login}, not ${github.owner}. Delete ${app.html_url}, sign in as ${github.owner} and try again`);
    }

    // 秘密鍵は secret にだけ置き、ファイルにもログにも出さない
    try {
      const value: GitHubAppSecret = { appId: String(app.id), privateKey: app.pem };
      await client.send(new PutSecretValueCommand({ SecretId: secretName, SecretString: JSON.stringify(value) }));
    } catch (error) {
      throw new Error(
        `Could not write to ${secretName} (${error}). Generate a new key under Private keys at ${app.html_url} and store {"appId":"${app.id}","privateKey":"<PEM of the key, with line breaks written as \\n>"} in ${secretName}, or delete the App and try again`,
      );
    }
    console.log(`Stored the App ID and private key in ${secretName}`);
    secret = { appId: String(app.id), privateKey: app.pem };
  }

  const { appId, privateKey } = secret;
  const jwt = () => createAppJwt(appId, privateKey);
  const app = await githubRequest<{ slug: string; html_url: string; owner: { login: string } }>(jwt(), 'GET', '/app');
  if (app.owner.login.toLowerCase() !== github.owner.toLowerCase()) {
    throw new Error(`The App in ${secretName} belongs to ${app.owner.login}. Store an App owned by ${github.owner}`);
  }
  await configureWebhook(jwt(), webhookUrl, webhookSecret, app.html_url);
  console.log(`Set the App webhook secret to the value of ${webhookSecretName} and the content type to JSON`);

  await waitForInstallation(jwt, github.owner, github.repos, `https://github.com/apps/${app.slug}/installations/new`);
  console.log(`The App is installed on ${repositoryNames(github.owner, github.repos)}. The webhook Lambda caches the secret for up to 5 minutes`);
}
