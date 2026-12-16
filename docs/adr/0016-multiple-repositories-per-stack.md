# 0016. 1 つのスタックで、同じ owner の複数の repository に runner を登録する

- 日付: 2026-12-16
- 状態: 承認

## Context

[0005](0005-repository-scope-first.md) で、runner の登録先は repository から作り、スタックは repository ごとに立てることにした。repository が N 個なら、スタック (VPC、AMI のビルド、Lambda、Step Functions) も GitHub App も N 個になる。App の webhook の URL は 1 つなので、1 つの App を 2 つのスタックで分け合うこともできない。

個人のアカウントには organization の runner が無いので、organization への登録 (0005 で後回しにした形) は個人のアカウントの答えにならない。GitHub の側では、1 つの App を同じ owner の複数の repository に入れられ、installation は 1 つで済む。

## Decision

- config の `github` に `{ owner, repos: [...] }` を足す。`repo` と `repos` は片方だけ書ける。`repo` の形はそのまま使える。`repo` も `repos` も無い形は organization のために空けたままにする。
- runner はジョブの repository に登録する。webhook は一覧の repository のジョブだけを扱い (大文字と小文字を区別しない)、ジョブの repository を Step Functions の入力 (`repo`) で最後まで運ぶ。installation token はその repository だけに絞る。
- `runs-on` のラベルと、AMI やサイズなどの設定は、全部の repository で同じにする。repository ごとに変えるならスタックを分ける。
- `repos` は 20 個まで。reaper は 10 分ごとに repository ごとに token を取って runner の一覧を見る。一覧は Lambda の環境変数 (合計 4 KB) にも入る。
- runner の instance と root volume に `GitHubRepository=<owner>/<repo>` のタグを付ける (instant の CreateFleet の TagSpecifications は volume も受け付け、launch template の volume のタグと合わさる。2026-12-16 に確かめた)。repository ごとの費用を見るためと、reaper と Spot の中断の再実行が instance の repository を知るため。
- reaper は runner の一覧を repository ごとに読む。読めなかった repository (App を入れる前など) と、一覧に無い repository (外したもの。owner の違うタグも) の instance は止めない。タグの無い instance (前の版が起動したもの) は、全部の repository を読めたときだけ止める。ほかの repository の片付けは続け、失敗はアラームで知らせる。一覧にあって読めない repository の instance は、busy かを確かめられるまで何時間たっても止めない。一覧から外した repository の instance は GitHub で確かめられないので、起動から 7 時間 (instance が自分で止まる時間) を過ぎたものだけを止める。
- 一覧から外した repository の、deploy の前に始まった起動と待ち合わせは、GitHub を呼ばずに終える (失敗にすると、起動はアラームを鳴らし、待ち合わせは 24 時間やり直し続ける)。起動は、runner の状態を読まずに接続の期限まで待つ (接続したことにすると JIT config の secret を消し、起動中の runner を止めてしまう)。期限のあとも JIT config の secret は消さず (reaper が 60 分で消す)、遅れて起動した runner がジョブを取れるようにする。一覧の外には GitHub の API を向けないので、その runner の登録は残りうる。
- deploy の途中を壊さない。
  - repository が 1 つなら、Lambda の環境変数は前の版と同じ (`GITHUB_OWNER`、`GITHUB_REPO`) にし、2 つ以上のときだけ `GITHUB_REPOS` を足す。`GITHUB_REPO` は 1 つ目の repository にする。
  - 前の版の webhook が始めた実行 (`repo` が無い) には、state machine の先頭で 1 つ目の repository を入れる。Lambda も `repo` が無ければ 1 つ目に向ける。

## Consequences

- 個人のアカウントの repository を、1 つのスタックと 1 つの App で扱える。
- repository ごとに設定を変えられない。ラベルは全部の repository で同じになる。
- `repo` から `repos` に替えるときは、`repo` の repository を `repos` の 1 つ目にする必要がある。前の版の実行は 1 つ目に向くので、1 つ目を替えると、そのとき起動中の runner が取り残され、ジョブが queue に残ることがある (`validateConfig` は前の config を知らないので弾けない)。
- repository を足すときは App を先に入れ、外すときはその repository の run が終わってからにする (README)。
- organization への登録は、別の issue と ADR で扱う。そのときは `GitHubTargets` に organization の形を足す (`lambda/github-target.ts`)。
