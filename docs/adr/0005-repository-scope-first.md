# 0005. runner の登録先は repository を先に作り、organization は形だけ空ける

- 日付: 2026-12-07
- 状態: 承認 (同じ owner の複数の repository は [0016](0016-multiple-repositories-per-stack.md) で 1 つのスタックに登録できるようにした)

## Context

GitHub の self-hosted runner は、repository か organization に登録する。元の実装は repository だけに対応している。organization に対応するには、GitHub App の権限、JIT config を取る API、webhook の受け方、runner group の扱いが変わる。

## Decision

- 先に repository への登録を、汎用化した形で仕上げる。
- config の形は、あとで organization を足せるように空けておく (#6)。organization の実装はしない。

## Consequences

- 初めの版は repository ごとにスタックを立てる必要がある。
- organization に対応するときに config の形を壊さずに済む。
- organization の需要がはっきりしたら、別の issue と ADR で扱う。
