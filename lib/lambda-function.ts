import { Duration, RemovalPolicy } from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';
import { lambdaBundleDir, type LambdaBundle } from './assets';

export interface NodeFunctionOptions {
  /** まとめた Lambda の名前 (lambda/ のファイル名から .ts を除いたもの) */
  readonly entry: LambdaBundle;
  /** エクスポートしている関数の名前 (既定は handler) */
  readonly handler?: string;
  readonly environment?: Record<string, string>;
  readonly timeout: Duration;
  /** ロググループの construct の id (既定は `${id}Logs`) */
  readonly logGroupId?: string;
}

/** ビルドのときに esbuild でまとめた lambda/ の Node.js 24 (arm64) の関数。ログは 1 か月で消す */
export function createNodeFunction(scope: Construct, id: string, options: NodeFunctionOptions): lambda.Function {
  return new lambda.Function(scope, id, {
    code: lambda.Code.fromAsset(lambdaBundleDir(options.entry)),
    handler: `index.${options.handler ?? 'handler'}`,
    runtime: lambda.Runtime.NODEJS_24_X,
    architecture: lambda.Architecture.ARM_64,
    memorySize: 256,
    timeout: options.timeout,
    environment: options.environment,
    logGroup: new logs.LogGroup(scope, options.logGroupId ?? `${id}Logs`, { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY }),
  });
}
