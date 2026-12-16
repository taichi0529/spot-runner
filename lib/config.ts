import * as fs from 'node:fs';
import * as path from 'node:path';
import type { GitHubTargets } from '../lambda/github-target';

/** runner の provider。コスト配分タグ (`<projectName>-RunnerProvider`) の値と、オンデマンドの起動のメトリクスの次元に使う */
export type Provider = 'ec2';

/** ec2 の runner の AMI の OS。install.sh の分岐、元にする AWS 公式のイメージ、root volume のデバイス名がこれで決まる */
export const EC2_OSES = ['ubuntu', 'al2023'] as const;

export type Ec2Os = (typeof EC2_OSES)[number];

/** ec2 の runner の AMI を細かく書く形 */
export interface Ec2ImageConfig {
  /**
   * AMI の名前。runs-on のラベル (`<projectName>-ec2-<name>[-<サイズ>]`) と Image Builder のリソース名に使う。
   * 英小文字・数字・単独のハイフンだけ (Image Builder の名前には . を使えない)。末尾をサイズ (`-large` など) にはできない
   */
  readonly name: string;
  /**
   * AMI の OS。parentImage を書いたときは、そのイメージの OS を書く。
   * ubuntu は Ubuntu 24.04 (apt の一覧は deb822 形式で EC2 のミラーのまま)、al2023 は Amazon Linux 2023 であること。
   * ami を書いたときは、runner の root volume のデバイス名 (ubuntu は /dev/sda1、al2023 は /dev/xvda) を決めるのにだけ使う
   */
  readonly os: Ec2Os;
  /**
   * 自分で作った AMI をそのまま使う。AMI の ID (`ami-0123456789abcdef0`) か `ssm:<パラメータ名>` (AMI の ID を入れたこのアカウントの SSM パラメータ。起動のたびに読む) を書く。
   * 書くと、この AMI は Image Builder で作らない (pipeline、週 1 回の作り直し、古い AMI の片付けも無い)。php / installScript / testScript / parentImage は書けない。
   * SSM パラメータは deploy の前に、データ型 `aws:ec2:image` で作っておく (launch template を作るときにも読む)。
   * AMI は runner の起動に要るもの (`runner` ユーザー、/home/runner に展開して runner ユーザーで動かせる runner、runner ユーザーが使える Docker の daemon、
   * aws / docker / sudo / pgrep / timeout / systemctl / systemd-run (systemd 243 以降) / shutdown と curl 7.71 以降のコマンド、IMDS に届くこと) を持ち、root volume のデバイス名が os のものであること。
   * どれかが無ければ、instance は JIT config を読む前に足りないものをコンソール出力に書いて止まる (runner/ec2/ami-check.sh。synth と deploy では確かめられない)。
   * 見張り (/usr/local/bin/runner-supervise) は起動のたびにこのライブラリの版で書き出すので、AMI に入れなくてよい (/usr/local/bin に書けて、runner ユーザーがそこから実行できること)。
   * user data を最初の起動のときに root の bash で動かす仕組み (cloud-init) も要る。無いと何も書かれず、instance は reaper が消すまで残る。
   * 起動の処理で確かめられず、合わないと instance を起動できない (CreateFleet が失敗する) もの:
   * architecture に合った AMI であること、root のスナップショットが 30 GB 以下であること (runner の root volume は 30 GB)、
   * 使う人の KMS キーで暗号化した AMI は、そのキーの権限を付けていないので起動できないことがある (実際の AWS では確かめていない)。
   * このスタックの Image Builder が作った AMI の ID は書かない (古い AMI の片付けで消える)。
   * runner の版を新しく保つのは使う人の責任 (GitHub は古い runner を受け付けなくなる)
   */
  readonly ami?: string;
  /** 入れる PHP の版 (`8.5` など)。setup-php (shivammathur/setup-php) が入れるのと同じ形で入れておく。Ubuntu だけ */
  readonly php?: string;
  /**
   * AMI を作るときに、runner のインストール (と php) の後に root で動かす bash スクリプトのファイル。
   * 相対パスは cdk を動かすディレクトリから見る。synth のときに読み、中身が変わった deploy で AMI を作り直す。
   * 途中のコマンドが失敗すると AMI を作らない (`bash -eo pipefail` で動かす)。中身は CloudFormation のテンプレートに残るので秘密を書かない。
   * AMI を作る instance の root volume は親のイメージのまま (AWS 公式のイメージは 8 GB)
   */
  readonly installScript?: string;
  /** AMI の確認 (Image Builder の test。AMI から起動し直した instance) に足す bash スクリプトのファイル。失敗すると AMI を使わない */
  readonly testScript?: string;
  /**
   * 元にするイメージ。省略すると AWS 公式の Ubuntu 24.04 / Amazon Linux 2023 の最新版。
   * Image Builder の recipe の親に書けるもの (AMI の ID、Image Builder のイメージの ARN、`ssm:<パラメータ名>`) を書く。
   * SSM パラメータは `/imagebuilder/` か `/aws/service/` の下だけ (Image Builder がほかを読めない)。
   * architecture と OS を合わせること (synth では確かめられない)。runner の root volume は 30 GB で、デバイス名は OS で決まる
   * (ubuntu は /dev/sda1、al2023 は /dev/xvda) ので、親の root はそのデバイス名で 30 GB 以下にする
   */
  readonly parentImage?: string;
}

/** ec2 の runner の AMI。OS の名前だけを書くと、その名前の AMI を AWS 公式のイメージから作る */
export type Ec2ImageEntry = Ec2Os | Ec2ImageConfig;

/** ec2Images を省略したときに作る AMI (ADR 0004) */
export const DEFAULT_EC2_IMAGES: readonly Ec2ImageEntry[] = ['ubuntu'];

/**
 * runner の種類。runs-on のラベルは `<projectName>-<種類>[-<サイズ>]`、runner 名は `<projectName>-<種類>[-<サイズ>]-<job id>-<attempt>`。
 * AMI ごとに `ec2-<AMI の名前>`
 */
export type RunnerType = `ec2-${string}`;

/** runner の種類の provider と AMI の名前 (項目の名前は AMI が OS ごとだったころの os のまま。互換のためではない) */
export interface RunnerTypeSpec {
  readonly provider: Provider;
  readonly os: string;
}

export function ec2RunnerType(image: string): RunnerType {
  return `ec2-${image}`;
}

/** runner の種類の名前から provider と AMI の名前を取り出す。種類でない名前 (環境変数の形が違うときの文字列でない値も) は undefined */
export function runnerTypeSpec(type: unknown): RunnerTypeSpec | undefined {
  return typeof type === 'string' && type.startsWith('ec2-') && type.length > 'ec2-'.length ? { provider: 'ec2', os: type.slice('ec2-'.length) } : undefined;
}

/**
 * runner のサイズ。runs-on のラベルの末尾に付けて選ぶ (`<projectName>-<種類>-<サイズ>`)。
 * サイズを付けないラベルは large。インスタンスタイプのサイズになる
 */
export const RUNNER_SIZES = ['large', 'xlarge', '2xlarge'] as const;

export type RunnerSize = (typeof RUNNER_SIZES)[number];

/** サイズを付けないラベルのサイズ */
export const DEFAULT_RUNNER_SIZE: RunnerSize = 'large';

export const ARCHITECTURES = ['x86_64', 'arm64'] as const;

export type Architecture = (typeof ARCHITECTURES)[number];

/** runner を repository に登録する */
export interface GitHubRepositoryConfig {
  readonly owner: string;
  readonly repo: string;
  /** repo と一緒には書けない (synth がエラーになる)。型では受け付けて、理由の分かるエラーにする */
  readonly repos?: readonly string[];
}

/**
 * runner を同じ owner の複数の repository に登録する。runner はジョブの repository に登録し、ほかの repository のジョブは取らない。
 * runs-on のラベル、AMI、サイズなどの設定はどの repository でも同じ。GitHub App は 1 つで、全部の repository に入れる (ADR 0016)
 */
export interface GitHubRepositoriesConfig {
  readonly owner: string;
  /** repository の名前 (owner を付けない)。1 つ以上、MAX_GITHUB_REPOS まで。1 つ目は App の名前に使う */
  readonly repos: readonly string[];
  /** repos と一緒には書けない (synth がエラーになる)。型では受け付けて、理由の分かるエラーにする */
  readonly repo?: string;
}

/**
 * runner を organization に登録する。形だけ空けてあり、まだ使えない (書くと synth がエラーになる。ADR 0005)。
 * 型では受け付けて、tsc ではなく synth の英語のエラーで未対応だと分かるようにする
 */
export interface GitHubOrganizationConfig {
  readonly owner: string;
  readonly repo?: undefined;
  readonly repos?: undefined;
}

/** runner の登録先。repo か repos を書けば repository、どちらも書かなければ organization (まだ使えない) */
export type GitHubConfig = GitHubRepositoryConfig | GitHubRepositoriesConfig | GitHubOrganizationConfig;

export interface RunnerConfig {
  /** runner の登録先 */
  readonly github: GitHubConfig;
  /**
   * @deprecated 廃止した (runner は ec2 だけになった。ADR 0014)。書くと synth が英語のエラーになる。
   * 前の版の config を tsc の型エラーではなく、理由の分かるエラーで止めるために型では受け付ける
   */
  readonly providers?: readonly string[];
  /**
   * このデプロイの名前。runs-on のラベル (`<projectName>-<種類>`)、
   * コスト配分タグ (`Project=<projectName>` / `<projectName>-RunnerProvider`) に使う。
   * 同じアカウント・リージョンに別のデプロイを置くときは別の名前にする。既定はスタックの名前
   */
  readonly projectName?: string;
  /** runner の CPU アーキテクチャ。既定は `arm64` (Graviton。同じ vCPU の数なら x86_64 より時間単価が安い)。x86_64 専用のツールや action を使うジョブがあれば `x86_64` を書く。
   * ec2InstanceFamilies、ec2Images の ami / parentImage を書くときは、省略できない (ADR 0015) */
  readonly architecture?: Architecture;
  /**
   * runs-on のラベルから選べる runner のサイズ。`large` は必ず含める (サイズを付けないラベルが large)。
   * 書いていないサイズのラベルのジョブには runner を起動しない。既定は `['large']`
   */
  readonly sizes?: readonly RunnerSize[];
  /**
   * runner を置く 2 つの AZ (例 `['us-west-2a', 'us-west-2d']`)。Spot の値段が AZ で違うときに安い AZ を選ぶ。
   * 書くときはスタックの `env.region` も書く。既定はリージョンの先頭の 2 つ。
   * 既存の VPC (RunnerStackProps.vpc) を渡すときは書けない (runner の AZ は vpcSubnets の subnet で決まる)
   */
  readonly availabilityZones?: readonly string[];
  /**
   * ec2 の runner の AMI。ami を書いたもの以外は EC2 Image Builder で作って毎週作り直し、ジョブの runs-on のラベル (`<projectName>-ec2-<AMI の名前>`) で選ぶ。
   * OS の名前 (`ubuntu` / `al2023`) だけを書くと、その名前の AMI になる。既定は `['ubuntu']`。
   * 外した AMI の、できた AMI とスナップショット (タグ `<projectName>-RunnerImage=<名前>`) と SSM パラメータは消さないので、手で消す
   * (外す deploy の途中で消すと、その deploy がロールバックしたときに戻った launch template の AMI が無くなる)
   */
  readonly ec2Images?: readonly Ec2ImageEntry[];
  /**
   * ec2 の runner のインスタンスタイプのファミリー (`c7g` など、サイズを付けない名前) を優先する順に並べたもの。
   * ジョブのサイズを付けて (`c7g.large`) 候補にし、Spot は空き容量の多いものに絞ってから、オンデマンドはそのまま、この順で選ぶ。
   * architecture に合い、sizes のすべてのサイズ (large は必ず) があるファミリーを書く (synth では確かめられない。g4dn などには large が無い)。
   * 既定は architecture ごとに c 系 → m 系 (arm64 は r 系も) の 7 世代以降を、それぞれ新しい世代から (DEFAULT_EC2_INSTANCE_FAMILIES)
   */
  readonly ec2InstanceFamilies?: readonly string[];
  /**
   * runner を先に Spot で起動し、起動できなければオンデマンドで起動し直す。Spot の中断で失敗したジョブは再実行する。
   * false にすると Spot を使わず、はじめからオンデマンドで起動する (中断で失敗したジョブを再実行する仕組みも作らない)。既定は true
   */
  readonly spot?: boolean;
}

export const DEFAULT_ARCHITECTURE: Architecture = 'arm64';
/**
 * ec2InstanceFamilies を省略したときのインスタンスタイプのファミリー。優先する順に並べ、サイズ (large / xlarge / 2xlarge) を付けて候補にする。
 * CI はジョブが早く終わるほど安いので、c 系 (同じ世代・同じ vCPU では一番安い) を新しい世代 (時間単価は少し高いが速い) から、次に m 系、r 系 (arm64 のみ) の順にする。
 * Spot は空き容量の多いものに絞ってからこの順で選ぶので、候補が多いほど Spot で起動しやすい。
 * 6 世代以前 (c6g / m6g / c6i / m6i / m5) は CI が遅いので入れない (Spot は順番どおりに選ばないので、入れると遅いタイプを選ぶことがある)。
 * 減らしても us-west-2 の Spot placement score は arm64 / x86_64 とも 3 サイズで 9 のまま (2026-10-28 に確かめた)。
 * 新しい世代はリージョンや AZ によって無いことがある (us-west-2 は 3 サイズとも全 AZ にあることを確かめてある)。
 * 候補の一部がリージョンや AZ に無くても、CreateFleet (instant) は無いものを Errors に載せて飛ばし、残りの候補で起動する
 * (2026-12-16 に ap-northeast-3 の c9g と us-west-2d の m8gn で、Spot とオンデマンドの両方を確かめた)。
 * 候補が 1 つも無いときだけ起動に失敗するので、合わないリージョンでは config の ec2InstanceFamilies で上書きする。
 */
export const DEFAULT_EC2_INSTANCE_FAMILIES: Record<Architecture, readonly string[]> = {
  arm64: ['c9g', 'c8g', 'c7g', 'm9g', 'm8g', 'm7g', 'r9g', 'r8g', 'r7g'],
  x86_64: ['c8i', 'c7i', 'm8i', 'm7i'],
};
/** runner の VPC に作る AZ の数 */
export const AZ_COUNT = 2;
// スタック名・ラベル・タグキーのどれにも使える文字だけにする。先頭は英字、末尾はハイフン不可
const PROJECT_NAME_PATTERN = /^[A-Za-z](?:[A-Za-z0-9-]{0,30}[A-Za-z0-9])?$/;
const GITHUB_NAME_PATTERNS = {
  // 英数字と単独のハイフン、先頭・末尾はハイフン不可、最大 39 文字
  owner: /^(?=.{1,39}$)[A-Za-z0-9]+(-[A-Za-z0-9]+)*$/,
  // "." と ".." は repository 名として作れない
  repo: /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/,
};

/** projectName を省略したらスタックの名前を使う (使う人が書く名前を 1 つで済ませる) */
export function resolveProjectName(config: RunnerConfig, stackName: string): string {
  return config.projectName ?? stackName;
}

function validateGitHubName(key: keyof typeof GITHUB_NAME_PATTERNS, value: unknown): string[] {
  return typeof value === 'string' && GITHUB_NAME_PATTERNS[key].test(value) ? [] : [`github.${key} is invalid: ${JSON.stringify(value)}`];
}

/** github.owner / repo を検証し、エラーの一覧を返す */
export function validateGitHubRepo(github: Partial<GitHubRepositoryConfig> | undefined): string[] {
  return [...validateGitHubName('owner', github?.owner), ...validateGitHubName('repo', github?.repo)];
}

/**
 * github.repos に書ける repository の数。reaper は 10 分ごとに repository ごとに token を取って runner の一覧を見る (5 分のタイムアウト)。
 * 一覧は webhook などの Lambda の環境変数 (合計 4 KB) にも入る。これより多ければスタックを分ける
 */
export const MAX_GITHUB_REPOS = 20;

const ORGANIZATION_NOT_SUPPORTED =
  'github without repo or repos means organization runners, which are not supported yet. ' +
  'Set github.repo (or github.repos) to register the runners to repositories';

/** github.repos を検証する。名前は repo と同じ規則で、GitHub は大文字と小文字を区別しないので重なりは小文字で比べる */
function validateGitHubRepos(repos: unknown): string[] {
  if (!Array.isArray(repos) || repos.length === 0) {
    return [`github.repos must be a non-empty array of repository names: ${JSON.stringify(repos)}`];
  }
  const errors = repos.flatMap((repo, i) =>
    typeof repo === 'string' && GITHUB_NAME_PATTERNS.repo.test(repo) ? [] : [`github.repos[${i}] is invalid: ${JSON.stringify(repo)}`],
  );
  const lower = repos.filter((r): r is string => typeof r === 'string').map((r) => r.toLowerCase());
  const duplicates = [...new Set(lower.filter((r, i) => lower.indexOf(r) !== i))];
  if (duplicates.length > 0) {
    errors.push(`github.repos has duplicates (names are case-insensitive): ${duplicates.join(', ')}`);
  }
  if (repos.length > MAX_GITHUB_REPOS) {
    errors.push(`github.repos can have at most ${MAX_GITHUB_REPOS} repositories (${repos.length}). Split them into stacks`);
  }
  return errors;
}

/** config の github を検証する。repo も repos も無い github は organization を指すが、まだ対応していない */
function validateGitHub(github: GitHubConfig | undefined): string[] {
  if (typeof github !== 'object' || github === null) {
    return validateGitHubRepo(undefined);
  }
  // 型を通らない値 (JSON から読んだ config など) も、英語のエラーにするために素の値として見る
  const { owner, repo, repos } = github as { owner?: unknown; repo?: unknown; repos?: unknown };
  const ownerErrors = validateGitHubName('owner', owner);
  if (repo !== undefined && repos !== undefined) {
    return [...ownerErrors, 'github.repo and github.repos cannot be set together. Set one of them'];
  }
  if (repos !== undefined) {
    return [...ownerErrors, ...validateGitHubRepos(repos)];
  }
  if (repo === undefined) {
    return [...ownerErrors, ORGANIZATION_NOT_SUPPORTED];
  }
  return [...ownerErrors, ...validateGitHubName('repo', repo)];
}

/** config の github を runner の登録先にする。organization を足すときは、repo も repos も無い github をここで organization にする */
export function resolveGitHubTargets(github: GitHubConfig): GitHubTargets {
  const { owner, repo, repos } = github;
  const list = repos ?? (repo === undefined ? undefined : [repo]);
  // validateConfig が先に弾くので、ここに来るのは validateConfig を通さずに呼んだときだけ
  if (list === undefined || list.length === 0) {
    throw new Error(ORGANIZATION_NOT_SUPPORTED);
  }
  return { scope: 'repository', owner, repos: [...list] };
}

export function isValidProjectName(name: unknown): name is string {
  return typeof name === 'string' && PROJECT_NAME_PATTERN.test(name);
}

export function resolveArchitecture(config: RunnerConfig): Architecture {
  return config.architecture ?? DEFAULT_ARCHITECTURE;
}

export function resolveSizes(config: RunnerConfig): readonly RunnerSize[] {
  return config.sizes ?? [DEFAULT_RUNNER_SIZE];
}

export function resolveSpot(config: RunnerConfig): boolean {
  return config.spot ?? true;
}

export function resolveEc2InstanceFamilies(config: RunnerConfig): readonly string[] {
  return config.ec2InstanceFamilies ?? DEFAULT_EC2_INSTANCE_FAMILIES[resolveArchitecture(config)];
}

/** ec2Images の OS の名前だけの形を、細かく書く形にする */
export function resolveEc2Images(config: RunnerConfig): readonly Ec2ImageConfig[] {
  return (config.ec2Images ?? DEFAULT_EC2_IMAGES).map((entry) => (typeof entry === 'string' ? { name: entry, os: entry } : entry));
}

/** construct ID などに使う AMI の名前 (ubuntu-php85 → UbuntuPhp85) */
export function imageId(image: string): string {
  return image
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join('');
}

// Image Builder のリソース名・SSM パラメータ名・ラベルのどれにも使える文字だけにする。
// 長さは projectName (最大 32 文字) と合わせて Image Builder の名前 (最大 128 文字) と runner 名に収める
const EC2_IMAGE_NAME_PATTERN = /^(?=.{1,32}$)[a-z0-9]+(-[a-z0-9]+)*$/;
/**
 * reaper が片付ける runner の種類 (正規表現の部品)。config から外した AMI の runner も片付けるため、今の config に依らない。
 * AMI の名前に ec2 / fargate の区切りは使えないので、`ec2-` の後ろにその区切りが来たら種類はそこで終わる。
 * 別のスタックの種類は必ず ec2 か fargate の区切りで始まるので、projectName が前方一致する別のスタックの runner 名には合わない。
 * fargate はもう作らないが、前の版のスタック (と元の実装) の runner は `<projectName>-fargate...` なので、区切りとして残す (ADR 0014)
 */
export const RUNNER_TYPE_PATTERN = 'ec2(?:-(?!(?:ec2|fargate)(?:-|$))[a-z0-9]+)+';
// AMI の名前に使えない区切り。ほかのスタックの runner 名は `<projectName>-ec2-...` か、前の版の `<projectName>-fargate...` なので、
// 種類 (ec2-<名前>) にこの区切りが無ければ、projectName が前方一致する別のスタックの runner 名やラベルを自分のものと読み違えない
const RESERVED_IMAGE_NAME_SEGMENTS = ['ec2', 'fargate'];
// Image Builder の service-linked role が読める SSM パラメータ (public と /imagebuilder/ の下)。ほかは実行ロールが要る
const SSM_PARENT_IMAGE_PATTERN = /^ssm:(?:arn:[^:]+:ssm:[^:]*:[^:]*:parameter)?\/(?:imagebuilder|aws\/service)\//;
// 数字だけの版 (major.minor)。シェルの値とファイル名に入る
const PHP_VERSION_PATTERN = /^\d+\.\d+$/;
// 自分で作った AMI (ami)。AMI の ID か、このアカウントの SSM パラメータの名前 (ARN は書けない。IAM の権限をこのアカウントのパラメータに絞るため)
const AMI_ID_PATTERN = /^ami-(?:[0-9a-f]{8}|[0-9a-f]{17})$/;
// 階層のある名前は / で始める (SSM の規則)。aws と ssm で始まる名前は SSM が予約していて作れない (/aws/ の下の公開パラメータは、このアカウントの ARN では読めない)
const AMI_PARAMETER_PATTERN = /^ssm:(?=.{1,1011}$)(?!\/?(?:[Aa][Ww][Ss]|[Ss][Ss][Mm]))(?:[A-Za-z0-9_.-]+|(?:\/[A-Za-z0-9_.-]+)+)$/;
// ami を書いた AMI は作らないので、作るときの項目は書けない
const BUILD_ONLY_IMAGE_KEYS = ['php', 'installScript', 'testScript', 'parentImage'] as const;

/** ami に書いた SSM パラメータの名前 (`ssm:` を除いたもの)。AMI の ID なら undefined */
export function amiParameterName(ami: string): string | undefined {
  return ami.startsWith('ssm:') ? ami.slice('ssm:'.length) : undefined;
}

function isEc2Os(value: unknown): value is Ec2Os {
  return (EC2_OSES as readonly unknown[]).includes(value);
}

function isScriptFile(file: string): boolean {
  try {
    return fs.statSync(path.resolve(file)).isFile();
  } catch {
    return false;
  }
}

/** ec2Images を検証し、エラーの一覧を返す */
function validateEc2Images(config: RunnerConfig): string[] {
  const entries: unknown = config.ec2Images;
  if (entries === undefined) return [];
  if (!Array.isArray(entries)) {
    return [`ec2Images is invalid: ${JSON.stringify(entries)} (an array of ${EC2_OSES.join(' / ')} or image objects)`];
  }
  const errors: string[] = [];
  if (entries.length === 0) {
    errors.push('ec2Images must not be empty');
  }
  const names: string[] = [];
  entries.forEach((entry: unknown, i) => {
    const at = `ec2Images[${i}]`;
    if (typeof entry === 'string' && isEc2Os(entry)) {
      names.push(entry);
      return;
    }
    if (typeof entry !== 'object' || entry === null) {
      errors.push(`${at} is invalid: ${JSON.stringify(entry)} (${EC2_OSES.join(' / ')}, or an object with name and os)`);
      return;
    }
    const image = entry as Partial<Record<keyof Ec2ImageConfig, unknown>>;
    const name = image.name;
    if (typeof name !== 'string' || !EC2_IMAGE_NAME_PATTERN.test(name)) {
      errors.push(
        `${at}.name is invalid: ${JSON.stringify(name)} (lowercase letters, digits and single hyphens, not starting or ending with a hyphen, at most 32 characters)`,
      );
    } else {
      names.push(name);
      const reserved = RESERVED_IMAGE_NAME_SEGMENTS.find((segment) => name.split('-').includes(segment));
      if (reserved !== undefined) {
        errors.push(
          `${at}.name must not contain "${reserved}" between hyphens: ${JSON.stringify(name)} ` +
            '(the labels could be mistaken for those of another stack whose projectName starts with this one)',
        );
      }
      const size = RUNNER_SIZES.find((s) => name === s || name.endsWith(`-${s}`));
      if (size !== undefined) {
        errors.push(`${at}.name must not end with a size (${size}): ${JSON.stringify(name)} (the labels with a size could not be told apart)`);
      }
    }
    if (!isEc2Os(image.os)) {
      errors.push(`${at}.os is invalid: ${JSON.stringify(image.os)} (${EC2_OSES.join(' / ')})`);
    }
    if (image.ami !== undefined) {
      if (typeof image.ami !== 'string' || !(AMI_ID_PATTERN.test(image.ami) || AMI_PARAMETER_PATTERN.test(image.ami))) {
        errors.push(`${at}.ami is invalid: ${JSON.stringify(image.ami)} (an AMI ID such as "ami-0123456789abcdef0", or ssm:<parameter name> of this account)`);
      }
      const buildOnly = BUILD_ONLY_IMAGE_KEYS.filter((key) => image[key] !== undefined);
      if (buildOnly.length > 0) {
        errors.push(`${at}.${buildOnly.join(' / ')} cannot be set together with ami (the AMI is used as is, not built)`);
      }
      return;
    }
    if (image.php !== undefined) {
      if (typeof image.php !== 'string' || !PHP_VERSION_PATTERN.test(image.php)) {
        errors.push(`${at}.php is invalid: ${JSON.stringify(image.php)} (a version such as "8.5")`);
      } else if (image.os !== 'ubuntu') {
        errors.push(`${at}.php is supported only on ubuntu (os is ${JSON.stringify(image.os)})`);
      }
    }
    for (const key of ['installScript', 'testScript'] as const) {
      const file = image[key];
      if (file !== undefined && (typeof file !== 'string' || !isScriptFile(file))) {
        errors.push(`${at}.${key} is not a file: ${JSON.stringify(file)} (relative paths are resolved from the current directory)`);
      }
    }
    if (image.parentImage !== undefined) {
      if (typeof image.parentImage !== 'string' || !/^\S+$/.test(image.parentImage)) {
        errors.push(`${at}.parentImage is invalid: ${JSON.stringify(image.parentImage)} (an AMI ID, an Image Builder image ARN or ssm:<parameter name>)`);
      } else if (image.parentImage.startsWith('ssm:') && !SSM_PARENT_IMAGE_PATTERN.test(image.parentImage)) {
        errors.push(
          `${at}.parentImage must be an SSM parameter under /imagebuilder/ or /aws/service/: ${JSON.stringify(image.parentImage)} ` +
            '(Image Builder cannot read other parameters)',
        );
      }
    }
  });
  const duplicated = names.filter((name, i) => names.indexOf(name) !== i);
  if (duplicated.length > 0) {
    errors.push(`ec2Images has duplicate names: ${[...new Set(duplicated)].join(', ')}`);
  }
  // 名前の形 (英小文字・数字・単独のハイフン) では、construct の ID が同じになるのは数字の前のハイフンだけが違う名前
  const unique = [...new Set(names)];
  const ids = unique.map(imageId);
  const similar = unique.filter((_, i) => ids.indexOf(ids[i]) !== ids.lastIndexOf(ids[i]));
  if (similar.length > 0) {
    errors.push(`ec2Images has names that differ only in a hyphen before a digit: ${similar.join(', ')} (rename one of them)`);
  }
  return errors;
}

// インスタンスタイプのファミリー (英小文字の系列 + 世代の数字 + 英小文字・数字の付加、`-flex` などの単独のハイフン区切り)。
// サイズ (`.large`) を付けた名前は弾く (ジョブのサイズを付けるので `c7g.large.large` になる)
const INSTANCE_FAMILY_PATTERN = /^(?=.{1,32}$)[a-z]+[0-9][a-z0-9]*(-[a-z0-9]+)*$/;

/** ec2InstanceFamilies を検証し、エラーの一覧を返す */
function validateEc2InstanceFamilies(config: RunnerConfig): string[] {
  const families: unknown = config.ec2InstanceFamilies;
  if (families === undefined) return [];
  if (!Array.isArray(families) || families.length === 0) {
    return [`ec2InstanceFamilies must be a non-empty array of instance families such as "c7g": ${JSON.stringify(families)}`];
  }
  // 穴あき配列 (new Array(2) など) の穴も undefined として弾く (flatMap は穴を飛ばす)
  const errors = Array.from(families).flatMap((family: unknown, i) =>
    typeof family === 'string' && INSTANCE_FAMILY_PATTERN.test(family)
      ? []
      : [`ec2InstanceFamilies[${i}] is invalid: ${JSON.stringify(family)} (an instance family such as "c7g" or "m7i-flex", without the size)`],
  );
  const duplicated = families.filter((family, i) => families.indexOf(family) !== i);
  if (duplicated.length > 0) {
    errors.push(`ec2InstanceFamilies has duplicates: ${[...new Set(duplicated)].join(', ')}`);
  }
  return errors;
}

/** config を置くスタックの値と、config の外で渡した props の有無。config の検証に使う */
export interface StackContext {
  /** スタックの名前。projectName を省略したときの projectName になる */
  readonly stackName: string;
  /** スタックの env.region。deploy まで決まらない (env の無い) スタックでは undefined */
  readonly region?: string;
  /** 既存の VPC (RunnerStackProps.vpc) を渡したか。渡したときは availabilityZones を書けない */
  readonly vpc?: boolean;
}

export function validateConfig(config: RunnerConfig, stack: StackContext): RunnerConfig {
  const errors = validateGitHub(config.github);

  // 前の版の config の region を黙って無視すると、別のリージョンに deploy してしまう
  if (Object.hasOwn(config, 'region')) {
    errors.push('config.region was removed. Set env.region on the stack instead');
  }

  // 前の版の config の providers を黙って無視すると、ec2 でないラベルのジョブがどの runner にも取られずに待ち続ける
  if (config.providers !== undefined) {
    errors.push('config.providers was removed. The runners are always ec2 (remove providers, and use the ec2 labels in runs-on)');
  }

  // 省略時の既定 (スタックの名前) を当てた後の値を検証する。null などの不正値は既定に置き換えずに弾く
  const projectName: unknown = config.projectName === undefined ? stack.stackName : config.projectName;
  if (!isValidProjectName(projectName)) {
    errors.push(
      config.projectName === undefined
        ? `projectName is omitted, so the stack name ${JSON.stringify(projectName)} is used as projectName, but it is not valid ` +
            '(letters, digits and hyphens, starting with a letter, not ending with a hyphen, at most 32 characters). Set projectName or rename the stack'
        : `projectName is invalid: ${JSON.stringify(projectName)} (letters, digits and hyphens, starting with a letter, not ending with a hyphen, at most 32 characters)`,
    );
  }

  if (config.architecture !== undefined && !ARCHITECTURES.includes(config.architecture)) {
    errors.push(`architecture is invalid: ${JSON.stringify(config.architecture)} (${ARCHITECTURES.join(' / ')})`);
  } else if (config.architecture === undefined) {
    // ファミリー、自分で作った AMI、親イメージは architecture に合わせて選ぶもの。省略したまま既定 (ADR 0015) に合わせると、
    // 合わない instance や AMI を使い、synth と deploy は通って起動 (か AMI のビルド) だけが失敗する
    const images: unknown = config.ec2Images;
    const specific = [
      ...(config.ec2InstanceFamilies !== undefined ? ['ec2InstanceFamilies'] : []),
      ...(Array.isArray(images) ? images : []).flatMap((image: unknown, i) =>
        typeof image === 'object' && image !== null
          ? (['ami', 'parentImage'] as const).filter((key) => (image as Ec2ImageConfig)[key] !== undefined).map((key) => `ec2Images[${i}].${key}`)
          : [],
      ),
    ];
    if (specific.length > 0) {
      errors.push(
        `architecture must be set together with ${specific.join(', ')} (they depend on the CPU architecture, and the default ${DEFAULT_ARCHITECTURE} may not match). ` +
          `Set architecture to ${ARCHITECTURES.map((a) => `"${a}"`).join(' or ')}`,
      );
    }
  }

  if (config.sizes !== undefined) {
    const sizes: unknown = config.sizes;
    if (!Array.isArray(sizes) || !sizes.every((size) => RUNNER_SIZES.includes(size))) {
      errors.push(`sizes is invalid: ${JSON.stringify(sizes)} (an array of ${RUNNER_SIZES.join(' / ')})`);
    } else if (!sizes.includes(DEFAULT_RUNNER_SIZE)) {
      errors.push(`sizes must include ${DEFAULT_RUNNER_SIZE} (labels without a size use ${DEFAULT_RUNNER_SIZE})`);
    } else if (new Set(sizes).size !== sizes.length) {
      errors.push(`sizes has duplicates: ${JSON.stringify(sizes)}`);
    }
  }

  if (config.availabilityZones !== undefined && stack.vpc) {
    // runner を置く AZ は渡した VPC の subnet で決まる。黙って無視すると、書いた AZ に置かれていると思い込ませる
    errors.push('availabilityZones cannot be set together with vpc (the runners are placed in the subnets of that VPC; choose them with vpcSubnets)');
  } else if (config.availabilityZones !== undefined) {
    const region = stack.region;
    const azs: unknown = config.availabilityZones;
    if (!Array.isArray(azs) || azs.length !== AZ_COUNT || !azs.every((az) => typeof az === 'string')) {
      errors.push(`availabilityZones is invalid: ${JSON.stringify(azs)} (an array of ${AZ_COUNT} AZ names)`);
    } else if (region === undefined) {
      errors.push('availabilityZones requires the stack to have env.region (the AZs must be in that region)');
    } else if (!azs.every((az) => az.startsWith(region) && /^[a-z]$/.test(az.slice(region.length)))) {
      errors.push(`availabilityZones are not AZs of the region (${region}): ${JSON.stringify(azs)} (e.g. ${region}a)`);
    } else if (new Set(azs).size !== azs.length) {
      errors.push(`availabilityZones has duplicates: ${JSON.stringify(azs)}`);
    }
  }

  errors.push(...validateEc2Images(config));
  errors.push(...validateEc2InstanceFamilies(config));

  if (config.spot !== undefined && typeof config.spot !== 'boolean') {
    errors.push(`spot is invalid: ${JSON.stringify(config.spot)} (true or false)`);
  }

  if (errors.length > 0) {
    throw new Error(`Invalid config:\n- ${errors.join('\n- ')}`);
  }
  return config;
}
