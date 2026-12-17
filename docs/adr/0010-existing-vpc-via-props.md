# 0010. 既存の VPC は config ではなく RunnerStackProps で渡す

- 日付: 2026-12-14
- 状態: 承認 (public subnet での AMI の build は [0018](0018-check-image-build-subnet-at-deploy.md) で deploy 時に確かめるようにした)

## Context

config は素の値だけで、synth の前に検証している ([0003](0003-config-defaults-keep-current-behavior.md))。既存の VPC は construct (`IVpc`) で、`Vpc.fromLookup` はスタックの env と AWS の認証情報が要る。CI と例の app は認証情報なしで synth する。

## Decision

- `RunnerStackProps.vpc` は `IVpc` か `(scope) => IVpc`。関数なら、スタックの中で `fromVpcAttributes` や `fromLookup` を呼べる。
- `vpcSubnets` は `SubnetSelection`。public subnet なら public IP を付け、それ以外は付けない。判定は VPC に登録された種類と subnet ID で行う。
- 種類を書かないときは private、無ければ public を選ぶ。省略時は AZ ごとに 1 つ。同じ AZ の subnet が 2 つ以上あるとエラー (EC2 Fleet の制約)。
- isolated は明示したときだけ選び、警告を出す。
- Image Builder の instance には public IP を指定できないので、既存 VPC の public subnet では警告だけ出す。
- `vpc` を省略したら今の専用 VPC を作り、テンプレートは変えない。

## Consequences

- CI と例の app は lookup なしのまま synth できる。
- runner が外に出られるかは synth では分からない。README で説明する。
- token で書かれた AZ の同一判定は best-effort。
- public subnet での AMI の build の扱いと、実機での確認は #28 で決める。
