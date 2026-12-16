# 0003. config に足す項目は省略できて、省略したら元の動きにする

- 日付: 2026-12-07
- 状態: 承認。最小の config は `github` だけになった ([0014](0014-ec2-only-runners.md))。`architecture` の既定は例外として arm64 にした ([0015](0015-default-architecture-arm64.md))

## Context

元の実装は、インスタンスの選び方 (Spot を先に試し、c 系の新しい世代から選ぶ)、VPC、AMI の種類などをコードに固定している。汎用化するには、これらを config で変えられるようにする必要がある。一方で、使う人は config を小さく保ちたい。項目が増えるたびに全部を書かされるなら、汎用化した意味が薄れる。

## Decision

- config に足す項目は、どれも省略できるようにする。
- 省略したときは、元の実装と同じ動きにする。
- 元の実装の既定値 (Spot 優先、c 系の新しい世代から) は既定値として残し、config で上書きできるようにする。

例外は [0004](0004-ec2-ami-selection-default-ubuntu.md) の AMI の種類だけ。

## Consequences

- 最小の config は `github` と `providers` だけで済む。
- 新しい項目を足す issue では、省略したときに synth の結果が変わらないことをテストで確かめる。
- 既定値が元の実装の事情 (Spot の在庫が多い c 系など) を引きずる。合わない人は上書きする。
