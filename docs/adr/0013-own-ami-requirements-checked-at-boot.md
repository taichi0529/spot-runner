# 0013. 自分で作った AMI の約束ごとに版を持たせず、起動時の確認で止める

- 日付: 2026-12-14
- 状態: 承認

## Context

`ec2Images[].ami` で渡す AMI は、このライブラリが作らない。runner や起動のスクリプトが入っているかを保証できない。`runner/ec2/user-data.sh` を変えると、使う人の AMI が起動しなくなることがある。約束ごとに版を付けて合わせてもらう案もあったが、版を合わせても中身が足りているかは確かめられない。

## Decision

- 約束ごとに版を持たせない。
- `ami` の launch template だけ、`user-data.sh` の前に `runner/ec2/ami-check.sh` を流す。足りないものを全部コンソール出力に書き、JIT config を読む前に instance を止める。
- `runner-supervise` は AMI から取らず、起動時にライブラリの版のものを書く。
- Image Builder が作る AMI の user data は変えない ([0003](0003-config-defaults-keep-current-behavior.md))。
- 約束ごとを変えるときは semver の major で出す。

## Consequences

- 使う人は、問題を deploy のときではなく起動のときに知る。足りないものは EC2 のコンソール出力にだけ出て、orchestrator からは「接続しなかった」に見える。
- architecture の違い、30 GB を超える root snapshot、KMS で暗号化した AMI は `CreateFleet` で失敗し、起動時の確認では知らせられない。
- 実機での確認は #30 で行う。
