/**
 * runner の登録先 (今は repository だけ)。GitHub の API のパスと、Lambda に渡す環境変数はここだけで組み立てる。
 *
 * スタックの登録先 (GitHubTargets) は、同じ owner の repository の一覧 (1 つ以上)。runner はジョブの repository に登録し、
 * API はジョブごとの登録先 (GitHubTarget = 1 つの repository) に向けて呼ぶ。
 *
 * organization を足すときは (ADR 0005)、`{ scope: 'organization'; owner }` を GitHubTargets と GitHubTarget に足し、
 * 下の switch に organization の分を書く。organization で変わる点:
 * - runner の登録・削除の API は `/orgs/<org>/actions/runners`
 * - App のインストールの確認は `/orgs/<org>/installation`。token は repository に絞れない (organization の全 repository が対象)
 * - App の権限は organization の Self-hosted runners (repository の Administration ではない)
 * - JIT config の runner_group_id は organization の runner group (既定のグループは 1)
 * - webhook は organization の全 repository から来る。ジョブと run の API は、webhook の repository の `/repos/<owner>/<repo>/actions` になる
 */
export interface RepositoryTarget {
  readonly scope: 'repository';
  readonly owner: string;
  readonly repo: string;
}

/** ジョブごとの登録先 (1 つの repository)。API はこれに向けて呼ぶ */
export type GitHubTarget = RepositoryTarget;

/** 同じ owner の repository の一覧。repos は 1 つ以上で、1 つ目は repository が 1 つだったころの登録先と同じ扱いにする */
export interface RepositoryTargets {
  readonly scope: 'repository';
  readonly owner: string;
  readonly repos: readonly string[];
}

/** スタックの登録先 */
export type GitHubTargets = RepositoryTargets;

/**
 * 登録先を Lambda の環境変数にする。repository は GITHUB_OWNER と GITHUB_REPO (1 つ目)。
 * 2 つ以上なら、一覧を GITHUB_REPOS (JSON の配列) に足す。1 つなら書かない (前の版と同じ環境変数のままにする)
 */
export function githubTargetEnvironment(targets: GitHubTargets): Record<string, string> {
  switch (targets.scope) {
    case 'repository':
      return {
        GITHUB_OWNER: targets.owner,
        GITHUB_REPO: targets.repos[0],
        ...(targets.repos.length > 1 ? { GITHUB_REPOS: JSON.stringify(targets.repos) } : {}),
      };
  }
}

/**
 * githubTargetEnvironment で渡した環境変数から登録先を読む。
 * 型は NodeJS.ProcessEnv と書かない (このファイルの型定義はパッケージに入るので、使う人の app に @types/node を求めないため)
 */
export function githubTargetsFromEnvironment(env: Readonly<Record<string, string | undefined>> = process.env): GitHubTargets {
  const owner = env.GITHUB_OWNER;
  const repo = env.GITHUB_REPO;
  if (!owner) {
    throw new Error('Environment variable GITHUB_OWNER is not set');
  }
  if (!repo) {
    throw new Error('Environment variable GITHUB_REPO is not set');
  }
  if (env.GITHUB_REPOS === undefined) {
    return { scope: 'repository', owner, repos: [repo] };
  }
  const repos: unknown = JSON.parse(env.GITHUB_REPOS);
  if (!Array.isArray(repos) || repos.length === 0 || !repos.every((r) => typeof r === 'string' && r !== '') || repos[0] !== repo) {
    throw new Error(`Environment variable GITHUB_REPOS is invalid: ${env.GITHUB_REPOS}`);
  }
  return { scope: 'repository', owner, repos: repos as string[] };
}

/**
 * ジョブの repository (名前だけ) の登録先。repo が無ければ 1 つ目にする
 * (repository を運ぶ前の版の webhook が始めた実行。そのころの登録先は 1 つで、1 つ目と同じ)。
 * 一覧に無い repository には向けない
 */
export function targetForRepo(targets: GitHubTargets, repo: string | undefined): GitHubTarget {
  switch (targets.scope) {
    case 'repository': {
      if (repo === undefined) {
        return { scope: 'repository', owner: targets.owner, repo: targets.repos[0] };
      }
      const found = targets.repos.find((r) => r.toLowerCase() === repo.toLowerCase());
      if (found === undefined) {
        throw new Error(`Repository ${JSON.stringify(repo)} is not one of the registered repositories`);
      }
      return { scope: 'repository', owner: targets.owner, repo: found };
    }
  }
}

/**
 * ジョブの repository (名前) が登録先の一覧にあるか (大文字と小文字を区別しない)。repo が無ければ 1 つ目なので true。
 * 一覧から外した repository の、deploy の前に始まった起動や待ち合わせを、GitHub を呼ばずに終わらせるのに使う
 */
export function hasRepo(targets: GitHubTargets, repo: string | undefined): boolean {
  switch (targets.scope) {
    case 'repository':
      return repo === undefined || targets.repos.some((r) => r.toLowerCase() === repo.toLowerCase());
  }
}

/**
 * instance の GitHubRepository タグ (`<owner>/<repo>`) の repository の名前。タグが無ければ undefined。
 * owner が登録先と違えば (owner を付け替えた前の登録先)、一覧のどの名前とも一致しないよう、タグの値をそのまま返す
 */
export function repoOfTag(targets: GitHubTargets, value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const slash = value.indexOf('/');
  return value.slice(0, slash).toLowerCase() === targets.owner.toLowerCase() ? value.slice(slash + 1) : value;
}

/** webhook の repository (`owner/repo`) の登録先。大文字と小文字を区別せずに比べ、一覧に無ければ undefined */
export function targetForRepository(targets: GitHubTargets, fullName: string): GitHubTarget | undefined {
  switch (targets.scope) {
    case 'repository': {
      const repo = targets.repos.find((r) => `${targets.owner}/${r}`.toLowerCase() === fullName.toLowerCase());
      return repo === undefined ? undefined : { scope: 'repository', owner: targets.owner, repo };
    }
  }
}

/** repository の API のパスの根元。lambda/ で `/repos/` を組み立てるのはここだけにする */
function repositoryPath(owner: string, repo: string): string {
  return `/repos/${owner}/${repo}`;
}

/** runner の登録・削除・一覧の API のパス */
export function runnersPath(target: GitHubTarget): string {
  switch (target.scope) {
    case 'repository':
      return `${repositoryPath(target.owner, target.repo)}/actions/runners`;
  }
}

/** ジョブと run の API のパス (`<パス>/jobs/<id>` や `<パス>/runs`) */
export function actionsPath(target: GitHubTarget): string {
  switch (target.scope) {
    case 'repository':
      return `${repositoryPath(target.owner, target.repo)}/actions`;
  }
}

/** 登録先に App がインストールされているかを確かめる (installation の ID を取る) API のパス */
export function installationPath(target: GitHubTarget): string {
  switch (target.scope) {
    case 'repository':
      return `${repositoryPath(target.owner, target.repo)}/installation`;
  }
}

/** installation token を絞る repository。repository の登録先ではその repository だけ */
export function tokenRepositories(target: GitHubTarget): string[] {
  switch (target.scope) {
    case 'repository':
      return [target.repo];
  }
}
