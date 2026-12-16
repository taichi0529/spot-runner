#!/usr/bin/env bash
# npm pack したパッケージを、esbuild も Docker も無い空の CDK app に入れて synth する (npm run test:pack)。
#
#   scripts/pack-test.sh [aws-cdk-lib の版 ...]
#
# 版を省くと、peerDependencies の下限と、repo で使っている版の 2 つで確かめる。
# 使う人の app は TypeScript とみなし、パッケージの型定義で型検査してから synth する。cdk init の tsconfig より厳しく、
# skipLibCheck を付けず @types/node も入れない (lib の esnext.disposable は新しい aws-cdk-lib の型定義が使う)。
# 実際の AWS には触らない (認証情報も要らない)。npm に publish もしない
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() {
  echo "pack-test: $*" >&2
  exit 1
}

pkg() {
  node -p "require('$root/package.json').$1"
}

if [ "$#" -gt 0 ]; then
  cdk_lib_versions=("$@")
else
  # "^2.224.0" の形の下限から記号を外す
  cdk_lib_versions=("$(pkg "peerDependencies['aws-cdk-lib']" | tr -d '^~>= ')" "$(pkg "devDependencies['aws-cdk-lib']")")
fi

# 1. tarball を作る。npm の ignore-scripts が有効だと prepack が走らないので、ビルドは明示して流す
(cd "$root" && npm run build --silent && npm pack --ignore-scripts --pack-destination "$work" --silent > /dev/null)
tarball=$(ls "$work"/*.tgz)
echo "pack-test: packed $(basename "$tarball")"

# 2. 中身: 動かすのに要るものだけが入っている
tar -tzf "$tarball" | sed 's|^package/||' | sort > "$work/contents.txt"
required=(package.json LICENSE README.md README.ja.md dist/lib/index.js dist/lib/index.d.ts dist/cli.js runner/supervise.sh runner/ec2/install.sh)
for name in $(node -p "require('$root/dist/lib/assets.js').LAMBDA_BUNDLES.join(' ')"); do
  required+=("dist/lambda-bundles/$name/index.js")
done
for file in "${required[@]}"; do
  grep -qxF "$file" "$work/contents.txt" || fail "$file is missing from the package"
done
if grep -E '(^|/)(test|examples|scripts|node_modules|cdk\.out)(/|$)|\.tgz$|\.ts$' "$work/contents.txt" | grep -vE '\.d\.ts$'; then
  fail 'the package contains files that are not needed at run time (listed above)'
fi
echo "pack-test: $(wc -l < "$work/contents.txt" | tr -d ' ') files in the package"

# synth が esbuild か Docker を呼んだら失敗するよう、同じ名前の必ず失敗するコマンドを PATH の先頭に置く
mkdir "$work/bin"
for cmd in esbuild docker; do
  printf '#!/bin/sh\necho "%s must not be called" >&2\nexit 1\n' "$cmd" > "$work/bin/$cmd"
  chmod +x "$work/bin/$cmd"
done

for cdk_lib in "${cdk_lib_versions[@]}"; do
  echo "pack-test: aws-cdk-lib@$cdk_lib"
  app="$work/app-$cdk_lib"
  mkdir "$app"
  cat > "$app/package.json" <<'EOF'
{ "name": "consumer", "version": "0.0.0", "private": true }
EOF
  cat > "$app/tsconfig.json" <<'EOF'
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "lib": ["es2022", "esnext.disposable"],
    "strict": true,
    "types": []
  },
  "files": ["app.ts"]
}
EOF
  cat > "$app/app.ts" <<'EOF'
import { App } from 'aws-cdk-lib';
import { RunnerStack, type RunnerConfig } from 'spot-runner';

const config: RunnerConfig = { github: { owner: 'my-org', repo: 'my-repo' } };
const app = new App();
new RunnerStack(app, 'MyRunner', { env: { region: 'us-west-2' }, config });
EOF
  (
    cd "$app"
    npm install --no-audit --no-fund --loglevel=error \
      "aws-cdk-lib@$cdk_lib" "constructs@$(pkg "devDependencies.constructs")" \
      "aws-cdk@$(pkg "devDependencies['aws-cdk']")" "typescript@$(pkg "devDependencies.typescript")" "$tarball"
    [ ! -e node_modules/esbuild ] || fail 'esbuild was installed with the package'
    PATH="$work/bin:$PATH"
    npx tsc
    npx cdk synth --app 'node app.js' --quiet --no-notices
    # まとめた Lambda が asset として cdk.out に入っている
    [ -n "$(find cdk.out -path '*/asset.*/index.js' -print -quit)" ] || fail 'no Lambda asset in cdk.out'
    # grep -q で途中で読むのをやめると、pipefail の下で書き手の SIGPIPE が失敗に数えられるので、出力を受けてから調べる
    help=$(npx spot-runner --help)
    grep -q '^Usage: spot-runner' <<< "$help" || fail 'npx spot-runner --help did not print the usage'
  )
done
echo 'pack-test: ok'
