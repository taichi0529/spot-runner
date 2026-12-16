#!/usr/bin/env node
// ライブラリを使う最小の CDK app。使う人の app では '../lib' の代わりに 'spot-runner' から import する
import { App } from 'aws-cdk-lib';
import { RunnerStack } from '../lib';

const app = new App();
new RunnerStack(app, 'MyRunner', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'us-west-2' },
  config: { github: { owner: 'my-org', repo: 'my-repo' } },
});
