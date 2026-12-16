# Ubuntu の AMI の apt の設定を固める処理 (EC2 Image Builder の build で、install.sh の後に動かす)。
# 親イメージの cloud-init が作った sources と、install.sh の upgrade で新しくなった cloud-init が作る sources は違う。
# cloud-init は起動のたびに sources を書き直し、一覧のファイル名を付け替える。一覧が変わると AMI の apt のキャッシュが
# 使えなくなり、ジョブで最初に動く apt が作り直す (数秒〜数十秒)。
# AMI を作るときに新しい cloud-init で sources を作り、起動のときは cloud-init に apt の設定を触らせない
set -euo pipefail

cloud-init single --name apt_configure --frequency always
echo 'apt: {preserve_sources_list: true}' > /etc/cloud/cloud.cfg.d/99-runner-apt.cfg
# cloud-init は既定の primary のミラーの名前だけを見て一覧を付け替え、security (arm64 は ports.ubuntu.com のまま) の一覧まで
# primary の名前にしてしまう。sources と合う一覧を取り直す (一覧の更新のロックは DPkg::Lock::Timeout では待たないので繰り返す)
for attempt in 1 2 3 4 5 6; do
  apt-get -q update && break
  ((attempt < 6)) || exit 1
  sleep 10
done
# primary がリージョンのミラーを向いていなければ失敗させる (名前を引けず既定のミラーになったまま、次の作り直しまで固定しない)
grep -qE '^URIs: http://[a-z0-9-]+\.ec2\.(ports|archive)\.ubuntu\.com/' /etc/apt/sources.list.d/ubuntu.sources
