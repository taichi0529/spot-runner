#!/bin/bash
# 1 ジョブだけの runner を動かす。ジョブが来ないまま RUNNER_IDLE_TIMEOUT_SECONDS (既定 30 分) たったら止める。
# runner はジョブを区別せず同じラベルの待ちジョブを取るため、起動を待つ間に目当てのジョブがキャンセルされたり
# 別の runner に取られたりすると、ジョブの来ない runner が残り task / instance が止まらない。
# GitHub の割り当てが遅れることもあるので、時間は長めに取る (空いた task / instance の費用は 30 分で数セント)
set -uo pipefail

idle_timeout=${RUNNER_IDLE_TIMEOUT_SECONDS:-1800}
runner=
stop_requested=
idle_stopped=

# Spot の中断や停止の SIGTERM を runner に渡す (run.sh は RUNNER_MANUALLY_TRAP_SIG で受けて止まる)。
# runner を起動する前に届いたら、起動した直後に渡す
# 自分で止めている最中なら重ねて送らない (run.sh は 2 回目の SIGTERM で listener の終了を待たずに終わる)
trap 'stop_requested=1; [[ -n "$runner" && -z "$idle_stopped" ]] && kill -TERM "$runner" 2> /dev/null' TERM INT

# ジョブ制御なしでバックグラウンドに回すと、子孫のプロセスは SIGINT を無視したまま起動する。
# run.sh は SIGTERM を受けると listener に SIGINT を送って止めるので、それが届くようジョブ制御を有効にして起動する
set -m
./run.sh --jitconfig "$1" &
runner=$!
set +m
[[ -n "$stop_requested" ]] && kill -TERM "$runner" 2> /dev/null

# ジョブを受け取ると Runner.Worker が起動する。割り当てから Worker の起動までの数秒に重なると、
# そのジョブも止めてしまうが、時間を長く取っているので起きにくい
waited=0
while kill -0 "$runner" 2> /dev/null && ! pgrep -f Runner.Worker > /dev/null; do
  # 外から止められていれば、その終了を待つ
  if ((waited >= idle_timeout)) && [[ -z "$stop_requested" ]]; then
    echo "No job arrived (or could not connect to GitHub) within ${idle_timeout} seconds, stopping the runner" >&2
    idle_stopped=1
    kill -TERM "$runner" 2> /dev/null
    break
  fi
  # trap がすぐ動くよう、sleep はバックグラウンドで待つ
  sleep 5 &
  wait $!
  waited=$((waited + 5))
done

# runner が終わるまで待つ。trap で wait が中断されたら (128 より大きい値) 待ち直す。
# 終わった子の終了コードは bash が覚えているので、ループの前に終わっていても取れる
while true; do
  wait "$runner"
  status=$?
  if ((status <= 128)) || ! kill -0 "$runner" 2> /dev/null; then
    break
  fi
done
# 自分で止めたときは正常終了にする (失敗した task と見分けられるように)
[[ -n "$idle_stopped" ]] && exit 0
exit "$status"
