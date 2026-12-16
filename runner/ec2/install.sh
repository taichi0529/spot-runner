# ec2 の runner の AMI を作る処理 (EC2 Image Builder の build で動かす)。Ubuntu 24.04 と Amazon Linux 2023 の両方で使う。
# CDK が先頭に設定 (RUNNER_VERSION / RUNNER_ARCH / RUNNER_SHA256 / AWS_CLI_VERSION / AWS_CLI_SHA256) と、
# supervise.sh を /usr/local/bin/runner-supervise に書き出す処理を足す。
# 起動のたびに要る処理 (JIT config の読み込み・IMDS の停止・runner の起動) は user-data.sh でする
set -euo pipefail

. /etc/os-release
case "$ID" in
  ubuntu)
    # 起動処理やジョブの apt と取り合わないよう、自動更新を止める (GitHub-hosted runner も止めている)
    systemctl disable --now apt-daily.timer apt-daily-upgrade.timer > /dev/null 2>&1 || true
    systemctl stop apt-daily.service apt-daily-upgrade.service unattended-upgrades.service > /dev/null 2>&1 || true
    # installdependencies.sh やジョブの apt-get も、ロックが空くのを待つようにする
    echo 'DPkg::Lock::Timeout "300";' > /etc/apt/apt.conf.d/99lock-timeout
    export DEBIAN_FRONTEND=noninteractive
    # 一覧の更新のロックは DPkg::Lock::Timeout では待たないので、失敗したら繰り返す
    for attempt in 1 2 3 4 5 6; do
      apt-get -q update && break
      ((attempt < 6)) || exit 1
      sleep 10
    done
    # 作るたびに OS のセキュリティ更新を取り込む (週 1 回作り直す)
    apt-get -q -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold upgrade -y
    # libatomic1 は Node.js の一部の版 (pnpm の単体版など) が要る
    apt-get -q install -y docker.io git unzip libatomic1
    ;;
  amzn)
    # AL2023 は既定ではリポジトリの版が AMI の版に固定されている。最新の版の更新を取り込む
    dnf upgrade -y -q --releasever=latest
    # installdependencies.sh は Amazon Linux を知らないので、.NET の依存を自分で入れる
    # libatomic は Node.js の一部の版 (pnpm の単体版など) が要る
    dnf install -y -q --releasever=latest docker git unzip libatomic libicu krb5-libs openssl-libs zlib
    systemctl enable docker
    ;;
  *)
    echo "Unsupported OS: $ID" >&2
    exit 1
    ;;
esac

# AWS CLI (JIT config の secret を読むため。AL2023 にも入っているが、版をそろえる)
arch=$(uname -m)
curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-${arch}-${AWS_CLI_VERSION}.zip" -o /tmp/awscliv2.zip
echo "${AWS_CLI_SHA256}  /tmp/awscliv2.zip" | sha256sum -c -
unzip -q /tmp/awscliv2.zip -d /tmp
/tmp/aws/install --update
rm -rf /tmp/aws /tmp/awscliv2.zip

# runner (GitHub-hosted runner と同じく、ジョブから sudo と docker を使える)
id runner > /dev/null 2>&1 || useradd -m -s /bin/bash runner
usermod -aG docker runner
echo 'runner ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/runner
chmod 440 /etc/sudoers.d/runner
cd /home/runner
curl -fsSL "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-linux-${RUNNER_ARCH}-${RUNNER_VERSION}.tar.gz" -o runner.tar.gz
echo "${RUNNER_SHA256}  runner.tar.gz" | sha256sum -c -
tar xzf runner.tar.gz
rm runner.tar.gz
if [[ "$ID" == ubuntu ]]; then
  ./bin/installdependencies.sh
fi
chown -R runner:runner /home/runner
