# 0006. この repository の CI は GitHub-hosted の runner で動かし、自分の runner の対象にしない

- 日付: 2026-12-07
- 状態: 承認

## Context

このライブラリで立てた runner を、この repository 自身の CI に使えば、手元で動作を確かめられる。しかし public の repository では、fork から来た PR が workflow の `runs-on` を自由に書ける。この repository を runner の対象にすると、だれかのコードが自分の AWS の上で、instance role の権限を持って動く。

## Decision

- この repository の CI は GitHub-hosted の runner で動かす。
- このライブラリで立てた runner の登録先に、この repository を入れない。
- 実際の AWS を使う E2E は、別の private の repository から流す。そのための workflow は、テンプレートとして配る (#13)。

## Consequences

- fork の PR から自分の AWS に触られることがない。
- この repository の CI は synth とテストまでで、実際に runner が立つかは確かめない。実機での確認は private の repository で別に行う。
- README で、使う人にも「public の repository を runner の対象にしない」ことを伝える (#11)。
- CI には、`.github/workflows/` に `self-hosted` と書いた workflow があると落ちる検査がある (#3)。これはうっかり書いたときに気づくための lint で、防御ではない。`pull_request` では PR 側の workflow が使われるので、fork はこの検査を消せるし、別の workflow を足せる。検査が落ちても、ほかの workflow の job は queue に入る。式 (`fromJSON(vars.X)`)、`runs-on: group:`、外部の reusable workflow の形も拾わない。防御は、runner の登録先にこの repository を入れないことと、fork の PR の workflow 実行に承認を求める repository の設定が担う。
