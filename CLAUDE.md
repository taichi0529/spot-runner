# CLAUDE.md

設計の決定は `docs/adr/` にある。作業の前に読むこと。

## ビルドとテスト

- `npm test` は `npm run build` してから jest を流す (テストの synth も `dist/lambda-bundles` のまとめた Lambda を使う)。手元の npm は `ignore-scripts=true` のことがあり、pre/post の script (`pretest` / `prepack`) は走らない。ビルドは script の中で明示する。
- cdk のコマンドは `npm run cdk -- <cmd>` で、`examples/` (例の app) に向けて走る。`cdk watch` が監視するのは `examples/` の下だけで、`lib/` の変更は拾わない (`cdk.json` の `watch.include` に `../lib/**` を足しても効かない)。
- テストの App には feature flag を書かない (= 古い既定)。推奨の flag は `test/runner-stack.test.ts` の `describe.each` だけで確かめる。推奨の flag を全テストに当てると、`minimizePolicies` で IAM の assertion の形が変わって落ちる。動きは壊れていない。

## パッケージ

- Lambda を足すときは `lambda/<名前>.ts` に加えて `lib/assets.ts` の `LAMBDA_BUNDLES` に名前を足す。ビルドがまとめるのはこの一覧だけで、足し忘れると synth が "Lambda bundle ... is missing" で落ちる。
- `lib/` と、`lib/` が import する `lambda/` のモジュールの型定義はパッケージに入る。`NodeJS.*` など @types/node の型を公開の型に書かない (`npm run test:pack` が `types: []`・skipLibCheck なしで型検査する)。

## config と construct

- 未対応や廃止の config の形は型で弾かない。型では受け付けて、`validateConfig` で英語のエラーにする。tsc の型エラーでは、使う人に理由が伝わらない。
- Lambda の GitHub API のパスと登録先の環境変数は `lambda/github-target.ts` だけで組み立てる (`/repos/` が 1 か所だけであることを `test/github-target.test.ts` が検査する)。Lambda の環境変数の名前は変えない。deploy の途中でコードと環境変数の版がずれるため。
- 一部の launch template だけに効く設定 (自分で作った AMI の起動時の確認など) は、その launch template の側に足す。Image Builder が作る AMI の user data は変えず、テストで確かめる (ADR 0003)。
- EC2 Image Builder の component の inline data は 16000 が上限 (CreateComponent API)。コードは UTF-8 のバイトで比べる。ubuntu + PHP の component はすでに約 12 KB 使っていて (埋め込んだスクリプトの日本語のコメントは 1 文字 3 バイト)、使う人の `installScript` / `testScript` の余りは約 2.8 KB。埋め込むスクリプトを足すと、この余りが減る。
- `runner/` のスクリプトは、全文 (コメントも) を埋め込む。`supervise.sh`、`ec2/install.sh`、`ec2/ubuntu-apt.sh`、`ec2/php.sh` は AMI の component に入るので、コメントだけの変更でも次の deploy で AMI を作り直す (1 つにつき 20〜30 分)。`ec2/user-data.sh`、`ec2/ami-check.sh` (と `supervise.sh`) は launch template の user data に入り、その版が増える。言い回しの直しは、中身を変えるときにまとめる。
- Step Functions の入力 (`RunnerRequest`、`WaiterInput`) に項目を足すときは、前の版が始めた実行に無い場合を、state machine の先頭 (`withFirstRepository` のような Choice) と Lambda の両方で埋める。CloudFormation は Lambda のコード・環境変数・state machine の定義を別々に更新し、実行中の前の定義の実行は新しい Lambda を呼ぶ。
- `runner/ec2/user-data.sh` の `systemd-run` (runner の unit) のオプションや property を変えたら、`runner/ec2/ami-check.sh` の同じ形の `systemd-run` の確認も合わせる。古い systemd では、JIT config を読んで IMDS を止めたあとで起動に失敗する。
- projectName から名前を作るリソース (secret 2 つ、SNS のトピック、Image Builder、タグキー) は、projectName が変わると作り直しになる。同じアカウント・リージョンで projectName を重ねられない。README の改名の節を変えるときはこれと合わせる。

## GitHub Actions

- `.github/workflows/` には `self-hosted` という連続した文字列を書かない。コメントやエラーメッセージでも書かない。CI の検査が大文字と小文字を区別せずファイル全体を grep するので、書くと CI が落ちる。
- 書き込みの token を持つ workflow では、npm の依存や repo のコードを動かす job (`contents: read`) と、書き込む job (commit / push / PR) を分ける。間のデータは job の outputs で渡す。
- 既定の `GITHUB_TOKEN` で作った PR や push では CI が自動で走らない。PR に出る **Approve workflows to run** を、書き込み権限のある人が押すと走る。`GITHUB_TOKEN` で PR を作るには、repo の設定 **Allow GitHub Actions to create and approve pull requests** が要る。
- E2E の workflow のテンプレートは `examples/e2e/` にある (別の private の repository にコピーして流す。ADR 0006)。ラベル、サイズ、AMI の約束ごと、`runner/` が入れるものを変えたら、テンプレートの確認と入力の検証 (`lib/config.ts` と同じ規則) も直す。

## ドキュメント

- README のコマンド例の置き場所は、空白を含まない 1 語にする (`<instance-id>`、`"$PEM_FILE"`)。`<App ID>` のように空白があると、貼ったときにシェルが分割して壊れる。
- 貼って使うシェルのコマンド (README、`examples/`) には `#` のコメントを書かない (行頭も行末も)。zsh (macOS の既定) は対話のシェルで `interactive_comments` が off なので、`#` をコマンドとして流す。`VAR=値 # 説明` では変数が設定されない。説明は地の文か表に書く。
- 貼って使うシェルのコマンド (README、`examples/`) で、変数のすぐ後ろにコロンが来るときは `${VAR}:` と書く。zsh (macOS の既定) は `$VAR:r` などを修飾子と読み、`arn:aws:iam::$ACCOUNT:role/...` のような値が黙って壊れる。
