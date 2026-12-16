# 0012. config から外した AMI を自動で消さない

- 日付: 2026-12-14
- 状態: 承認

## Context

AMI の片付けの Lambda は、Image Builder の AVAILABLE / FAILED のイベントで動き、その環境変数は deploy の早い段階で書き換わる。config から外した image の AMI をその deploy の途中で消し、deploy がロールバックすると、launch template は戻るが、SSM パラメータが指す AMI は戻らない (パラメータを書くのは Image Builder で、CloudFormation ではない)。14 日の猶予を置く案も、週 1 回のビルドが続けて失敗していると成り立たない。

## Decision

- 片付けで消すのは、今の config にある名前の AMI だけ (パラメータが指す AMI と、新しい 2 つは残す)。
- config から外した image の AMI、snapshot、SSM パラメータは手で消す。手順は README に書く。
- 自動にするなら、更新が成功したあとに動くカスタムリソースが要る。

## Consequences

- image を外したあと、手で消すまで snapshot の費用がかかる。
- ロールバックで、launch template が消えた AMI を指すことがない。
