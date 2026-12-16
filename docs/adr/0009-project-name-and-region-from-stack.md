# 0009. projectName はスタックの名前から、リージョンはスタックの env.region から取る

- 日付: 2026-12-13
- 状態: 承認

## Context

construct ライブラリにすると ([0002](0002-distribute-as-construct-library.md))、使う人は自分の app で `new RunnerStack(app, 'Name', { env, config })` と書く。元の実装の config には `projectName` と `region` があり、スタックの名前や `env.region` と同じことを 2 か所に書かせることになる。2 つが食い違ったときに、どちらが正しいかも決まらない。

GitHub App を作るスクリプトも、元は config を読んで owner、repo、projectName を知っていた。ライブラリになると、スクリプトから使う人の config は見えない。

## Decision

- `projectName` を省略したら、スタックの名前を使う。projectName の制約 (長さ、使える文字) は今までどおり確かめ、スタックの名前が合わなければエラーにする。
- リージョンは CDK の標準の `env.region` だけを使う。`config.region` は消し、渡されたらエラーにする。AZ の検証も `env.region` を見る。
- スタックの出力に `ProjectName`、`GitHubOwner`、`GitHubRepo` を足す。
- GitHub App を作るスクリプトは `--profile`、`--stack`、`--region` を必ず受け取り、owner、repo、projectName をスタックの出力から読む。

## Consequences

- 使う人が書く名前は、スタックの名前 1 つで済む。
- スクリプトは環境変数や profile のリージョンに頼らない。リージョンを移す途中で、古いスタックの webhook や secret を書き換えることがない。
- スタックの名前を変えると、projectName (runner のラベルとタグ) も変わる。ラベルを保ちたい人は `projectName` を書く。
- 後続の config の項目 (#6〜#9) は、この形の上に足す。
