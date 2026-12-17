# 0019. ネットワークは専用の VPC だけにし、既存の VPC の対応を外す

- 日付: 2026-12-17
- 状態: 承認

## Context

[0010](0010-existing-vpc-via-props.md) で、既存の VPC と subnet を `RunnerStackProps.vpc` / `vpcSubnets` で渡せるようにした。[0018](0018-check-image-build-subnet-at-deploy.md) では、既存 VPC の public subnet のために、deploy で subnet の設定を確かめるカスタムリソースを足した。

この対応のためのコードと説明は多い。

- subnet の選び方 (private、無ければ public。isolated は明示したときだけ)
- 同じ AZ の subnet を選んでいないかの判定 (deploy まで決まらない AZ は token を解決して比べる)
- public IP を付けるかの判定と、launch template への書き込み
- deploy のときの subnet の確認 (Lambda とカスタムリソース、論理 ID の決め方)
- 警告 2 つと、README の 1 節

作者はこの機能を使わない。npm にはまだ出していないので、使っている人もいない。

## Decision

- 既存の VPC の対応を外す。`RunnerStackProps` の `vpc` / `vpcSubnets` と、それにだけ要るコード、Lambda (`subnet-check`)、警告、テスト、README の節を消す。
- ネットワークは、スタックが作る専用の VPC の 1 通りだけにする。2 つの AZ の public subnet だけで、NAT Gateway は作らない。runner と AMI を作る instance は、subnet の設定で付く public IP で外に出る。AZ は config の `availabilityZones` で選べる (今のまま)。
- 互換は持たない。`vpc` / `vpcSubnets` を渡されたときのためのエラーも足さない。

## Consequences

- 0010 と 0018 の状態を `置き換え` にする。
- `vpc` を渡さないスタック (これまでの既定) のテンプレートは変わらない。
- runner を既存の VPC の中のリソース (private の DB など) に届かせる使い方はできない。要るようになったら、そのときに決め直す。0010 と 0018、#1 の実機の確認の結果 (PR #3) が出発点になる。
- 型の定義から `vpc` / `vpcSubnets` が消えるので、TypeScript では書くと型エラーになる。JavaScript から渡した場合は無視される。
