# config の ami に書いた AMI (このライブラリが作らない AMI) の起動のときに、user-data.sh の前で動かす。
# AMI が起動に要るものを持っているかを確かめ、足りないものをすべてコンソール出力に書いてから instance を止める
# (cloud-init の出力として残り、terminate の後もしばらく読める)。JIT config はまだ読んでいない。
# CDK が先頭に設定 (ROOT_DEVICE: launch template の root volume のデバイス名) と、supervise.sh を /usr/local/bin/runner-supervise に書き出す処理を足す。
# Image Builder が作る AMI は AMI を作るときの test で同じものを確かめているので、これを動かさない (ec2-image.ts の test と合わせる)。
# 要るものを変えたら、config の ami の説明も合わせる
set -uo pipefail

# instance を止める (launch template で shutdown は terminate にしてある)。shutdown が無い AMI でも止まるよう、ほかの方法も試す
halt_instance() {
  shutdown -h now 2> /dev/null || systemctl poweroff 2> /dev/null || poweroff 2> /dev/null
}
# 確認が固まっても取り残されないよう、止める時刻を先に決めておく (確認が通れば、user-data.sh がそこから 7 時間で予約し直す)
shutdown -h +420 > /dev/null 2>&1 || true

missing=()
for tool in curl aws docker sudo pgrep timeout systemctl systemd-run shutdown; do
  command -v "$tool" > /dev/null || missing+=("the $tool command")
done
# user-data.sh は curl の --retry-all-errors (7.71 から) を使う
curl_retry=(--retry 10 --retry-delay 3)
if command -v curl > /dev/null; then
  if [[ "$(curl --help all 2> /dev/null)" == *--retry-all-errors* ]]; then
    curl_retry+=(--retry-all-errors)
  else
    missing+=('curl 7.71 or later (--retry-all-errors)')
  fi
fi
# runner ユーザーで動かして確かめる (root の目では、持ち主や権限、.NET の依存の問題が見えない)。固まっても止まるよう時間を区切る
as_runner=
if ! id runner > /dev/null 2>&1; then
  missing+=('the runner user')
elif command -v sudo > /dev/null && command -v timeout > /dev/null; then
  as_runner=1
fi
# runner-supervise は CDK が直前に書き出す。書けない AMI では無いか空になる (読み取り専用で AMI に古いファイルがあると、それが残って通る)
if [[ -n "$as_runner" ]]; then
  timeout -k 5 60 sudo -u runner test -x /usr/local/bin/runner-supervise -a -s /usr/local/bin/runner-supervise ||
    missing+=('/usr/local/bin/runner-supervise that the runner user can run (could not write it)')
fi
# user-data.sh は runner を systemd-run の unit で動かす (OOMPolicy は systemd 243 から。PID 1 の systemd と D-Bus も要る)。同じ形で動かして確かめる
if [[ -n "$as_runner" ]] && command -v systemd-run > /dev/null; then
  timeout -k 5 60 systemd-run --wait --collect --quiet --uid=runner --working-directory=/ \
    --property=KillMode=mixed --property=TimeoutStopSec=5min --property=OOMPolicy=continue --property=TasksMax=infinity \
    /usr/bin/env -i true > /dev/null 2>&1 ||
    missing+=('systemd 243 or later that can run the runner as a unit (systemd-run --wait failed)')
fi
if [[ ! -e /home/runner/run.sh || ! -e /home/runner/bin/Runner.Listener ]]; then
  missing+=('the GitHub Actions runner extracted to /home/runner')
elif [[ -n "$as_runner" ]]; then
  timeout -k 5 60 sudo -u runner test -x /home/runner/run.sh || missing+=('/home/runner/run.sh that the runner user can run')
  timeout -k 5 60 sudo -u runner /home/runner/bin/Runner.Listener --version > /dev/null 2>&1 ||
    missing+=('a runner that the runner user can run (Runner.Listener --version failed)')
fi
if [[ -n "$as_runner" ]] && command -v docker > /dev/null; then
  # Docker の daemon は起動の途中で立ち上がることがあるので、しばらく待つ
  docker_ready=
  for _ in $(seq 30); do
    if timeout -k 5 10 sudo -u runner docker info > /dev/null 2>&1; then
      docker_ready=1
      break
    fi
    sleep 2
  done
  [[ -n "$docker_ready" ]] || missing+=('a Docker daemon that the runner user can use (docker info failed)')
fi
# root のデバイス名が違うと、launch template の 30 GB の volume が root にならず、空の volume が足されるだけになる
if command -v curl > /dev/null; then
  token=$(curl -fsS -m 5 "${curl_retry[@]}" -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' || true)
  root_device=$(curl -fsS -m 5 "${curl_retry[@]}" -H "X-aws-ec2-metadata-token: $token" http://169.254.169.254/latest/meta-data/block-device-mapping/root || true)
  if [[ -z "$root_device" ]]; then
    missing+=('access to the instance metadata (could not read the root device from IMDS)')
  elif [[ "${root_device#/dev/}" != "${ROOT_DEVICE#/dev/}" ]]; then
    missing+=("the root device ${ROOT_DEVICE} (the root device of the AMI is ${root_device}; set os to match it)")
  fi
fi
if ((${#missing[@]} > 0)); then
  echo 'The AMI does not have what the ec2 runner needs. Missing:' >&2
  printf -- '- %s\n' "${missing[@]}" >&2
  halt_instance || echo 'Could not stop the instance (no shutdown, systemctl poweroff or poweroff)' >&2
  exit 1
fi
