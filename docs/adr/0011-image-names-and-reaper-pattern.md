# 0011. ec2 の image 名に `ec2` と `fargate` の区切りを使わせず、reaper は config に頼らずに種類を照合する

- 日付: 2026-12-14
- 状態: 承認。照合パターンから種類 `fargate` を外した ([0014](0014-ec2-only-runners.md))。区切りの `fargate` は前の版のスタックとの境界として残す

## Context

[0004](0004-ec2-ami-selection-default-ubuntu.md) で、ec2 の image 名を使う人が自由に付けられるようになった。runner の名前とラベルは `<projectName>-<種類>[-<サイズ>]` で、種類は `fargate` か `ec2-<image 名>`。

同じ repository に 2 つのスタックがあり、片方の projectName がもう片方の接頭辞になっている (`foo` と `foo-ec2-x`) とき、どんな種類でも受け付ける照合では、`foo` の reaper が `foo-ec2-x` の runner を自分のものと見なして消してしまう。一方、config から作った種類の明示の一覧で照合すると、config から外した image や provider の登録を片付けられない。

## Decision

- ec2 の image 名に `ec2` と `fargate` の区切りを使えないようにする (synth で英語のエラー)。
- reaper は config に頼らない `fargate|ec2(?:-(?!(?:ec2|fargate)(?:-|$))[a-z0-9]+)+` で種類を照合する。ほかのスタックの種類は必ず `ec2` か `fargate` の区切りで始まるので、検証の無い古い版のスタックが相手でも、その名前には一致しない。
- 別のスタックの runner を消さないことをテストで確かめる。

## Consequences

- 名前の制限を後から緩めると、この境界が壊れる。
- projectName が同じスタック、大文字と小文字だけ違うスタックは、今までどおりぶつかる。
