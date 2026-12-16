# spot-runner

AWS の上で、使い捨ての GitHub Actions の self-hosted runner を動かす AWS CDK (TypeScript) の construct ライブラリ。runner は EC2 で動き、Spot を先に試す。

[English](README.md)

> [!NOTE]
> パッケージはまだ npm に出していないので、いまは `npm install spot-runner` では入らない。出すまでは、この repository の clone で作った tarball から入れる ([npm に出す前に入れる](#npm-に出す前に入れる))。それまでは、npm にこの名前のパッケージがあっても別物なので入れない。API と設定はまだ変わることがある。

## 仕組み

- GitHub App が `workflow_job` の webhook を Lambda (Function URL) に送る。署名 (`X-Hub-Signature-256`) が合わないリクエストは 401 で捨てる。
- queued になったジョブごとに、Step Functions が JIT config (1 回だけ使える runner の登録) を取り、そのジョブのための EC2 の instance を 1 台起動する (Spot を先に試し、だめならオンデマンド)。AMI とサイズは `runs-on` のラベル (`[self-hosted, <projectName>-ec2-<image>]`) で選ぶ。
- AMI は EC2 Image Builder で作るか、自分で作った AMI を使う。
- runner は 1 つのジョブを動かして消える (ephemeral)。

- ほかに、取り残しを片付ける reaper、Spot の中断で失敗したジョブの自動の再実行、CloudWatch のアラームと SNS のトピック、コスト配分タグがある。
- 1 つのスタックが 1 つの repository を受け持つ。organization の runner にはまだ対応していない。

## セキュリティ: public の repository に使わない

**この runner を public の repository に登録しない。** だれでも fork から PR を出して、その中で `runs-on` を書けるので、その人のコードが自分の AWS アカウントの上で動く (EC2 なら root と Docker を使え、外への通信もできる)。

- runner は private の repository だけに使う。
- repository の設定 (Settings → Actions → General) で、fork の PR から来た workflow を動かす前に承認を求める設定を、外部のすべての contributor に対して有効にする。
- webhook は config に書いた repository (`repos` なら一覧の repository) のジョブだけを扱う。GitHub App もその repository だけにインストールする。

## 前提

- Node.js 24 以上
- AWS アカウントとその認証情報 (以下の例では AWS CLI の profile: `--profile <profile>`)
- AWS CLI v2 (`spot-runner create-github-app` と、この README のコマンドで使う)
- 自分の CDK app に `aws-cdk-lib` 2.224.0 以上と `constructs` 10 (peer dependencies)。esbuild と Docker は要らない (Lambda はまとめた形でパッケージに入っている)
- deploy するアカウントとリージョンで `cdk bootstrap` 済み (下で流す)

## はじめかた

### 1. インストール

CDK の app (TypeScript) を作り、パッケージを入れる。

```bash
mkdir my-runner && cd my-runner
npx cdk init app --language typescript
npm install spot-runner
```

#### npm に出す前に入れる

この repository の clone で tarball を作る (`npm pack` で `spot-runner-<版>.tgz` ができる)。

```bash
npm ci
npm run build
npm pack
```

それを自分の app に入れる。

```bash
npm install <path-to-clone>/spot-runner-<版>.tgz
```

### 2. app を書く

`cdk init` が作った `bin/my-runner.ts` を次の内容に置き換え、`github.owner` と `github.repo` を自分の repository にする (スタックの名前とリージョンも好みで)。`cdk init` が作った `lib/` のスタックと `test/` のテストは消してよい。

```ts
#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { RunnerStack } from 'spot-runner';

const app = new App();
new RunnerStack(app, 'MyRunner', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'us-west-2' },
  config: {
    github: { owner: 'my-org', repo: 'my-repo' }, // runner を登録する repository
  },
});
```

必ず書くのは `github` だけ。スタックの名前 (`MyRunner`) は、`projectName` を書かなければ、ラベルとタグに使う `projectName` にもなる。リージョンはスタックの `env.region` を使う。ほかの項目は [設定](#設定) を見る。

synth が通ることを確かめる (この例では AWS の認証情報は要らない)。

```bash
npx cdk synth
```

### 3. deploy する

```bash
npx cdk bootstrap --profile <profile>
npx cdk deploy --profile <profile>
```

最初の deploy は AMI を作るので 20〜30 分長くかかる。

### 4. GitHub App を作る

deploy したあと、パッケージのコマンドでスタックの GitHub App を作る。App はスタックごとに 1 つ作る (webhook の URL がスタックごとに違う)。

```bash
npx spot-runner create-github-app --profile <profile> --stack MyRunner --region us-west-2
```

`--stack` はスタックの名前、`--region` はスタックの `env.region` (`npx spot-runner --help` でコマンドの一覧が出る)。コマンドは次の順に進む。

1. スタックの出力から webhook の URL、secret の名前、repository、`projectName` を読む
2. ブラウザで GitHub の App の作成画面を開く。`github.owner` が個人のアカウントならそのアカウントで、organization ならその organization の owner (か GitHub App manager) でログインした状態で、名前を確かめて **Create GitHub App** を押す
   - 権限は **Administration: Read and write** (runner の登録と削除) と **Actions: Read and write** (`workflow_job` の受信、ジョブの状態の確認、Spot の中断で失敗したジョブの再実行)
   - 受け取るイベントは **Workflow job** だけ。App は private
3. App ID と秘密鍵を secret `<projectName>-github-app` に入れる (ファイルにもログにも出さない)
4. App の webhook secret を `<projectName>-github-webhook` の値にそろえ、content type を JSON にする
5. インストールの画面を開く。**Only select repositories** で repository (`repos` なら一覧の全部) を選んで **Install** を押す。全部にインストールされるまでコマンドは待つ

secret に App ID と秘密鍵が入っていれば 2 と 3 を飛ばすので、途中で止まっても同じコマンドを流し直せばよい。新しい App で作り直すときは、GitHub で App を消してから、secret を `{"appId":"","privateKey":""}` にする。

Lambda は secret を最長 5 分キャッシュする。手で App を作るときは [GitHub App を手で作る](#github-app-を手で作る) を見る。

### 5. workflow で使う

```yaml
jobs:
  build:
    runs-on: [self-hosted, MyRunner-ec2-ubuntu]
```

[ラベルとサイズ](#ラベルとサイズ) を見る。

## 設定

### RunnerConfig

`github` のほかは、どれも省略できる。不正な値は、synth のときにエラーの一覧になる。

| 項目 | 既定 | 説明 |
|---|---|---|
| `github` | (必須) | `{ owner, repo }`: runner を登録する repository。同じ owner の複数の repository なら `{ owner, repos: [...] }` ([複数の repository で使う](#複数の-repository-で使う-githubrepos))。`repo` も `repos` も書かないと organization の runner の意味になるが、まだ対応していない (synth が失敗する) |
| `projectName` | スタックの名前 | `runs-on` のラベル、リソースの名前 (secret、SNS のトピック、Image Builder)、コスト配分タグに使う。英数字とハイフンで、先頭は英字、末尾はハイフン不可、32 文字以内。省略したときは、スタックの名前がこの規則に合う必要がある。同じアカウント・リージョンのスタックごとに違う値にする |
| `architecture` | `arm64` | `arm64` か `x86_64`。既定の `arm64` (Graviton) は、同じ vCPU の数なら x86_64 より時間単価が安い。ただし、ジョブでビルドした Docker イメージも arm64 になり、x86_64 専用のツールや action は動かない。それが要るジョブがあれば `x86_64` を書く。`ec2InstanceFamilies`、`ami`、`parentImage` を書くときは、それに合わせて `architecture` も書く (省略すると synth がエラーになる) |
| `sizes` | `['large']` | ラベルで選べるサイズ。`large`、`xlarge`、`2xlarge`。`large` は必ず入れる (サイズを付けないラベルが large) |
| `availabilityZones` | リージョンの先頭の 2 つの AZ | runner を置く、`env.region` の AZ をちょうど 2 つ。例 `['us-west-2a', 'us-west-2d']`。`env.region` が要る。props の `vpc` と一緒には書けない |
| `ec2Images` | `['ubuntu']` | ec2 の runner の AMI。[EC2 の AMI](#ec2-の-ami) を見る |
| `ec2InstanceFamilies` | `architecture` による (下) | ec2 の runner のインスタンスタイプのファミリーを、優先する順に、サイズを付けずに並べる (`c7g.large` ではなく `c7g`)。[インスタンスタイプと Spot](#インスタンスタイプと-spot) を見る |
| `spot` | `true` | `true`: 先に Spot で起動し、だめならオンデマンドで起動する。Spot の中断で失敗したジョブは再実行する。`false`: いつもオンデマンド (再実行の仕組みも作らない)。`true` から `false` にする前に、Spot の runner が動いていないことと、再実行の待ち合わせが無いことを確かめる。deploy で再実行の仕組みが消え、そのジョブは再実行されない |

`ec2InstanceFamilies` の既定。

| `architecture` | ファミリー (この順) |
|---|---|
| `arm64` | `c9g`、`c8g`、`c7g`、`m9g`、`m8g`、`m7g`、`r9g`、`r8g`、`r7g` |
| `x86_64` | `c8i`、`c7i`、`m8i`、`m7i` |

リージョンは config の項目ではない。スタックの `env.region` を書く (`region` のある config は synth が失敗する)。`providers` は廃止した (runner はいつも EC2)。`providers` のある config も synth が失敗する。

すべての項目を書いた config。

```ts
new RunnerStack(app, 'MyRunner', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'us-west-2' },
  config: {
    github: { owner: 'my-org', repo: 'my-repo' },
    projectName: 'MyRunner',
    architecture: 'arm64',
    sizes: ['large', 'xlarge', '2xlarge'],
    availabilityZones: ['us-west-2a', 'us-west-2d'],
    ec2Images: ['ubuntu', 'al2023', { name: 'ubuntu-php85', os: 'ubuntu', php: '8.5' }],
    ec2InstanceFamilies: ['c8g', 'c7g', 'm8g', 'm7g'],
    spot: true,
  },
});
```

### 複数の repository で使う (github.repos)

同じ owner (個人のアカウントか organization) の複数の repository で、1 つのスタックと 1 つの GitHub App を使える。

```ts
config: {
  github: { owner: 'my-user', repos: ['repo-a', 'repo-b'] },
},
```

- runner はジョブの repository に登録する。repository に登録した runner はその repository のジョブしか取らないので、ほかの repository のジョブを取り合わない。
- `runs-on` のラベル、AMI、サイズ、`spot` などの設定は、どの repository でも同じ。repository ごとに変えるならスタックを分ける。
- 一覧の repository の runner は、同じ instance role、security group、VPC を使う。ジョブの間の分離 (ジョブの前に IMDS を止めるなど) は repository をまたいでも同じだが、信頼の度合いが違う repository (触れる人が違うものなど) はスタックを分ける。
- 書ける repository は 20 個まで。名前は大文字と小文字を区別せずに比べ、重なりはエラーになる。
- GitHub App は一覧の repository 全部にインストールする。`create-github-app` は全部に入るまで待つ。App を入れただけの、一覧に無い repository のジョブでは起動しない。
- repository を足すときは、先に App のインストールの設定 (GitHub の Settings → Applications → Installed GitHub Apps の Configure) でその repository を足し、それから `repos` に足して deploy し直す。`npx spot-runner create-github-app` を流し直すと、全部の repository に入っているかを確かめる。App が入っていない repository が一覧にあると、reaper はその repository の runner を読めず、その repository の片付けを飛ばして失敗する (`ReaperErrorsAlarm`)。ほかの repository の片付けは続く。
- repository を外すときは、その repository の run が全部終わってから、`repos` から外して deploy し直し、App のインストールの設定でその repository を外す。外したあとは、その repository の instance を reaper が止めない (ジョブを終えれば自分で止まり、止まれなかったものも起動から 7 時間を過ぎれば reaper が止める)。deploy の前に始まっていた起動は、runner がジョブを取れるよう接続の期限 (7 分) まで待ってから、起動し直さずに終わる。Spot の中断の再実行の待ち合わせは、GitHub を呼ばずに終わる。
- runner の instance と root volume には、ジョブの repository のタグ (`GitHubRepository=<owner>/<repo>`) が付く。費用を repository ごとに見るには [コスト配分タグ](#コスト配分タグ) を見る。
- `repo` から `repos` に替えるときは、`repo` に書いていた repository を `repos` の 1 つ目にする。前の版の実行 (deploy の途中に動いているもの) は 1 つ目の repository に向くので、1 つ目を替えると、そのとき起動中の runner が取り残され、ジョブが queue に残ることがある (そのジョブを run し直す)。

### スタックの props: vpc と vpcSubnets

`RunnerStack` は `config` のほかに 2 つの props を受け取る。

| props | 既定 | 説明 |
|---|---|---|
| `vpc` | 新しい VPC | 既存の VPC (`IVpc`)、またはスタックの中で import する関数 `(scope) => IVpc`。書かないと、2 つの AZ に public subnet だけを持つ VPC を作る (NAT Gateway は作らない) |
| `vpcSubnets` | `vpc` に private subnet があればそれ、無ければ public subnet を AZ ごとに 1 つ | runner (と AMI を作る instance) を置く subnet。`vpc` を書いたときだけ |

[既存の VPC を使う](#既存の-vpc-を使う) を見る。

### スタックの名前や projectName を変える

スタックの名前を変えると、新しいスタックとして作られる。古いスタックは残るので、その名前で消す (`aws cloudformation delete-stack --stack-name <old-stack-name> --region <region> --profile <profile>`)。`projectName` を省略していれば、新しいスタックの `projectName` も変わる。

`projectName` を変える (書くか、スタックの名前を変える) と、ラベルのほかにも変わるものがある。多くの名前を `projectName` から作るため。deploy の前に workflow を止め、runner が動いていないことを確かめる。

- ラベルが変わる。workflow を書き換える。
- secret `<projectName>-github-app` と `<projectName>-github-webhook` が作り直しになり、古い secret は消える。新しい App の secret は空で、webhook secret は新しい値になるので、GitHub App を設定し直すまで webhook はすべて断られる。次のどちらかにする。
  - 古い App を使い続ける: App ID と秘密鍵を新しい secret に入れる ([GitHub App を手で作る](#github-app-を手で作る) の 5。古い鍵は古い secret と一緒に消えるので、App の設定ページで新しい鍵を作る)。そのあと `npx spot-runner create-github-app` を流して、webhook secret を新しいスタックにそろえる。
  - 新しい App を作る: `npx spot-runner create-github-app` を流し (secret が空なので新しい App を作る)、古い App は GitHub で消す。App の名前は GitHub 全体で一意なので、新しい名前が古い App と同じになるときは、先に古い App を消すか、作成画面で名前を変える。
- SNS のトピック `<projectName>-alarms` が作り直しになる。購読を登録し直す。
- Image Builder のリソースが作り直しになるので、ec2 の AMI をもう一度作る (deploy が長くなる)。古い名前の AMI、スナップショット、SSM パラメータは残る。手で消す ([AMI を消す](#ami-を消す))。
- コスト配分タグのキー `<projectName>-RunnerProvider` が変わる。新しいキーを有効にする。

同じアカウント・リージョンの 2 つのスタックで、同じ `projectName` は使えない (上の名前が重なる)。スタックの名前を変えてラベルを保つには、先に古いスタックを消してから、`projectName` に古い値を書いた新しいスタックを deploy し、上のとおり GitHub App を設定し直す。その間は runner が使えない。古いスタックの secret が削除の予定のまま残っていると、同じ名前で deploy が失敗する。先に `aws secretsmanager delete-secret --secret-id <projectName>-github-app --force-delete-without-recovery --region <region> --profile <profile>` で消す (`<projectName>-github-webhook` も同じ)。

## ラベルとサイズ

`runs-on` がちょうど `[self-hosted, <projectName>-<種類>[-<サイズ>]]` のジョブだけに runner を起動する (大文字と小文字は区別しない)。

- `<種類>` は、`ec2Images` の項目ごとの `ec2-<AMI の名前>` (例 `ec2-ubuntu`、`ec2-al2023`)
- ほかのラベル (`linux` など) を足したジョブは対象外。ラベルの多いジョブのために起動した runner が、ラベルの少ないジョブを取り、元のジョブが取り残されるのを防ぐため
- runner の名前 `<projectName>-<種類>[-<サイズ>]-<job id>-<attempt>` はこのスタックが予約している (reaper が消す)。ほかの runner には使わない

### runner のサイズ

ラベルの末尾にサイズを付ける。付けなければ large。使えるのは `sizes` に書いたサイズだけで、ほかのサイズのジョブには runner を起動せず、queued のまま残る。

```yaml
jobs:
  test:
    runs-on: [self-hosted, MyRunner-ec2-ubuntu-xlarge]
  heavy:
    runs-on: [self-hosted, MyRunner-ec2-al2023-2xlarge]
```

| サイズ | インスタンスタイプ |
|---|---|
| `large` (付けないときも) | `<ファミリー>.large` (2 vCPU) |
| `xlarge` | `<ファミリー>.xlarge` (4 vCPU) |
| `2xlarge` | `<ファミリー>.2xlarge` (8 vCPU) |

- サイズを別のラベル (`[self-hosted, MyRunner-ec2-ubuntu, xlarge]`) にしない。上と同じ理由で対象外になる。
- メモリは、起動したファミリーで決まる。c 系は 1 vCPU あたり 2 GB、m 系は 4 GB、r 系は 8 GB。既定のファミリーでは、ふつうは c 系になる。ジョブのメモリが足りなければサイズを上げる。
- `MyRunner-ec2-ubuntu` と `MyRunner-ec2-ubuntu-large` はどちらも large だが、別のラベル。
- `sizes` からサイズを外す前に、workflow からそのサイズのラベルを消す。deploy の途中に来たそのサイズのジョブは、起動に失敗する。
- 大きいサイズは vCPU の上限に早く当たる。Spot の上限に当たるとオンデマンドで起動し、オンデマンドの上限にも当たると、ジョブは runner の無いまま取り残される。大きいサイズを使う前に、自分のアカウントとリージョンの上限を確かめる (1 つ目が EC2 の Spot、2 つ目が EC2 のオンデマンドで、どちらも標準のインスタンス)。
  ```bash
  aws service-quotas get-service-quota --service-code ec2 --quota-code L-34B43A08 --region <region> --profile <profile>
  aws service-quotas get-service-quota --service-code ec2 --quota-code L-1216C47A --region <region> --profile <profile>
  ```

## runner

- ジョブから instance role は使えない (runner がジョブを動かす前に、そこへの道を止める)。AWS を使うジョブは OIDC でロールを引き受ける。
- 起動を頼んだあと、runner が GitHub に接続するまで 7 分ほど待つ。接続しなければ、登録を消して、新しい登録でもう 1 回起動する。それでもだめなら実行を失敗させる。
- ジョブが来ないまま 30 分たった runner は自分で止まる (ジョブがキャンセルされた、別の runner に取られた、など)。
- webhook が再配信されても、runner を二重に起動しない (実行の名前をジョブと attempt ごとに固定している)。失敗した起動をやり直すときは、GitHub App の Advanced → Recent Deliveries から webhook を再配信するか、workflow を Re-run する。
- Spot の instance が中断されると、そのジョブは失敗し、自動で再実行する ([Spot の中断で失敗したジョブの再実行](#spot-の中断で失敗したジョブの再実行))。
- 1 ジョブに 1 台の instance。ジョブが終わると shutdown して terminate される。どこかで失敗したときも止まる。起動から 7 時間で必ず止まるので、それより長いジョブは動かせない。
- root volume はサイズによらず 30 GB の gp3 で、暗号化する。アカウントの既定の EBS 暗号化キーを customer managed key にしている場合は、state machine の role にそのキーを使う権限 (`kms:CreateGrant` など) を足す。
- ジョブから `sudo`、Docker、git、AWS CLI を使える。libatomic (Node.js の一部のビルド、たとえば pnpm の単体版が要る) も入れてある。GitHub-hosted runner にあるほかのツール (Node.js や Python の各版など) は入っていないので、`actions/setup-node` などで入れる。
- パッケージの一覧は AMI を作ったとき (最長 1 週間前) のものなので、GitHub-hosted runner と同じく、`apt-get install` の前に `sudo apt-get update` する。Amazon Linux 2023 では `dnf` を使う。
- ジョブが queued になってから始まるまで 1 分ほどかかる (instance と OS の起動)。
- runner は user data から systemd の unit `github-runner.service` として起動し、user data (cloud-init) は runner が終わるまで待つ。ジョブの中で `cloud-init status --wait` や `systemctl is-system-running --wait` を使うと終わらない。
- instance と volume には `Project=<projectName>` と `<projectName>-RunnerProvider=ec2` のタグを付ける。

## EC2 の AMI

### スタックが作る AMI (ec2Images)

`ec2Images` の項目 1 つが、AMI 1 つとラベル 1 つ (`<projectName>-ec2-<名前>`) になる。短い形は OS の名前だけを書く。

```ts
ec2Images: ['ubuntu', 'al2023'],
```

- `ubuntu`: Ubuntu 24.04
- `al2023`: Amazon Linux 2023

詳しい形。

```ts
ec2Images: [
  'ubuntu',
  { name: 'ubuntu-php85', os: 'ubuntu', php: '8.5' },
  // スクリプトのファイルが無いと synth が失敗する
  { name: 'tools', os: 'al2023', installScript: 'install-tools.sh', testScript: 'test-tools.sh' },
],
```

| 項目 | 説明 |
|---|---|
| `name` | AMI の名前。ラベルに使う。英小文字・数字・単独のハイフンで 32 文字以内。ハイフンで区切った中に `ec2` や `fargate` を入れられず、末尾をサイズ (`-large` など) にできない |
| `os` | `ubuntu` か `al2023`。`parentImage` を書いたときは、そのイメージの OS |
| `php` | PHP の版 (`8.5` など。Ubuntu だけ)。`shivammathur/setup-php` が self-hosted runner で入れるのと同じ形 (`shivammathur/php-builder`) で入れ、composer と setup-php が前提にするパッケージも入れる。setup-php は入っている PHP を見つけて入れ直さない。拡張はすべては有効になっていないので、使う拡張は setup-php の `extensions:` に書く。php-fpm は止めてある (使うジョブは `sudo systemctl start php8.5-fpm` する) |
| `installScript` | runner (と PHP) を入れたあとに root で動かす bash スクリプトのファイル。`bash -eo pipefail` で動かす。相対パスは cdk を動かすディレクトリ (自分の app の `cdk.json` があるディレクトリ) から見る。中身は CloudFormation のテンプレートに残るので、秘密を書かない |
| `testScript` | AMI の確認 (新しい AMI から起動した instance で動かす) に足す bash スクリプトのファイル。失敗するとその AMI を使わない |
| `parentImage` | 元にするイメージ。書かなければ AWS 公式の Ubuntu 24.04 / Amazon Linux 2023 の最新版。AMI の ID、Image Builder のイメージの ARN、`ssm:<パラメータ名>` (`/imagebuilder/` か `/aws/service/` の下だけ) を書く。`architecture` と `os` に合わせる (synth では確かめられない)。root のデバイス名は `/dev/sda1` (ubuntu) か `/dev/xvda` (al2023) で、30 GB 以下にする |
| `ami` | 自分で作った AMI をそのまま使う。[自分で作った AMI を使う](#自分で作った-ami-を使う-ami) を見る |

どの AMI にも runner、Docker、git、AWS CLI、libatomic が入る。AMI は Image Builder の component 1 つで作り、component は 16000 バイトまで。`installScript` と `testScript` でそれを超えると synth が失敗する。PHP を入れた Ubuntu の AMI では、2 つのスクリプトに使える残りは約 2.8 KB。大きいファイルはスクリプトの中でダウンロードする。

### 作り直し

- **deploy のとき**: AMI のインストールの処理、スクリプト、固定した版、`architecture` が変わると作り直す。AMI は並べて作り、deploy が 20〜30 分長くなる。
- **週 1 回**: OS のセキュリティ更新を取り込むため、Image Builder の pipeline (`<projectName>-runner-<名前>`) が毎週土曜 18:00 (UTC) に作り直す。
- 今すぐ作り直すときは `aws imagebuilder start-image-pipeline-execution --image-pipeline-arn <pipeline-arn> --region <region> --profile <profile>`。
- AMI の ID は SSM パラメータ `/imagebuilder/<projectName>/runner/<名前>` に書く。launch template は起動のたびにこれを読むので、新しい AMI は次の runner から使われる。
- AMI を使う前に、Image Builder がその AMI から instance を起動し、runner、Docker、AWS CLI を確かめる。
- AMI ができるたびに、パラメータの AMI と新しい 2 つを残して、古い AMI とスナップショットを消す。
- 週 1 回の作り直しが失敗しても、パラメータは前の AMI のままで、runner は動く。`Ec2RunnerImagesFailedAlarm` が鳴る。作るときのログは CloudWatch Logs の `/aws/imagebuilder/<projectName>-runner-<名前>` (1 か月で消える)。
- パラメータは Image Builder が CloudFormation の外で書く。AMI を作り直した deploy がそのあと失敗してロールバックしても、パラメータは新しい AMI を指したまま残る (新しい AMI は確認を通っているので runner は動く)。戻すときは、`aws ec2 describe-images --owners self --filters Name=tag:<projectName>-RunnerImage,Values=<名前> --region <region> --profile <profile>` で前の AMI を探し、`aws ssm put-parameter --name /imagebuilder/<projectName>/runner/<名前> --type String --data-type aws:ec2:image --overwrite --value <ami-id> --region <region> --profile <profile>` で書き戻す。
- AMI を作る instance は、1 つ目の runner の subnet に置く。その AZ に容量が無いと deploy が失敗するので、少し待ってからやり直す。
- AMI を作る instance のタイプは 7 世代以前で、変えられない。arm64 は `m7g`、`m6g`、`c7g`、`c6g`、`r7g` (`.large`)、x86_64 は `m7i`、`m6i`、`c7i`、`c6i`、`m5` (`.large`)。

### AMI を消す

`ec2Images` から項目を外しても、その AMI、スナップショット、SSM パラメータは消さ**ない** (deploy の途中で消すと、ロールバックできなくなる)。スタックを消しても消えない。deploy のあとに手で消す (`projectName` と AMI の名前を入れる)。

```bash
aws ec2 describe-images --owners self --filters Name=tag:<projectName>-RunnerImage,Values=<名前> \
  --query 'Images[].ImageId' --output text --region <region> --profile <profile> |
  xargs -r -n 1 aws ec2 deregister-image --delete-associated-snapshots --region <region> --profile <profile> --image-id
aws ssm delete-parameter --name /imagebuilder/<projectName>/runner/<名前> --region <region> --profile <profile>
```

スタックを消したあとは、`Name=tag:<projectName>-RunnerImage,Values=<名前>` の代わりに `Name=tag-key,Values=<projectName>-RunnerImage` で、すべての AMI を探す。パラメータも 1 つずつ消す。

### 自分で作った AMI を使う (ami)

```ts
architecture: 'x86_64',
ec2Images: [
  'ubuntu',
  { name: 'custom', os: 'ubuntu', ami: 'ami-0123456789abcdef0' },
  { name: 'custom-latest', os: 'al2023', ami: 'ssm:/my-org/runner/al2023' },
],
```

- `ami` は AMI の ID か `ssm:<パラメータ名>` (AMI の ID を入れた、このアカウントのパラメータ。起動のたびに読む)。階層のある名前は `/` で始める。`aws` か `ssm` で始まる名前と ARN は書けない。パラメータは deploy の前に、データ型 `aws:ec2:image` で作っておく。
- この AMI は作らない (pipeline も、週 1 回の作り直しも、片付けも無い)。`php`、`installScript`、`testScript`、`parentImage` は一緒に書けない。作る AMI と自分の AMI は混ぜてよい。
- `os` で runner の root のデバイス名が決まる。ubuntu は `/dev/sda1`、al2023 は `/dev/xvda`。
- AMI の CPU に合わせて `architecture` を書く (`ami` を書くと省略できない)。

AMI に要るもの。

- `runner` ユーザーと、`/home/runner` に展開して `runner` で動かせる runner (`sudo -u runner /home/runner/bin/Runner.Listener --version`)
- `runner` ユーザーが使える Docker の daemon
- コマンド `aws`、`docker`、`sudo`、`pgrep`、`timeout`、`systemctl`、`systemd-run` (systemd 243 以上)、`shutdown`、`curl` 7.71 以上
- IMDS に届くこと
- `/usr/local/bin` に書けること (見張りの `runner-supervise` を起動のたびにそこへ書くので、AMI に入れなくてよい)
- cloud-init (最初の起動で user data を root で動かす)。無いと何も動かず、instance は reaper が消すまで残る
- `os` に合う root のデバイス名

足りないものがあると、instance は足りないものをコンソール出力に書いて止まる。orchestrator からは「runner が接続しなかった」(約 7 分、2 回) としか見えない。コンソール出力を読む。

```bash
aws ec2 get-console-output --instance-id <instance-id> --latest --output text --region <region> --profile <profile>
```

起動のときに確かめられず、起動そのもの (`CreateFleet`) が失敗するものもある。理由は Step Functions の実行履歴にだけ出る。architecture の違う AMI、30 GB を超える root のスナップショット、自分の KMS キーで暗号化した AMI (role にキーの権限が無い。実際の AWS では確かめていない)。

- このスタックが作った AMI の ID を `ami` に書かない。古い AMI の片付けで消える。
- SSM パラメータに書ける人は、runner の AMI を差し替えられる。書き込みの権限を絞る。
- AMI の中の runner の版を新しく保つのは使う人の仕事 ([runner の版の追従](#runner-の版の追従))。
- AMI に要るものには版が無い。ライブラリの更新で、古い AMI が runner として起動しなくなることがある。その変更は semver の major の版で出す。
- 自分の AMI を使う形は、まだ実際の AWS で確かめていない。

## インスタンスタイプと Spot

ec2 の runner は、`ec2InstanceFamilies` のファミリーにジョブのサイズ (`.large` など) を付けたタイプで起動する。

- Spot は `capacity-optimized-prioritized`。空き容量の多い候補に絞ってから、並べた順で選ぶ。順番は努力目標で、値段は見ない。
- オンデマンド (Spot がだめだったとき、または `spot: false`) は `prioritized`。並べた順のまま試す。
- `spot` が `true` のときにオンデマンドで起動すると、カスタムメトリクス `SelfHostedRunner` / `OnDemandLaunches` に 1 を送り、`Ec2RunnerOnDemandAlarm` が鳴る。`spot: false` では数えない。
- 起動したタイプは、Step Functions の実行履歴の `RunEc2Spot` / `RunEc2OnDemand` の出力で分かる。
- `architecture` に合い、`sizes` のすべてのサイズ (`large` は必ず) があるファミリーを書く。合わないファミリーも synth は通り、起動のときに失敗する。
- 候補が多いほど Spot で起動しやすい。

### リージョンにインスタンスタイプがあるか確かめる

新しい世代は、リージョンや AZ によって無いことがある。別のリージョンに deploy する前に、runner が使う 2 つの AZ (`availabilityZones`、`vpcSubnets` の AZ、またはリージョンの先頭の 2 つ) に候補があるかを確かめる。既定の arm64 のファミリーと `large` の例。

```bash
aws ec2 describe-instance-type-offerings --region <region> --profile <profile> --location-type availability-zone \
  --filters Name=instance-type,Values=c9g.large,c8g.large,c7g.large,m9g.large,m8g.large,m7g.large,r9g.large,r8g.large,r7g.large \
  --query 'InstanceTypeOfferings[].[Location,InstanceType]' --output text
```

x86_64 は `Values=c8i.large,c7i.large,m8i.large,m7i.large` にする。`sizes` のほかのサイズは `.xlarge`、`.2xlarge` に替えて流す。候補の一部が無いときは、起動が無いものを飛ばし、残りの候補から選ぶ。候補が 1 つも無いと起動に失敗するので、そのときは `ec2InstanceFamilies` にそのリージョンにあるファミリーを書く。

AMI を作る instance のタイプ ([作り直し](#作り直し)) も、1 つ目の runner の subnet の AZ にある必要がある。

Spot の値段は AZ で違う。`availabilityZones` を選ぶために AZ を比べるには次を流す。

```bash
aws ec2 describe-spot-price-history --region <region> --profile <profile> --instance-types c8g.large \
  --product-descriptions Linux/UNIX --start-time <YYYY-MM-DD> \
  --query 'SpotPriceHistory[].[Timestamp,AvailabilityZone,SpotPrice]' --output text
```

`<YYYY-MM-DD>` は 90 日前までの日付。AZ の名前がどの物理的な AZ を指すかはアカウントごとに違うので、自分のアカウントで確かめる。

`availabilityZones` を変えると、その位置の subnet を作り直す。古い subnet にネットワークインターフェイス (instance) が残っていると消せない。そのとき deploy は成功するが、古い subnet はスタックから外れて VPC に残る (あとで VPC を消せなくなる)。AZ を変える前に workflow を止め、runner が動いていないことを確かめる。

## 既存の VPC を使う

```ts
import * as ec2 from 'aws-cdk-lib/aws-ec2';

new RunnerStack(app, 'MyRunner', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'us-west-2' },
  config: { github: { owner: 'my-org', repo: 'my-repo' } },
  vpc: (scope) =>
    ec2.Vpc.fromVpcAttributes(scope, 'Vpc', {
      vpcId: 'vpc-0123456789abcdef0',
      availabilityZones: ['us-west-2a', 'us-west-2b'],
      privateSubnetIds: ['subnet-0123456789abcdef0', 'subnet-0123456789abcdef1'],
      privateSubnetRouteTableIds: ['rtb-0123456789abcdef0', 'rtb-0123456789abcdef1'],
    }),
});
```

- ほかのスタックの VPC をそのまま渡すか、このスタックの中で import する関数で渡す。`Vpc.fromVpcAttributes` は synth に AWS の認証情報が要らない。`Vpc.fromLookup` はスタックの `env` (account と region) と、synth のときの認証情報が要る。
- runner は GitHub、AWS の API、パッケージの取得先に出られる必要がある。NAT のある private subnet か、public subnet を使う。外に出られない subnet では、runner が GitHub に接続できない (synth では確かめられない)。
- public subnet では runner に public IP を付ける。AMI を作る instance は、subnet が public IPv4 アドレスを自動で割り当てる設定のときだけ public IP が付くので、その設定を on にする (または NAT のある private subnet を使う)。スタックはこれを `spot-runner:imageBuildPublicIp` で警告し、deploy では AMI を作る前にその設定を確かめる。off なら、deploy は数分で理由を書いたエラーになる。確かめ直すのは、別の subnet に替えたときと AMI を作り直すとき。同じ参照のまま中身だけが変わったとき (`CfnParameter` の値や、export が指す subnet) は確かめ直さないので、週 1 回の作り直しが失敗することがある。
- isolated subnet は、明示して選んだときだけ使い、`spot-runner:isolatedSubnets` の警告を出す (NAT instance などの外への経路が要る)。
- 確かめた警告を消すには、スタックを作ったあとに acknowledge する。
  ```ts
  import { Annotations } from 'aws-cdk-lib';

  const stack = new RunnerStack(app, 'MyRunner', { /* ... */ });
  Annotations.of(stack).acknowledgeWarning('spot-runner:imageBuildPublicIp', 'The public subnets auto-assign public IPs');
  ```
- 同じ AZ の subnet は 1 つだけ選ぶ (EC2 Fleet は同じ AZ の別の subnet をまたいで起動できない)。public と private を混ぜない。
- VPC が持っていない subnet を `vpcSubnets.subnets` に 2 つ以上渡すときは、`Subnet.fromSubnetAttributes` で `availabilityZone` も書いて import する (同じ AZ かを確かめるため)。
- runner の security group は、外からの通信を全部断り、外への通信を全部通す。ジョブのコードは、VPC の中の、runner からの通信を受け付けるリソースに届く。届かせたくないものは VPC の側 (相手の security group や NACL) で断る。
- `availabilityZones` は `vpc` と一緒に書けない。AZ は `vpcSubnets` で選ぶ。

## runner の版の追従

- runner、AWS CLI、composer、php-builder の版とハッシュは、パッケージの中 (`lib/providers/runner-versions.ts`) に固定してある。config で上書きはできない。
- この repository の週 1 回の workflow が PR で版を上げ、パッケージの新しい版として出る。
- 追従するには、パッケージの版を上げて (`npm install spot-runner@latest`) deploy し直す (`npx cdk deploy --profile <profile>`)。版が変わると、次の deploy で AMI を作り直す (時間がかかる)。
- GitHub は古い runner を受け付けなくなるので、長く版を上げないと runner が動かなくなる。定期的に上げる。
- 自分の AMI (`ami`) では、AMI の中の runner は自分で新しく保つ。

## Spot の中断で失敗したジョブの再実行

このスタックの Spot の instance に中断の予告が来たときに、Step Functions がジョブを待ち合わせる (`spot: true` のとき。既定)。

1. 3 分待ってから、中断された runner が動かしていたジョブを探す。
2. workflow の run が終わるまで 1 分ごとに確かめる (最長 24 時間)。GitHub は run が終わってからしか再実行を受け付けない。
3. ジョブが `failure` か `cancelled` で終わっていれば、run の失敗したジョブを再実行する (**Re-run failed jobs** と同じ。それに依存するジョブや、ほかの理由で失敗したジョブも走り直す)。失敗したジョブが無い (cancelled だけ) ときは、cancelled のジョブが中断されたものだけならそのジョブを、ほかにもあれば run の全部のジョブを再実行する (成功したジョブも走り直すので、deploy などの冪等でないジョブに気をつける)。

次のときは再実行しない。

- ジョブを取る前に中断された runner と、中断の前に終わっていたジョブ
- run やジョブが消えたとき
- run がもう再実行されたとき (ほかの中断や、手での Re-run)
- run が 3 回目の実行まで来ていたとき
- 同じ workflow・branch・イベントに、別のコミットの新しい run があるとき

GitHub のエラーでは待ち合わせを終わらせず、次の回にやり直し、`SpotRerunFailedAlarm` が鳴る。再実行には GitHub App の **Actions: Read and write** が要る。Actions が Read-only の App は、App の設定 (Permissions & events) で変えてから、installation の設定で新しい権限を承認する。それまで再実行は失敗する。

## 片付けとアラーム

10 分ごとに reaper の Lambda が次のものを片付ける。ジョブを実行中の runner (とその instance) と、起動中 (JIT config の secret がある) の runner には触らない。

- `<projectName>-<種類>[-<サイズ>]-<job id>-<attempt>` という名前の runner の登録で、instance が無くジョブが終わって 10 分たったもの、ジョブが消えたもの、ジョブが始まらないまま 1 時間たったもの
- GitHub に runner の登録が無い EC2 の instance (起動から 15 分たったもの)、ジョブを取らないまま 45 分たったもの。ジョブを実行中のものは何時間たっても止めない。止めるのは `<projectName>-RunnerProvider=ec2` と `RunnerName` の両方のタグが付いた instance だけなので、この 2 つのタグをほかの instance に付けない
- 1 時間より古い JIT config の secret

App ID と秘密鍵を secret に入れるまでは、JIT config の secret の片付けだけをする。入れてから App をインストールするまでの間は、reaper が runner の一覧を読めず、`ReaperErrorsAlarm` が鳴ることがある。

### アラーム

CloudWatch のアラームを最大 7 つ作る。どれも、直近 30 分のうちに 1 回でも起きると ALARM になる。

| アラーム | 何が起きたか |
|---|---|
| `LaunchFailedAlarm` | runner の起動 (Step Functions の実行) が失敗した |
| `LaunchTimedOutAlarm` | runner の起動がタイムアウトした |
| `WebhookErrorsAlarm` | webhook の Lambda がエラーになった |
| `ReaperErrorsAlarm` | reaper の Lambda がエラーになった |
| `Ec2RunnerImagesFailedAlarm` | AMI を作るのに失敗した (主に週 1 回の pipeline)、または古い AMI を消すのに失敗した。スタックが AMI を作るときだけ |
| `SpotRerunFailedAlarm` | Spot の中断で失敗したジョブの再実行が失敗した。`spot: true` のときだけ |
| `Ec2RunnerOnDemandAlarm` | Spot で起動できず、オンデマンドで runner を起動した。ジョブは動くが Spot より高い。続くなら Spot の容量か vCPU の上限を見直す。`spot: true` のときだけ |

アラームの実際の名前は `<スタックの名前>-<上の名前を含む論理 ID>-<乱数>` になる。次で調べる。

```bash
aws cloudwatch describe-alarms --alarm-name-prefix MyRunner- --query 'MetricAlarms[].AlarmName' --region <region> --profile <profile>
```

### 通知

アラームは、ALARM になったときと OK に戻ったときに、SNS のトピック `<projectName>-alarms` (スタックの出力 `AlarmTopicArn`) に通知する。スタックは購読を作らないので、自分で登録する。たとえばメールなら次のとおり (届いた確認メールのリンクを押すと有効になる)。

```bash
TOPIC=$(aws cloudformation describe-stacks --stack-name MyRunner --region <region> --profile <profile> \
  --query "Stacks[0].Outputs[?OutputKey=='AlarmTopicArn'].OutputValue" --output text)
aws sns subscribe --topic-arn "$TOPIC" --protocol email --notification-endpoint you@example.com --region <region> --profile <profile>
```

Slack などに送るときは、Amazon Q Developer in chat applications でチャンネルを設定し、このトピックを選ぶ。

通知を試すには、アラームの状態を手で変える (次の評価で元の状態に戻る)。

```bash
aws cloudwatch set-alarm-state --alarm-name <alarm-name> --state-value ALARM --state-reason test --region <region> --profile <profile>
```

## コスト配分タグ

すべてのリソースに次のタグを付ける。実行時に起動する EC2 の instance と EBS の volume にも付ける。

| Key | Value |
|---|---|
| `Project` | `<projectName>` |
| `<projectName>-RunnerProvider` | `ec2` (runner と AMI) / `shared` (webhook などの共通部分) |

runner の instance と root volume には、ジョブの repository のタグも付ける。

| Key | Value |
|---|---|
| `GitHubRepository` | `<owner>/<repo>` |

Cost Explorer でタグごとに集計するには、コスト配分タグとして有効にする。

- AWS Organizations では、管理アカウントでしか有効にできない。
- タグのキーが請求データに出るまで、タグの付いたリソースを作ってから最長 24 時間かかる。それまでは `Tag keys not found` で失敗する。
- 集計されるのは有効にしたあとのコストだけ。それより前の分は Billing のコンソールから backfill を頼む。

`projectName` が `MyRunner` のとき、管理アカウントで流す (Cost Explorer の API は、スタックのリージョンによらず `us-east-1` にある)。

```bash
aws ce list-cost-allocation-tags --tag-keys Project MyRunner-RunnerProvider --region us-east-1 --profile <profile>
aws ce update-cost-allocation-tags-status --region us-east-1 --profile <profile> --cost-allocation-tags-status \
  TagKey=Project,Status=Active \
  TagKey=MyRunner-RunnerProvider,Status=Active
```

Cost Explorer で、フィルタに `Project = MyRunner`、グループ化に `MyRunner-RunnerProvider` タグを選ぶと、runner と共通部分のコストが分かれて見える。

repository ごとに見るには、`GitHubRepository` も有効にし (上の 2 つのコマンドの `--tag-keys` と `TagKey=` に足す)、グループ化に `GitHubRepository` タグを選ぶ。分かれるのは instance と root volume の分だけで、AMI と共通部分は分かれない。

## GitHub App を手で作る

`npx spot-runner create-github-app` を使わないときの手順。

1. webhook secret を取り出す
   ```bash
   aws secretsmanager get-secret-value --secret-id <projectName>-github-webhook --query SecretString --output text --region <region> --profile <profile>
   ```
2. GitHub App を作る。個人のアカウントは Settings → Developer settings → GitHub Apps → New GitHub App、organization は organization の Settings → Developer settings → GitHub Apps → New GitHub App
   - Webhook は Active。URL はスタックの出力の `WebhookUrl` (出力のキーは `OrchestratorWebhookUrl` で始まる)、Secret は 1 の値
   - Repository permissions は Administration: Read and write と Actions: Read and write
   - Subscribe to events は Workflow job
   - Where can this GitHub App be installed? は Only on this account
   - webhook の content type を選べるなら `application/json` にする (webhook の Lambda は JSON の body だけを読む)
3. App の設定ページ (General) で App ID を控える。同じページの **Private keys** で **Generate a private key** を押し、`.pem` のファイルをダウンロードする
4. App をスタックの repository (`repos` なら一覧の全部) にだけインストールする (Install App)
5. App ID と秘密鍵を `<projectName>-github-app` に入れる (ほかのスタックの secret に入れると、そのスタックが動かなくなる)。`jq` が要る
   ```bash
   aws secretsmanager put-secret-value --secret-id <projectName>-github-app --region <region> --profile <profile> --secret-string "$(
     jq -n --arg appId "$APP_ID" --rawfile privateKey "$PEM_FILE" '{appId: $appId, privateKey: $privateKey}')"
   ```
   先に `APP_ID` に App ID を、`PEM_FILE` にダウンロードした `.pem` のファイルのパスを入れておく (例 `APP_ID=123456 PEM_FILE=./my-app.private-key.pem`)。

5 のあとに `npx spot-runner create-github-app` を流すと、入れた App を使って、webhook secret と JSON の content type を設定し、インストールを確かめる。

## スタックを消す

1. workflow からラベルを消し、runner が動いていないことを確かめる。
2. スタックを消す: `npx cdk destroy --profile <profile>`。
3. AMI、スナップショット、SSM パラメータを手で消す ([AMI を消す](#ami-を消す))。週 1 回の pipeline が作った Image Builder の image の記録も残る (Image Builder → Images)。要らなければ消す。
4. GitHub で App を消す。

## 開発

この repository の clone で:

- `npm ci` のあと `npm test` (パッケージを `dist/` にビルドしてからテストを流す)
- `npm run cdk -- <コマンド>` は `examples/` の例の app に向けて cdk を流す。例の app は `lib/` のソースから construct を import する
- `npm run test:pack` は、パッケージを pack して、esbuild も Docker も無い空の CDK app に入れて synth する
- この repository の CI は AWS の上で runner を起動しない。deploy したスタックを別の private の repository から確かめる workflow のテンプレートと手順は [examples/e2e](examples/e2e/README.ja.md) にある
- 版の付け方と publish の手順は [docs/release.md](docs/release.md) にある

## ライセンス

[MIT](LICENSE)
