# 0002. npm の construct ライブラリとして配る

- 日付: 2026-12-07
- 状態: 承認 (npm の名前は [0017](0017-package-name-spot-runner.md) で `spot-runner` に変えた)

## Context

元の実装は CDK の app で、使う人が repository を clone して `configs/` に自分の値を書き、そのまま deploy する形だった。これを public にするとき、配り方は 3 つ考えられた。

1. clone して使う CDK の app のまま
2. npm の construct ライブラリ
3. GitHub の template repository

1 と 3 は、使う人が手元に全部のコードを持つので、上流の修正を取り込むたびに merge が要る。

## Decision

npm の construct ライブラリとして配る。

- 使う人は自分の CDK の app から `github-runner` を import し、construct に config を渡す。
- まず repository の中で汎用化し、例の app (`examples/`) で動きを確かめる。npm に出すのは最後。
- Lambda のコードは publish の前にバンドルしておく。使う人の環境に esbuild や Docker を求めない。
- GitHub App を作るスクリプトは、パッケージの CLI として配る。
- npm の名前は `github-runner`。ライセンスは MIT。

## Consequences

- 使う人は `npm update` で上流の修正を取り込める。
- 使う人の app の CDK の feature flag がこのライブラリにも効く。flag によって synth の結果が変わらないか、テストで確かめる必要がある。
- construct の props と config の形が公開の API になる。変えるときは semver を守る。
- 例の app は repository の中の `configs/` と `bin/` から `examples/` へ移る。
