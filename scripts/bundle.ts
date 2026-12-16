/**
 * パッケージに入れる JavaScript のうち、esbuild でまとめるものを作る (npm run build の前半。後半は tsc が dist/lib を出す)。
 *
 * - Lambda: dist/lambda-bundles/<名前>/index.js。construct はこれを asset として使うので、使う人の synth に esbuild も Docker も要らない
 * - CLI: dist/cli.js (package.json の bin)。依存は bundle せず、package.json の dependencies から読む
 */
import { build, type BuildOptions } from 'esbuild';
import { readdir, rm } from 'node:fs/promises';
import * as path from 'node:path';
import { LAMBDA_BUNDLE_ROOT, LAMBDA_BUNDLES, PACKAGE_ROOT } from '../lib/assets';

/**
 * 古い出力を残さない (dist/ は files でまるごとパッケージに入る)。
 * まとめた Lambda (index.js) は、jest や synth が別のプロセスで読んでいることがあるので消さずに上書きし、
 * 消した Lambda のディレクトリと index.js 以外のファイルだけ取り除く。tsc と CLI の出力はテストも例の app も読まないので消して作り直す
 */
async function removeStaleOutputs(): Promise<void> {
  const dist = path.join(PACKAGE_ROOT, 'dist');
  const keep = new Set([path.basename(LAMBDA_BUNDLE_ROOT)]);
  const entries = await readdir(dist).catch(() => []);
  await Promise.all(entries.filter((name) => !keep.has(name)).map((name) => rm(path.join(dist, name), { recursive: true, force: true })));
  const bundles = new Set<string>(LAMBDA_BUNDLES);
  const built = await readdir(LAMBDA_BUNDLE_ROOT).catch(() => []);
  await Promise.all(built.filter((name) => !bundles.has(name)).map((name) => rm(path.join(LAMBDA_BUNDLE_ROOT, name), { recursive: true, force: true })));
  // 残す bundle のディレクトリも index.js だけにする (ディレクトリごと asset になり、パッケージにも入る)
  for (const name of LAMBDA_BUNDLES) {
    const dir = path.join(LAMBDA_BUNDLE_ROOT, name);
    const files = await readdir(dir).catch(() => []);
    await Promise.all(files.filter((file) => file !== 'index.js').map((file) => rm(path.join(dir, file), { recursive: true, force: true })));
  }
}

const common: BuildOptions = {
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  logLevel: 'warning',
};

async function main(): Promise<void> {
  await removeStaleOutputs();
  await Promise.all([
    ...LAMBDA_BUNDLES.map((name) =>
      build({
        ...common,
        entryPoints: [path.join(PACKAGE_ROOT, 'lambda', `${name}.ts`)],
        outfile: path.join(LAMBDA_BUNDLE_ROOT, name, 'index.js'),
        // Lambda の Node.js 24 の runtime にある AWS SDK を使う (NodejsFunction の既定と同じ)
        external: ['@aws-sdk/*'],
      }),
    ),
    build({
      ...common,
      entryPoints: [path.join(PACKAGE_ROOT, 'scripts', 'cli.ts')],
      outfile: path.join(PACKAGE_ROOT, 'dist', 'cli.js'),
      packages: 'external',
      banner: { js: '#!/usr/bin/env node' },
    }),
  ]);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
