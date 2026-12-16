// ライブラリの入口。使う人の app はここから export したものだけを import する。
// 使う人の app の feature flag がこのライブラリにも効くが、特定の flag には頼らない
// (flag を何も書かない app でも、cdk init で作った新しい app の flag でも synth できることを test/runner-stack.test.ts で確かめている)
export { RunnerStack, type RunnerStackProps } from './runner-stack';
export type { RunnerVpc } from './providers/network';
export type { Architecture, Ec2ImageConfig, Ec2ImageEntry, Ec2Os, RunnerConfig, RunnerSize } from './config';
