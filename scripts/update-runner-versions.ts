/**
 * lib/providers/runner-versions.ts の版とハッシュを最新にする。
 *
 *   npm run update-runner-versions [-- --summary=<変更の一覧を書くファイル>]
 *
 * 1. runner・AWS CLI・composer・php-builder の最新の版を、公開されている取得先から集める
 * 2. ファイルを落として SHA-256 を計算し、公開されているハッシュがあれば照らし合わせる (違えば何も書き換えずに失敗する)
 * 3. 差があるときだけ runner-versions.ts を書き換える (すでに最新なら何もしない)
 *
 * 環境変数 GITHUB_TOKEN があれば api.github.com の呼び出しに使う (rate limit を避けるため。無くても動く)。
 * 週 1 回 .github/workflows/update-runner-versions.yml が流し、差があれば PR を作る
 */
import { readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { applyVersions, fetchLatestVersions } from './latest-versions';

const VERSIONS_FILE = path.join(__dirname, '..', 'lib', 'providers', 'runner-versions.ts');

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { summary: { type: 'string' } } });
  // 集め終わってから書き換える (途中で失敗したら、ファイルには触れない)
  const versions = await fetchLatestVersions(fetch, { githubToken: process.env.GITHUB_TOKEN || undefined });
  const current = await readFile(VERSIONS_FILE, 'utf8');
  const { source, changes } = applyVersions(current, versions);
  const lines = changes.map((change) => `- ${change.name}: \`${change.from}\` -> \`${change.to}\``);
  // php-builder は main の先頭に追従するので、レビューする人が中身の差を見られるようにする
  const phpBuilder = changes.find((change) => change.name === 'PHP_BUILDER_COMMIT');
  if (phpBuilder) {
    lines.push(`- php-builder changes: https://github.com/shivammathur/php-builder/compare/${phpBuilder.from}...${phpBuilder.to}`);
  }
  // summary を先に書く (書けなかったときに runner-versions.ts だけ書き換わった状態にしない)
  if (values.summary) {
    await writeFile(values.summary, lines.map((line) => `${line}\n`).join(''));
  }
  if (changes.length === 0) {
    console.log('runner-versions.ts is already up to date.');
  } else {
    await writeFile(VERSIONS_FILE, source);
    console.log(`Updated runner-versions.ts:\n${lines.join('\n')}`);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
