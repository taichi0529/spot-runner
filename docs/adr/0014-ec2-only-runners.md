# 0014. runner を ec2 だけにし、Fargate を外す

- 日付: 2026-12-14
- 状態: 承認

## Context

元の実装から、runner の種類を ec2 と fargate の 2 つ持ってきた。2 つあるために、次のものを抱えていた。

- config の `providers` と、オーケストレーターの provider の振り分け
- ECS の cluster と task definition、fargate のイメージを deploy のときに作る CodeBuild と ECR、そのカスタムリソースの Lambda (`image-build`)
- reaper の Fargate の task の片付け、SpotRerun の Fargate Spot の中断の受け取り
- ラベルの種類 `fargate` と、それを別のスタックの runner 名と区別する決まりごと ([0011](0011-image-names-and-reaper-pattern.md))
- 公式の runner イメージの digest を追う版の更新

fargate の runner では Docker が使えず (privileged mode が無い)、`services:` や Docker を使う action が動かない。ec2 で足りる使い方がほとんどで、2 つ目の種類を保つ手間に見合わない。

まだ npm に出していない (0.1.0 は未公開) ので、前の形との互換は要らない ([0008](0008-no-compat-with-source-stacks.md) と同じ考え)。

## Decision

- runner は ec2 だけにする。fargate の construct、イメージ、Lambda、テスト、E2E のテンプレートを消す。
- config の `providers` を廃止する。型では `@deprecated` で受け付け、書くと synth で英語のエラーにする (前の版の config が `fargate` のラベルのジョブを黙って待たせないように)。
- オーケストレーターは provider を選ばず、ec2 の起動処理をそのまま動かす。コスト配分タグ `<projectName>-RunnerProvider` の値 (`ec2` / `shared`) とメトリクスの次元 `Provider` は残す。
- reaper の照合パターンから種類 `fargate` を外し、`ec2(?:-(?!(?:ec2|fargate)(?:-|$))[a-z0-9]+)+` にする。前の版のスタック (と元の実装) の fargate の runner (`<projectName>-fargate...`) が同じ repository に残っていることがあるので、AMI の名前に使えない区切りと先読みには `fargate` を残し、0011 の境界を保つ。
- Spot の中断で失敗したジョブを再実行する仕組み (SpotRerun) は、`spot` が false でないときだけ作る。

## Consequences

- 最小の config は `github` だけになる ([0003](0003-config-defaults-keep-current-behavior.md) の「`github` と `providers` だけ」から変わる)。
- AMI の名前には、これからも `fargate` を使えない (前の版の fargate のラベルと重ならないように)。
- 前の版から上げたスタックの、自分の fargate の runner の登録 (`<projectName>-fargate-...`) は、reaper が片付けない。offline の登録は GitHub が消すのを待つか、手で消す。
- `spot` を true から false にする deploy では、その前に Spot で起動した instance の中断と、待ち合わせ中の再実行が失われる。動いている Spot の runner が無くなるまで deploy を止める仕組み (カスタムリソース) は作らず、README で切り替えの前に待つよう書く。
- 前の版から上げる deploy の途中では、消える前の rule から Fargate の task の停止が届く。SpotRerun の Lambda は EC2 の中断予告でないイベントを無視する (その間に中断された Fargate の runner のジョブは再実行されない)。
- ECS を使ったことのないアカウントで、ECS の service-linked role を作る手順が要らなくなる。
- Docker の要らない軽いジョブにも、instance の起動 (約 1 分) を待つ。
- コンテナの runner をまた足すなら、provider の振り分け、reaper とラベルの区切りを、ここから作り直すことになる。
