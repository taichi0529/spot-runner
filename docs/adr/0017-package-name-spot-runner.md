# 0017. パッケージの名前を spot-runner にする

- 日付: 2026-12-17
- 状態: 承認

## Context

[0002](0002-distribute-as-construct-library.md) で、npm の名前を `github-runner` にした。まだ npm に出していない。

`github-runner` は、GitHub Actions の runner 一般を指す言葉で、このライブラリを見分ける名前になっていない。このライブラリの特徴は、EC2 の Spot で 1 ジョブごとに使い捨ての runner を動かすこと。

2026-12-17 に npm の registry で、`spot-runner` は使われていなかった。記号を抜くと同じになる名前 (`spotrunner`、`spot_runner`、`spot.runner`) も無かった。

## Decision

- npm の名前を `spot-runner` にする。`npx` のコマンドも `spot-runner` にする (`npx spot-runner create-github-app`)。
- CDK の警告の ID の接頭辞も `spot-runner:` にする (`spot-runner:isolatedSubnets`、`spot-runner:imageBuildPublicIp`)。
- runner を動かす systemd の unit の名前 (`github-runner.service`) は変えない。パッケージの名前ではなく、instance の中の GitHub Actions の runner を指す名前で、E2E のテンプレートもこの名前を確かめている。

## Consequences

- まだ出していないので、名前を変えても使っている人は困らない。
- 公開の repository は、名前を変えたものから始める。
