# 実際の AWS での E2E

[English](README.md)

deploy したスタックが、実際の AWS の上で動く runner を起動できるかを確かめる workflow のテンプレート。別の **private** のテスト用 repository にコピーして、そこで流す。

public の repository には置かない ([セキュリティ](../../README.ja.md#セキュリティ-public-の-repository-に使わない) を参照)。同じ理由で、この repository の CI はこれを使わない。CI は GitHub-hosted の runner だけで動かし、この repository を対象にしたスタックは無い。

| テンプレート | 動く runner | 確かめること |
|---|---|---|
| [`e2e-ec2.yml`](e2e-ec2.yml) | `<projectName>-ec2-<AMI>[-<サイズ>]` (渡した AMI とサイズのすべての組み合わせ) | AMI、入っているコマンド、サイズ、Docker、ジョブから instance role を使えないこと、PHP と setup-php |
| [`e2e-spot-rerun.yml`](e2e-spot-rerun.yml) | `<projectName>-ec2-<AMI>` | Spot の中断で失敗したジョブが自動で再実行されること (AWS FIS を使う) |

2 つとも `workflow_dispatch` だけで動く。確かめるのは deploy 済みのスタックで、PR のコードではない。

## テンプレートが確かめること

`e2e-ec2.yml` (AMI とサイズごと):

| ステップ | 確かめること |
|---|---|
| OS | `/etc/os-release` が AMI の `os` (`ubuntu`、`al2023` なら `amzn`)。自分で作った AMI (`"ami": true`) では確かめない (その `os` は root volume のデバイス名を決めるだけ) |
| Tools | `aws` が使える。自分で作った AMI 以外では、`git` とパスワード無しの `sudo` が使え、`actions/checkout` が git で repository を取れている |
| Libraries | `libatomic.so.1` が入っている (pnpm の単体版など、Node.js の一部の版が要る)。自分で作った AMI では確かめない |
| Apt cache | Ubuntu: apt の取得先が EC2 のミラーのままで、最初の `apt-get install` がキャッシュを作り直さず、キャッシュに primary と security の一覧がそろっている。自分で作った AMI では確かめない |
| Architecture | `uname -m` が入力の `arch` |
| Size | `nproc` がラベルのサイズの vCPU (2、4、8) |
| Docker | `docker run` が動く |
| Runner unit | runner が cloud-init とは別の systemd の unit (`github-runner.service`。`KillMode=mixed`、`After=network-online.target`、`OOMPolicy=continue`) で動いている。Spot の中断などの shutdown で、network より先に止まる |
| Instance role | IMDS が止まっていて、cloud-init のデータに instance role の認証情報が残っておらず (`sudo` で読む。パスワード無しの `sudo` が無い自分で作った AMI では警告を出して飛ばす)、SSM Agent が動いていない |
| PHP | `php` を書いた AMI: PHP の版と composer が入っていて、`shivammathur/setup-php` が PHP を入れ直さずに入っているものを使い (PHP のファイルの ctime が変わらない)、有効にした拡張 (`opentelemetry`) が読み込まれている |

`e2e-spot-rerun.yml`: 1 回目の実行は ec2 の runner の上で、AWS FIS で中断されるまで待つ。スタックが失敗したジョブを再実行し、2 回目の実行で `GITHUB_RUN_ATTEMPT` が 2 であることを確かめる。

## 手順

コマンドは下のシェルの変数を使う。最初に自分の値にして設定し、どのコマンドも同じターミナルで流す (`cd` しても変数は残る)。

```bash
PROFILE=<profile>
REGION=us-west-2
PROJECT=MyRunnerE2e
REPO=my-org/my-runner-e2e
SPOT_RUNNER_DIR=<path-to-spot-runner>
```

| 変数 | 値 |
|---|---|
| `PROFILE` | AWS CLI の profile |
| `REGION` | スタックのリージョン |
| `PROJECT` | スタックの名前。`projectName` も同じ (下の app は `projectName` を書かない) |
| `REPO` | private のテスト用 repository (`<owner>/<名前>`) |
| `SPOT_RUNNER_DIR` | この repository の clone のパス |

### 1. 始める前に

- Node.js 24 以降、AWS CLI v2、[GitHub CLI](https://cli.github.com/) (`gh auth login` 済み)、`jq`。
- テスト用の repository で GitHub-hosted の runner が使えること。どの workflow も最初に `ubuntu-latest` で入力を確かめ (Actions の分数を少し使う)、その job が始まらなければほかは何も動かない。
- アカウントとリージョンでほかのスタックが使っていない **新しい名前のスタック** を使う。本番の CI が使っているスタックにテストの config を deploy しない。destroy もしない。
- 費用がかかる。AMI のビルド (AMI ごと)、ジョブごとの instance、Spot の確認では 1 台の instance が最長 25 分動く。終わったら全部消す (9)。
- 大きいサイズを確かめるなら、vCPU の上限を確かめる ([runner のサイズ](../../README.ja.md#runner-のサイズ) を参照)。

### 2. private のテスト用 repository を作る

```bash
gh repo create "$REPO" --private --add-readme
```

この repository はテストだけに使う。runner は workflow のコードを何でも動かすので、private のままにする。

### 3. 新しいスタックを deploy する

[はじめかた](../../README.ja.md#はじめかた) の 1〜3 のとおりに CDK の app を作ってパッケージを入れ、確かめたい AMI とサイズをすべて書いた config にする。たとえば:

```ts
#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { RunnerStack } from 'spot-runner';

const app = new App();
new RunnerStack(app, 'MyRunnerE2e', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'us-west-2' },
  config: {
    github: { owner: 'my-org', repo: 'my-runner-e2e' },
    sizes: ['large', 'xlarge', '2xlarge'],
    ec2Images: ['ubuntu', 'al2023', { name: 'ubuntu-php85', os: 'ubuntu', php: '8.5' }],
  },
});
```

スタックの名前 (`PROJECT`)、`region` (`REGION`)、`owner` と `repo` (`REPO`) には変数と同じ値を書く。コマンドは app のディレクトリで流す:

```bash
npx cdk bootstrap --profile "$PROFILE"
npx cdk deploy "$PROJECT" --profile "$PROFILE"
```

- `x86_64` を確かめるなら、`architecture: 'x86_64'` を足し、下で `arch=x86_64` を渡す (既定は `arm64`)。
- 自分で作った AMI を確かめるなら、`ami` を書いた項目と、AMI に合わせた `architecture` を足し ([自分で作った AMI を使う](../../README.ja.md#自分で作った-ami-を使う-ami) を参照)、下で `"ami": true` を付けて渡す。
- Spot の確認には `spot` が `true` (既定) であることが要る。

### 4. GitHub App を作る

```bash
npx spot-runner create-github-app --profile "$PROFILE" --stack "$PROJECT" --region "$REGION"
```

App はテスト用の repository だけに入れる。[GitHub App を作る](../../README.ja.md#4-github-app-を作る) を参照。

### 5. workflow をコピーする

テンプレートはこの repository の `examples/e2e/` にある (npm のパッケージには入っていない)。この repository の clone から:

```bash
gh repo clone "$REPO"
cd "${REPO#*/}"
mkdir -p .github/workflows
cp "$SPOT_RUNNER_DIR"/examples/e2e/e2e-*.yml .github/workflows/
git add .github/workflows
git commit -m 'Add the runner E2E workflows'
git push
```

`gh workflow run` は既定のブランチにある workflow しか動かせないので、既定のブランチに push する。

### 6. ec2 の確認を流す

入力:

| 入力 | 値 |
|---|---|
| `project` | スタックの `projectName` (`projectName` を書いていなければスタックの名前) |
| `arch` | `aarch64` (既定の `arm64`)。`architecture: 'x86_64'` なら `x86_64` |
| `images` | 確かめる `ec2Images` の項目ごとに 1 つのオブジェクトを並べた JSON の配列: `name` (項目の名前。短い形なら OS の名前)、`os` (`ubuntu` か `al2023`)、`php` (項目に `php` があればその版)、`"ami": true` (項目に `ami` があれば) |
| `sizes` | 確かめるラベルのサイズの JSON の配列: `""` (サイズを付けないラベル)、`large`、`xlarge`、`2xlarge`。スタックの `sizes` にあるものだけが動く |

すべての AMI をすべてのサイズで動かすので、下の例では runner が 12 台立つ。時間と上限を節約するなら減らして渡す。

workflow を始め、新しい run (dispatch の前の最後の run より新しいもの) が出るのを待ち、全部のジョブが通るまで見る:

```bash
LAST=$(gh run list -R "$REPO" --workflow e2e-ec2.yml --limit 1 --json databaseId --jq '.[0].databaseId // 0') &&
gh workflow run e2e-ec2.yml -R "$REPO" \
  -f project="$PROJECT" \
  -f arch=aarch64 \
  -f images='[{"name": "ubuntu", "os": "ubuntu"}, {"name": "al2023", "os": "al2023"}, {"name": "ubuntu-php85", "os": "ubuntu", "php": "8.5"}]' \
  -f sizes='["", "large", "xlarge", "2xlarge"]' &&
  until RUN_ID=$(gh run list -R "$REPO" --workflow e2e-ec2.yml --limit 1 --json databaseId \
    --jq ".[0].databaseId | select(. > $LAST)") && [ -n "$RUN_ID" ]; do sleep 5; done &&
  gh run watch "$RUN_ID" -R "$REPO" --exit-status
```

queue に残ったままのジョブは、そのラベルの runner が起動していない。ラベルをスタック (`projectName`、`ec2Images`、`sizes`) と見比べ、スタックの Step Functions の実行を見る。

### 7. Spot の中断の再実行を確かめる

`e2e-spot-rerun.yml` の 1 回目の実行は、ec2 の runner の上で 25 分待つ。その間に、AWS FIS (`aws:ec2:send-spot-instance-interruptions`) でその instance に Spot の中断を送る。ジョブは失敗し、run が終わってから数分でスタックが再実行する。2 回目の実行はすぐ通る。

アカウント ID も設定する (ほかの変数は手順の最初で設定した):

```bash
ACCOUNT=$(aws sts get-caller-identity --query Account --output text --profile "$PROFILE")
```

**FIS の IAM role を作る** (1 回だけ)。中断を送れるのは `Project=$PROJECT` のタグが付いた instance だけにする:

```bash
aws iam create-role --role-name "$PROJECT-fis" --profile "$PROFILE" \
  --assume-role-policy-document "$(jq -n --arg account "$ACCOUNT" '{
    Version: "2012-10-17",
    Statement: [{
      Effect: "Allow",
      Principal: {Service: "fis.amazonaws.com"},
      Action: "sts:AssumeRole",
      Condition: {StringEquals: {"aws:SourceAccount": $account}}
    }]
  }')"
aws iam put-role-policy --role-name "$PROJECT-fis" --policy-name spot-interruptions --profile "$PROFILE" \
  --policy-document "$(jq -n --arg project "$PROJECT" --arg region "$REGION" --arg account "$ACCOUNT" '{
    Version: "2012-10-17",
    Statement: [
      {Effect: "Allow", Action: "ec2:DescribeInstances", Resource: "*"},
      {
        Effect: "Allow",
        Action: "ec2:SendSpotInstanceInterruptions",
        Resource: "arn:aws:ec2:\($region):\($account):instance/*",
        Condition: {StringEquals: {"aws:ResourceTag/Project": $project}}
      }
    ]
  }')"
```

**workflow を始める**:

```bash
unset RUN_ID
LAST=$(gh run list -R "$REPO" --workflow e2e-spot-rerun.yml --limit 1 --json databaseId --jq '.[0].databaseId // 0') &&
gh workflow run e2e-spot-rerun.yml -R "$REPO" -f project="$PROJECT" -f image=ubuntu &&
  until RUN_ID=$(gh run list -R "$REPO" --workflow e2e-spot-rerun.yml --limit 1 --json databaseId \
    --jq ".[0].databaseId | select(. > $LAST)") && [ -n "$RUN_ID" ]; do sleep 5; done
```

**runner を見つける。** ジョブのステップ「Wait for the Spot interruption」が始まると、ログに `RUNNER_NAME=...` が出る (ブラウザで run を開く: `gh run view "$RUN_ID" -R "$REPO" --web`)。その instance が Spot で起動したことを確かめる (Spot の容量が無いとオンデマンドで起動し、中断を送れない):

```bash
RUNNER_NAME=<ログの RUNNER_NAME>
aws ec2 describe-instances --region "$REGION" --profile "$PROFILE" \
  --filters "Name=tag:RunnerName,Values=$RUNNER_NAME" Name=instance-state-name,Values=running \
  --query 'Reservations[].Instances[].[InstanceId,InstanceLifecycle]' --output text
```

2 列目が `spot` であること。`None` ならオンデマンドなので、run を取り消し (`gh run cancel "$RUN_ID" -R "$REPO"`)、時間をおいてやり直す。

**中断を送る。** その runner を対象にした experiment template を作って始め、experiment が終わるのを待ってから template を消す:

```bash
TEMPLATE_ID=$(aws fis create-experiment-template --region "$REGION" --profile "$PROFILE" \
  --query experimentTemplate.id --output text \
  --cli-input-json "$(jq -n --arg runner "$RUNNER_NAME" --arg role "arn:aws:iam::${ACCOUNT}:role/${PROJECT}-fis" '{
    description: "Interrupt the Spot runner \($runner)",
    roleArn: $role,
    stopConditions: [{source: "none"}],
    targets: {
      Runner: {
        resourceType: "aws:ec2:spot-instance",
        resourceTags: {RunnerName: $runner},
        filters: [{path: "State.Name", values: ["running"]}],
        selectionMode: "ALL"
      }
    },
    actions: {
      Interrupt: {
        actionId: "aws:ec2:send-spot-instance-interruptions",
        parameters: {durationBeforeInterruption: "PT2M"},
        targets: {SpotInstances: "Runner"}
      }
    }
  }')")
EXPERIMENT_ID=$(aws fis start-experiment --experiment-template-id "$TEMPLATE_ID" --region "$REGION" --profile "$PROFILE" \
  --query experiment.id --output text) &&
  for i in $(seq 60); do
    if STATUS=$(aws fis get-experiment --id "$EXPERIMENT_ID" --region "$REGION" --profile "$PROFILE" \
      --query experiment.state.status --output text); then
      [[ "$STATUS" == pending || "$STATUS" == initiating || "$STATUS" == running || "$STATUS" == stopping ]] || break
    fi
    sleep 10
  done
aws fis get-experiment --id "$EXPERIMENT_ID" --region "$REGION" --profile "$PROFILE" --query experiment.state
aws fis delete-experiment-template --id "$TEMPLATE_ID" --region "$REGION" --profile "$PROFILE"
```

待つのは experiment が終わるまでか、最長 10 分。status は `completed` であること。`failed`、`stopped`、`cancelled` なら中断は送られていない。`reason` に理由 (role や対象など) が出るので、直してから run を取り消し (`gh run cancel "$RUN_ID" -R "$REPO"`)、やり直す。まだ `pending`、`initiating`、`running`、`stopping` なら、待ちが 10 分で打ち切られただけなので、あとで `get-experiment` の行をもう一度流す。`delete-experiment-template` がエラーを出していたら、experiment が終わってからもう一度流す。`create-experiment-template` か `start-experiment` が失敗していた (`$EXPERIMENT_ID` が空) なら、原因を直してブロック全体を流し直す。待っている間に `get-experiment` がエラーを返し続けた (認証が切れたなど) なら、それを直してから最後の 2 行を流し直す。

**再実行を確かめる。** instance は中断から 2 分ほどで止まり、1 回目の実行は失敗する。その数分後に 2 回目の実行がひとりでに始まる。**Re-run** は押さない (手での再実行と自動の再実行は区別できない)。

```bash
gh run view "$RUN_ID" -R "$REPO" --json attempt,status,conclusion
```

`"attempt": 2`、`"status": "completed"`、`"conclusion": "success"` なら通っている。1 回目が失敗してから 10 分ほどたっても再実行されなければ、[Spot の中断で失敗したジョブの再実行](../../README.ja.md#spot-の中断で失敗したジョブの再実行) (App に **Actions: Read and write** が要る) と `SpotRerunFailedAlarm` を見る。

### 8. 複数の repository を確かめる (github.repos)

1 つのスタックと 1 つの GitHub App で 2 つの repository のジョブが動くことと、App を入れただけで一覧に無い repository のジョブを無視することを確かめる。2 つ目のテスト用の repository (一覧に入れる) と、3 つ目 (一覧に入れない) の名前を設定する。どちらも private で、`REPO` と同じ owner にする:

```bash
REPO2=my-org/my-runner-e2e-2
REPO3=my-org/my-runner-e2e-3
```

この repository の clone から、2 つを作って workflow をコピーする:

```bash
for r in "$REPO2" "$REPO3"; do
  gh repo create "$r" --private --add-readme &&
  gh repo clone "$r" &&
  mkdir -p "${r#*/}/.github/workflows" &&
  cp "$SPOT_RUNNER_DIR"/examples/e2e/e2e-*.yml "${r#*/}/.github/workflows/" &&
  git -C "${r#*/}" add .github/workflows &&
  git -C "${r#*/}" commit -m 'Add the runner E2E workflows' &&
  git -C "${r#*/}" push
done
```

先に、GitHub の Settings → Applications → Installed GitHub Apps でスタックの App の Configure を開き、インストールに `REPO2` と `REPO3` を足す。それから app の `repo` を `repos` にし、1 つ目を `REPO`、2 つ目を `REPO2` にして (`REPO3` は書かない)、app のディレクトリで deploy し直す:

```ts
github: { owner: 'my-org', repos: ['my-runner-e2e', 'my-runner-e2e-2'] },
```

```bash
npx cdk deploy "$PROJECT" --profile "$PROFILE"
npx spot-runner create-github-app --profile "$PROFILE" --stack "$PROJECT" --region "$REGION"
```

`create-github-app` は App をそのまま使い、`REPO` と `REPO2` に App が入っていることを確かめる (`REPO3` は確かめない)。足し忘れていればインストールの画面を開いて、入るまで待つ。

`REPO2` で ec2 の確認を流す (AMI とサイズは 1 つずつで足りる):

```bash
LAST=$(gh run list -R "$REPO2" --workflow e2e-ec2.yml --limit 1 --json databaseId --jq '.[0].databaseId // 0') &&
gh workflow run e2e-ec2.yml -R "$REPO2" \
  -f project="$PROJECT" \
  -f arch=aarch64 \
  -f images='[{"name": "ubuntu", "os": "ubuntu"}]' \
  -f sizes='[""]' &&
  until RUN_ID=$(gh run list -R "$REPO2" --workflow e2e-ec2.yml --limit 1 --json databaseId \
    --jq ".[0].databaseId | select(. > $LAST)") && [ -n "$RUN_ID" ]; do sleep 5; done &&
  gh run watch "$RUN_ID" -R "$REPO2" --exit-status
```

runner の instance に `REPO2` のタグが付いたことを確かめる:

```bash
aws ec2 describe-instances --region "$REGION" --profile "$PROFILE" \
  --filters "Name=tag:Project,Values=$PROJECT" "Name=tag:GitHubRepository,Values=$REPO2" \
  --query 'Reservations[].Instances[].[InstanceId,State.Name]' --output text
```

instance が出る (ふつうはもう `terminated`)。

同じ確認を `REPO3` でも流す。webhook は一覧に無い repository を無視するので、runner のジョブは queue に残ったままになるはず:

```bash
LAST=$(gh run list -R "$REPO3" --workflow e2e-ec2.yml --limit 1 --json databaseId --jq '.[0].databaseId // 0') &&
gh workflow run e2e-ec2.yml -R "$REPO3" \
  -f project="$PROJECT" \
  -f arch=aarch64 \
  -f images='[{"name": "ubuntu", "os": "ubuntu"}]' \
  -f sizes='[""]' &&
  until RUN_ID=$(gh run list -R "$REPO3" --workflow e2e-ec2.yml --limit 1 --json databaseId \
    --jq ".[0].databaseId | select(. > $LAST)") && [ -n "$RUN_ID" ]; do sleep 5; done
```

3 分待ってから、runner のジョブがまだ `queued` で、`REPO3` のタグの付いた instance が無いことを確かめ、run を取り消す:

```bash
gh run view "$RUN_ID" -R "$REPO3" --json jobs --jq '.jobs[] | [.name, .status] | @tsv'
aws ec2 describe-instances --region "$REGION" --profile "$PROFILE" \
  --filters "Name=tag:Project,Values=$PROJECT" "Name=tag:GitHubRepository,Values=$REPO3" \
  --query 'Reservations[].Instances[].InstanceId' --output text
gh run cancel "$RUN_ID" -R "$REPO3"
```

1 つ目のコマンドで runner のジョブが `queued` (`inputs` のジョブは `completed`)、2 つ目は何も出ない。

### 9. 片付ける

1. [スタックを消す](../../README.ja.md#スタックを消す) の 1 から 4 のとおりに消す: E2E の run がすべて終わったか取り消されていて、動いている runner が無いことを確かめ、`npx cdk destroy "$PROJECT" --profile "$PROFILE"` を流し、AMI、スナップショット、SSM パラメータを消し (スタックを消したあとなので `"Name=tag-key,Values=${PROJECT}-RunnerImage"` で探す)、GitHub で App を消す。
2. FIS の role を消す:
   ```bash
   aws iam delete-role-policy --role-name "$PROJECT-fis" --policy-name spot-interruptions --profile "$PROFILE"
   aws iam delete-role --role-name "$PROJECT-fis" --profile "$PROFILE"
   ```
3. テスト用の repository が要らなければ消す: `gh repo delete "$REPO"` (8 で作ったなら `"$REPO2"` と `"$REPO3"` も。`delete_repo` の scope が要る: `gh auth refresh -s delete_repo`)。

スタックの secret はすぐには消えず、削除の予定が入るだけ。同じ名前のスタックをすぐ deploy し直すなら、[スタックの名前や projectName を変える](../../README.ja.md#スタックの名前や-projectname-を変える) を参照。
