# 0015. runner の architecture の既定を arm64 にする

- 日付: 2026-12-16
- 状態: 承認

## Context

`architecture` は省略すると `x86_64` だった。元の実装の既定を引き継いだもので、[0003](0003-config-defaults-keep-current-behavior.md) の「省略したら元の動き」に従っていた。

Graviton (arm64) の instance は、同じ世代・同じ vCPU なら x86_64 より時間単価が安い。runner は 1 ジョブで使い捨てなので、新しく使う人の多くは、何も書かなければ安いほうで動くことを望む。

一方で arm64 では、ジョブでビルドした Docker イメージも arm64 になり、x86_64 専用のツールや action (バイナリを配る action の一部など) は動かない。

まだ公開の前で、既定を変えても困る使い手はいない。

## Decision

- `architecture` の既定を `arm64` にする。0003 の「省略したら元の動き」の、意図した例外 ([0004](0004-ec2-ami-selection-default-ubuntu.md) の AMI の種類と同じ扱い)。
- 省略すると、AMI は arm64 で作り、runner は既定の Graviton のファミリー (`DEFAULT_EC2_INSTANCE_FAMILIES`) から起動する。
- x86_64 が要る人は `architecture: 'x86_64'` を書く。
- `ec2InstanceFamilies`、`ec2Images` の `ami` / `parentImage` は architecture に合わせて選ぶものなので、これらを書くときは `architecture` の省略を許さない (synth のエラー)。省略したまま既定に合わせると、合わない instance や AMI を使い、synth と deploy は通って起動 (か AMI のビルド) だけが失敗するため。README の config の表に、arm64 で動かないものと x86_64 にする書き方を載せる。
- E2E のテンプレートの `arch` の既定も `aarch64` にする。

## Consequences

- 何も書かない人は、安い Graviton で動く。
- x86_64 専用のツールや action を使うジョブは、`architecture: 'x86_64'` を書くまで失敗する。README で知らせる。
- 元の実装から乗り換えるときは、`architecture` を書いていなければ arm64 に変わる。x86_64 のままにするなら書く。
- arm64 の新しい世代 (9 世代) は、リージョンや AZ によって無いことがある。候補の一部が無いときの起動の動きは、実機で確かめる (README の「インスタンスタイプと Spot」)。
