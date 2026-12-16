# EC2 の runner の起動処理。runner・Docker・AWS CLI は AMI に入っている (install.sh)。
# CDK が先頭に設定 (JIT_SECRET_TAG / RUNNER_IDLE_TIMEOUT_SECONDS) を足す。
# JIT config は instance のタグに入った secret の ID から読み、すぐ消してから 1 ジョブだけの runner を動かす
set -euo pipefail

# 取り残されても動き続けないよう、止める時刻を先に決めておく。起動 (数分)・ジョブ待ち (最長 30 分)・
# ジョブの既定のタイムアウト (timeout-minutes の既定 360 分) が収まる 7 時間にする。これより長いジョブは ec2 では動かせない
shutdown -h +420
# どこで失敗しても instance を残さない (launch template で shutdown は terminate にしてある)
trap 'shutdown -h now' EXIT
# AMI に入っている SSM Agent (Image Builder が AMI を作るときに使う) は使わない。instance role の認証情報をメモリに持ち続けないよう止める。
# Ubuntu は snap、Amazon Linux 2023 は systemd で動いている。止まったことはプロセスが無いことで確かめる (応答を読み違えても runner を動かさない)
if command -v snap > /dev/null && snap list amazon-ssm-agent > /dev/null 2>&1; then
  snap stop --disable amazon-ssm-agent > /dev/null
fi
systemctl disable --now amazon-ssm-agent > /dev/null 2>&1 || true
if pgrep -f 'amazon-ssm-agent|ssm-agent-worker|ssm-session-worker' > /dev/null; then
  echo "Could not stop the SSM Agent" >&2
  exit 1
fi
# 念のため、AMI で止めた自動更新が動いていれば止める
systemctl stop apt-daily.service apt-daily-upgrade.service unattended-upgrades.service > /dev/null 2>&1 || true

token=$(curl -fsS --retry 10 --retry-all-errors --retry-delay 3 -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 900')
imds() { curl -fsS --retry 10 --retry-all-errors --retry-delay 3 -H "X-aws-ec2-metadata-token: $token" "http://169.254.169.254/latest/meta-data/$1"; }
instance_id=$(imds instance-id)
region=$(imds placement/region)
secret_id=$(imds "tags/instance/$JIT_SECRET_TAG")

cd /home/runner
jit_config=$(aws secretsmanager get-secret-value --region "$region" --secret-id "$secret_id" --query SecretString --output text)
# 消せなくても runner は動かす (JIT config は 1 回しか使えない。runner の接続後にオーケストレーターも消す)
aws secretsmanager delete-secret --region "$region" --secret-id "$secret_id" --force-delete-without-recovery > /dev/null ||
  echo "Could not delete the JIT config secret: $secret_id" >&2
# instance role は JIT config を読むためだけのもの。ジョブのステップから使えないよう IMDS を止める。
# 設定は数秒遅れて反映されるので、止まったことを確かめてから runner を動かす (止まらなければ instance ごと止める)。
# cloud-init が起動のときに IMDS から読んだデータ (/run/cloud-init、/var/lib/cloud) には、instance role の認証情報が
# 残っていないことを、Ubuntu 24.04 と Amazon Linux 2023 の実機で確かめた (E2E の「Instance role」のステップでも毎回確かめる)
endpoint=$(aws ec2 modify-instance-metadata-options --region "$region" --instance-id "$instance_id" --http-endpoint disabled \
  --query InstanceMetadataOptions.HttpEndpoint --output text)
if [[ "$endpoint" != disabled ]]; then
  echo "The request to disable IMDS was not accepted: $endpoint" >&2
  exit 1
fi
imds_alive() { curl -fsS -m 2 -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' > /dev/null 2>&1; }
# 一時的な失敗を止まったと取り違えないよう、5 回続けて届かなくなるまで待つ
down=0
for _ in $(seq 90); do
  if imds_alive; then down=0; else down=$((down + 1)); fi
  ((down >= 5)) && break
  sleep 1
done
if ((down < 5)); then
  echo "Could not disable IMDS" >&2
  exit 1
fi

# runner は cloud-init とは別の systemd の unit で動かす。cloud-init の unit は KillMode=process で、shutdown の
# SIGTERM が子の runner に届かず、network が止まってから runner が消える (GitHub はジョブを失敗にするまで 10 分ほどかかる)。
# 別の unit を network-online.target の後に置くと、Spot の中断などの shutdown で network より先に止まり、
# 見張り (KillMode=mixed で SIGTERM を受けるのは見張りだけ) が runner に渡して、runner がジョブの失敗を GitHub に伝えられる。
# 止まるのを待つ時間は runner の service の雛形と同じ 5 分。cloud-init の unit と同じく、ジョブの中の OOM で unit ごと
# 止めず (OOMPolicy=continue)、タスクの数も絞らない (TasksMax=infinity)。
# --wait で runner の終了 (ジョブの終了か見張りの時間切れ) を待ち、EXIT の trap で instance を止める。
# 説明を書かないとコマンド (JIT config を含む) が unit の説明になり、起動のメッセージでコンソール出力に出るので、説明を書く。
# 見張りの出力はコンソールにも出す。環境変数は systemd が足すものを env -i で消し、GitHub-hosted runner と同じような PATH と locale を渡す
systemd-run --unit=github-runner --description="GitHub Actions runner" --wait --collect --quiet \
  --uid=runner --working-directory=/home/runner \
  --property=After=network-online.target --property=Wants=network-online.target \
  --property=KillMode=mixed --property=TimeoutStopSec=5min \
  --property=OOMPolicy=continue --property=TasksMax=infinity \
  --property=StandardOutput=journal+console --property=StandardError=journal+console \
  /usr/bin/env -i HOME=/home/runner USER=runner LANG=C.UTF-8 PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin \
  RUNNER_MANUALLY_TRAP_SIG=1 RUNNER_IDLE_TIMEOUT_SECONDS="$RUNNER_IDLE_TIMEOUT_SECONDS" \
  /usr/local/bin/runner-supervise "$jit_config" || true
