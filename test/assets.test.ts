import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunnerStack } from '../lib';
import { findPackageRoot, LAMBDA_BUNDLES, lambdaBundleDir, PACKAGE_ROOT } from '../lib/assets';
import { RUNNER_DIR } from '../lib/providers/runner-versions';

describe('パッケージの中の場所', () => {
  test('npm から入れたときの dist/lib からも、パッケージのルートを見つける', () => {
    const root = mkdtempSync(join(tmpdir(), 'spot-runner-'));
    try {
      const pkg = join(root, 'node_modules', 'spot-runner');
      mkdirSync(join(pkg, 'dist', 'lib', 'providers'), { recursive: true });
      writeFileSync(join(pkg, 'package.json'), '{}');
      expect(findPackageRoot(join(pkg, 'dist', 'lib'))).toBe(pkg);
      expect(findPackageRoot(join(pkg, 'dist', 'lib', 'providers'))).toBe(pkg);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('repo では lib/ の上がルートで、runner/ とビルドした Lambda がある', () => {
    expect(PACKAGE_ROOT).toBe(join(__dirname, '..'));
    expect(RUNNER_DIR).toBe(join(PACKAGE_ROOT, 'runner'));
    expect(existsSync(join(RUNNER_DIR, 'ec2', 'install.sh'))).toBe(true);
    // npm test は jest の前に npm run build を流す。lambdaBundleDir は index.js が無ければ投げる
    for (const name of LAMBDA_BUNDLES) {
      expect(() => lambdaBundleDir(name)).not.toThrow();
    }
  });
});

test('スタックの Lambda は、まとめ済みの index.js を使い、synth のときにまとめない', () => {
  const template = Template.fromStack(new RunnerStack(new App(), 'Test', { config: { github: { owner: 'my-org', repo: 'my-repo' } } }));
  const handlers = Object.values(template.findResources('AWS::Lambda::Function', { Properties: { Runtime: 'nodejs24.x', MemorySize: 256 } })).map(
    (r) => r.Properties.Handler as string,
  );
  expect(handlers.sort()).toEqual(
    ['index.handler', 'index.handler', 'index.handler', 'index.handler', 'index.interruptedHandler', 'index.waiterHandler'].sort(),
  );
});
