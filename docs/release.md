# リリースの手順

npm には手で publish する ([手で publish する](#手で-publish-する))。この文書は、パッケージの中身、版の付け方、手での出し方と、tag から publish する workflow の案をまとめたもの。
workflow はまだ有効にしていない (`.github/workflows/` には置いていない)。有効にするかどうかは、持ち主が決める。

## パッケージの中身

`npm pack` / `npm publish` で入るのは、`package.json` の `files` にあるものと、npm が必ず入れるもの (`package.json`、`README.md`、`LICENSE`) だけ。

| パス | 中身 |
|---|---|
| `dist/lib/` | construct の JavaScript と型定義 (`tsc -p tsconfig.build.json`) |
| `dist/lambda/` | `lib/` が import している `lambda/` のモジュール (登録先の型と環境変数の読み書き) |
| `dist/lambda-bundles/<名前>/index.js` | esbuild でまとめた Lambda。construct はこれを asset として使うので、使う人の synth に esbuild も Docker も要らない |
| `dist/cli.js` | `npx spot-runner` の CLI (`scripts/cli.ts` をまとめたもの) |
| `runner/` | AMI に入れるスクリプト |
| `README.ja.md` | 日本語の README |

`npm run build` が `dist/` を作り直す (`scripts/bundle.ts` が古い出力を消して esbuild でまとめ、そのあと tsc が `dist/lib` と `dist/lambda` を出す。まとめた Lambda は、別のプロセスの jest や synth が読んでいても困らないよう、消さずに上書きする)。
`npm test` は jest の前に `npm run build` を流す (テストの synth もまとめた Lambda を使う)。

`npm run test:pack` (`scripts/pack-test.sh`) は、tarball を作って次を確かめる。CI でも流している。

- 中身に要るものがあり、テスト・例・スクリプト・TypeScript のソース・`node_modules`・`cdk.out` が無い
- esbuild も Docker も無い (呼んだら失敗する) 空の CDK app に入れて、型検査 (skipLibCheck なし) と `cdk synth` が通る。aws-cdk-lib は `peerDependencies` の下限と、repo で使っている版の 2 つ
- `npx spot-runner --help` で使い方が出る

`peerDependencies` の `aws-cdk-lib` の下限 (`2.224.0`) は、Lambda に使う `Runtime.NODEJS_24_X` が入った版。

## 版の付け方

- [semver](https://semver.org/) に従う。公開の API は `lib/index.ts` から export しているもの (construct の props と config の形) と CLI のサブコマンドとオプション (docs/adr/0002)
- 1.0.0 までは 0.x で出す。0.x の間は、API を壊す変更で minor を、それ以外で patch を上げる
- 版の正は `package.json` の `version`。tag は `v<version>` (例: `v0.1.0`)
- 試しに出す版は `0.2.0-rc.0` のような pre-release にする。下の workflow は pre-release を dist-tag `next` で出す (`npm install spot-runner` では入らない)

上げ方:

1. ブランチで `npm version <patch|minor|major> --no-git-tag-version` を流し、`package.json` と `package-lock.json` の差分を PR にする
2. PR を main に merge する
3. main の merge commit に tag を付けて push する

   ```sh
   git switch main && git pull
   git tag v0.1.0
   git push origin v0.1.0
   ```

4. 手で publish する (下)。workflow を有効にした場合は、workflow が検査をして publish する

## 手で publish する

npm の 2FA を有効にしたアカウントで、tag を付けた commit を **新しく clone して** publish する。`files` はディレクトリごとの許可なので、手元の作業ツリーだと git が無視しているファイルが `runner/` などにあれば入ってしまう。

```sh
git clone --branch v0.1.0 --depth 1 https://github.com/<owner>/<repo>.git spot-runner-release
cd spot-runner-release
npm ci
npm run test:pack
npm publish --access public
```

- `<owner>` と `<repo>` は GitHub の repository の持ち主と名前。`v0.1.0` は出す版の tag。
- `npm run test:pack` が `npm run build` を流すので、`dist/` はそこでできる。npm の `ignore-scripts` が有効だと `npm publish` は `prepack` を流さないので、`test:pack` を飛ばさない。
- pre-release (`0.2.0-rc.0` など) は `npm publish --access public --tag next` で出す。
- 出したあと、`npm view spot-runner version` と、空の CDK app での `npm install spot-runner` で確かめる。clone したディレクトリは消してよい。

## tag から publish する workflow (案)

npm の trusted publishing (OIDC) を使う。npm の token を repository の secret に置かず、GitHub Actions が発行する短命の ID トークンで publish する。trusted publishing で publish すると、provenance (どの repository のどの workflow から作ったか) も自動で付く。

検査 (`check`) と publish (`publish`) は job を分ける。ID トークンは job の中のどの step からも取れるので、依存のコードを動かす job には `id-token: write` を付けない (`.github/workflows/update-runner-versions.yml` と同じ分け方)。

```yaml
# tag (v<version>) を push したら、検査をして npm に publish する。
# npm の trusted publishing (OIDC) を使うので、npm の token は secret に置かない。
# GitHub-hosted の runner で動かす (docs/adr/0006)。
#
# 依存のコード (npm ci・jest・cdk・pack-test が入れるもの) を動かす check は読み取りの権限だけで流し、tarball を作る。
# ID トークンを取れる publish は、check が作った tarball を publish するだけで、repository のコードも依存も動かさない
# (依存の 1 つが侵害されても、ID トークンに届かないように)。
name: Release

on:
  push:
    tags: ['v*.*.*']

permissions: {}

concurrency:
  group: release
  cancel-in-progress: false

jobs:
  check:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    permissions:
      contents: read
    outputs:
      tarball: ${{ steps.pack.outputs.tarball }}
      dist-tag: ${{ steps.tag.outputs.dist-tag }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
          # tag の commit が main にあるかを確かめるため
          fetch-depth: 0

      # リリースに使うので、cache は使わない (cache を汚されてもリリースに混ざらないように)
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 24

      # 打ち間違いを止める検査で、防御ではない (workflow は tag の commit のものが使われるので、書き換えれば外せる)。
      # 防御は environment の承認者と tag の ruleset が担う
      - name: Check the tag
        id: tag
        env:
          TAG: ${{ github.ref_name }}
        run: |
          version=$(node -p "require('./package.json').version")
          if [ "$TAG" != "v$version" ]; then
            echo "::error::The tag $TAG does not match the version in package.json ($version)."
            exit 1
          fi
          if ! git merge-base --is-ancestor "$GITHUB_SHA" origin/main; then
            echo "::error::The tag $TAG is not on main. Tag a commit on main."
            exit 1
          fi
          # pre-release (0.2.0-rc.0 など) は dist-tag next で出す
          if [[ "$version" == *-* ]]; then
            echo "dist-tag=next" >> "$GITHUB_OUTPUT"
          else
            echo "dist-tag=latest" >> "$GITHUB_OUTPUT"
          fi

      - run: npm ci

      - name: Type check
        run: npm run type-check

      - name: Test
        run: npm test

      - name: Synth (example app, no AWS credentials)
        run: npm run cdk -- synth --quiet

      - name: Package (npm pack, install into an empty CDK app, synth)
        run: npm run test:pack

      - name: Pack
        id: pack
        run: |
          npm run build
          tarball=$(npm pack --ignore-scripts --silent)
          echo "tarball=$tarball" >> "$GITHUB_OUTPUT"

      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: package
          path: ${{ steps.pack.outputs.tarball }}
          if-no-files-found: error
          retention-days: 7

  publish:
    needs: check
    runs-on: ubuntu-latest
    timeout-minutes: 10
    # 承認者を必須にした environment (下の「有効にする手順」の 4)。承認されるまで publish しない
    environment: npm
    permissions:
      # trusted publishing の ID トークンを発行する
      id-token: write
    steps:
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 24
          registry-url: https://registry.npmjs.org

      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        with:
          name: package

      # checkout も npm ci もしない。tarball を publish するだけなので、lifecycle の script も動かない。
      # trusted publishing には npm 11.5.1 以降が要る
      - name: Publish
        env:
          TARBALL: ${{ needs.check.outputs.tarball }}
          DIST_TAG: ${{ needs.check.outputs.dist-tag }}
        run: |
          npm --version
          npm publish "./$TARBALL" --access public --tag "$DIST_TAG"
```

### 有効にする手順

1. **`package.json` の `repository.url` を確かめる。** trusted publishing で付く provenance は、`repository.url` が publish した GitHub の repository と一致しないと npm に拒否される。repository を移したり名前を変えたりしたら、ここも直す
2. **repository が public であることを確かめる。** provenance は public の repository からしか付かない
3. **npm 側で trusted publisher を設定する。** npmjs.com のパッケージの Settings > Trusted Publisher で GitHub Actions を選び、次を入れる
   - Organization or user: repository の持ち主
   - Repository: repository の名前
   - Workflow filename: `release.yml`
   - Environment: `npm` (上の workflow の `environment` と同じ名前。environment を使わないなら空にし、workflow からも `environment` を消す)

   trusted publisher はパッケージごとの設定なので、npm にパッケージが出てから設定する (最初の版は [手で publish する](#手で-publish-する))。設定のあとは、パッケージの Settings > Publishing access で token での publish を禁止しておくとよい
4. **GitHub 側を設定する。**
   - Settings > Environments で `npm` を作り、Required reviewers に publish を承認する人を入れる (必須)。Deployment branches and tags は `v*` の tag だけに絞る
   - Settings > Rules で `v*` の tag の ruleset を作り、作成・更新・削除をできる人を絞る (だれでも tag を push できると、だれでも publish を始められる。更新と削除を絞らないと、tag を別の commit に付け替えられる)
   - workflow の中の「tag が main にあるか」の検査は打ち間違いを止めるためのもので、権限の境界にはならない。守りはこの 2 つの設定が担う
5. **上の YAML を `.github/workflows/release.yml` として置く。** action は commit の SHA で固定したまま、版を上げるときは今の CI (`.github/workflows/ci.yml`) と同じ SHA にそろえる
6. workflow で出す最初の版 (手で publish した版の次の版) を「版の付け方」の手順で tag して push し、npm に出たことと、パッケージのページに provenance が付いていることを確かめる
