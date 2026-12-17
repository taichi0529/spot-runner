# 0018. 既存 VPC の public subnet では、AMI を作る前に subnet の public IP の設定を deploy で確かめる

- 日付: 2026-12-17
- 状態: 置き換え ([0019](0019-dedicated-vpc-only.md)。既存の VPC の対応を外した)

## Context

[0010](0010-existing-vpc-via-props.md) で既存の VPC を渡せるようにしたが、public subnet での AMI の build の扱いは #1 (旧 #28) に先送りした。Image Builder の InfrastructureConfiguration には public IP を付けるかの項目が無く、AMI を作る instance は subnet の `MapPublicIpOnLaunch` に従う。off だと instance が外に出られず、`AWS::ImageBuilder::Image` は build の失敗まで待ってから deploy をロールバックさせる。synth では subnet の設定を見られない。

考えた手当ては 2 つ。

- A. deploy のときに `DescribeSubnets` で確かめるカスタムリソース
- B. AMI を作る instance の subnet を別に指定する prop

B は NAT のある private subnet を持つ人にしか効かず、public subnet だけの VPC には答えにならない。

## Decision

- A を入れる。`vpcSubnets` が public subnet のときだけ、AMI ごとにカスタムリソース (`Custom::ImageBuildSubnetCheck`) を足し、その AMI の `AWS::ImageBuilder::Image` を確認のあとに作る。off なら英語のエラーで止める。private subnet と、VPC を作るとき (既定) のテンプレートは変えない。
- Lambda が確かめるのは Create のときだけ。Update で失敗させると、ロールバックで前の値の Update が来たときにも失敗し、スタックが `UPDATE_ROLLBACK_FAILED` になりうるため。
- 代わりに、確かめ直したい deploy で Create になるよう、論理 ID を subnet と、その AMI の作り方 (版と CfnImage の props) のハッシュから決める。token は参照の形 (参照先のスタックの path を付けたもの) で比べる。AMI ごとに分けるのは、AMI を外すだけの deploy で、残る AMI の確認を作り直さないため。
- synth の警告 `spot-runner:imageBuildPublicIp` は残す (deploy より前に知らせる)。

2026-12-17 に実機で確かめた (us-west-2、arm64)。private subnet (NAT あり) で AMI を作れて runner が動く。`MapPublicIpOnLaunch` が on の public subnet で AMI を作れる。off の public subnet では、確認が AMI の build の前に失敗させ、ロールバックまで約 3〜4 分で終わる。`AssociatePublicIpAddress` 付きの launch template と SubnetId の overrides の `CreateFleet` (instant) で起動できる。

## Consequences

- off の subnet での deploy は、AMI の build を待たずに数分で失敗し、直し方がエラーに出る。
- 参照の形が同じまま値だけ変わる場合 (`CfnParameter` の値、export の中身、construct の path を変えずに stackName だけ替えたスタック) と、deploy の後に subnet の設定を off にした場合は確かめ直さない。週 1 回の作り直しが失敗し、既存のアラームが知らせる。
- 前の版から上げると確認が足されるので、subnet が off のまま (週 1 回の作り直しがすでに失敗している状態) のスタックは、上げる deploy で止まる。
- escape hatch で InfrastructureConfiguration の subnet を上書きしても、確認は元の subnet を見る。外すには確認の construct も消す。
- 使う人の public subnet のスタックに Lambda が 2 つ (確認と provider の framework) とロググループが増える。
