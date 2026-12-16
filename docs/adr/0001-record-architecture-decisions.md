# 0001. 設計の決定を ADR に残す

- 日付: 2026-12-13
- 状態: 承認

## Context

この repository は、private の元の実装を、だれでも使える construct ライブラリに作り直している。作り直しの途中で、配る形、config の既定値、public の repository での CI の回し方など、あとから理由が分からなくなる決定がいくつもあった。決定は会話と issue に散らばっていて、コードを読んでも理由は分からない。

## Decision

設計の決定を `docs/adr/` に 1 件 1 ファイルで残す。

- ファイル名は `NNNN-<kebab-case>.md`。番号は 4 桁の連番で、使い回さない。
- 見出しは Context / Decision / Consequences の 3 つ。先頭に日付と状態を書く。
- 状態は `提案` / `承認` / `置き換え (NNNN)` のどれか。決定を変えるときは古い ADR を書き換えず、新しい ADR を足して古い方の状態を `置き換え` にする。
- 本文は日本語で書く。

## Consequences

- 決定の理由と、選ばなかった案を、コードと同じ場所で追える。
- workflow-cc の `implement-issue` は `docs/adr/` を見つけると、実装中に出た構造上の決定を ADR の案として出す。
- README は英語なので、英語しか読めない人には ADR が読めない。外から読まれる量が増えたら、英語にするかを別の ADR で決める。
