import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * package.json がある最初の祖先 (= パッケージのルート)。
 * repo では lib/ の 1 つ上、npm から入れたときは dist/lib/ の 2 つ上になるので、深さを決め打ちしない
 */
export function findPackageRoot(start: string): string {
  let dir = start;
  while (!fs.existsSync(path.join(dir, 'package.json'))) {
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(`Could not find package.json above ${start}`);
    }
    dir = parent;
  }
  return dir;
}

export const PACKAGE_ROOT = findPackageRoot(__dirname);

/**
 * ビルドのときに esbuild でまとめる Lambda (lambda/<名前>.ts)。まとめたものは dist/lambda-bundles/<名前>/index.js に置き、
 * construct はそれを asset として使う (使う人の synth に esbuild も Docker も要らない)
 */
export const LAMBDA_BUNDLES = ['image-cleanup', 'reaper', 'runner', 'spot-rerun', 'subnet-check', 'webhook'] as const;

export type LambdaBundle = (typeof LAMBDA_BUNDLES)[number];

export const LAMBDA_BUNDLE_ROOT = path.join(PACKAGE_ROOT, 'dist', 'lambda-bundles');

/** まとめた Lambda の置き場所。無ければ (repo でビルドしていなければ) 分かるように失敗する */
export function lambdaBundleDir(name: LambdaBundle): string {
  const dir = path.join(LAMBDA_BUNDLE_ROOT, name);
  if (!fs.existsSync(path.join(dir, 'index.js'))) {
    throw new Error(`The Lambda bundle ${name} is missing at ${dir}. Run "npm run build" first`);
  }
  return dir;
}
