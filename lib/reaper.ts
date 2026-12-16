import { Aws, Duration } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import type * as lambda from 'aws-cdk-lib/aws-lambda';
import type * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import type * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import { Construct } from 'constructs';
import { githubTargetEnvironment } from '../lambda/github-target';
import { resolveGitHubTargets, type GitHubConfig } from './config';
import { createNodeFunction } from './lambda-function';
import { jitSecretArns, jitSecretPrefix } from './orchestrator';
import { RUNNER_IDLE_TIMEOUT_SECONDS } from './providers/runner-versions';
import { tagRunnerProvider, type RunnerProviderTag } from './tags';

export interface ReaperProps {
  readonly github: GitHubConfig;
  readonly projectName: string;
  /** GitHub App の App ID と秘密鍵 (runner の登録を消すため) */
  readonly appSecret: secretsmanager.ISecret;
  /** runner の instance のタグ。このタグの instance だけを止める */
  readonly instanceTag: RunnerProviderTag;
  readonly runnerProviderTag: RunnerProviderTag;
  /** 失敗を見張る state machine と webhook Lambda */
  readonly stateMachine: sfn.IStateMachine;
  readonly webhookFunction: lambda.IFunction;
}

/** 片付けを動かす間隔 */
const INTERVAL = Duration.minutes(10);

/**
 * 取り残された runner の登録・EC2 instance・JIT config の secret を定期的に片付け、
 * オーケストレーターの失敗を CloudWatch アラームで見張る。アラームの通知先は RunnerStack が SNS トピックにまとめて付ける
 */
export class Reaper extends Construct {
  readonly function: lambda.IFunction;
  readonly alarms: readonly cloudwatch.Alarm[];

  constructor(scope: Construct, id: string, props: ReaperProps) {
    super(scope, id);
    tagRunnerProvider(this, props.runnerProviderTag);

    const fn = createNodeFunction(this, 'Function', {
      entry: 'reaper',
      environment: {
        ...githubTargetEnvironment(resolveGitHubTargets(props.github)),
        SECRET_ID: props.appSecret.secretArn,
        RUNNER_NAME_PREFIX: props.projectName,
        JIT_SECRET_PREFIX: jitSecretPrefix(props.projectName),
        RUNNER_IDLE_TIMEOUT_SECONDS: String(RUNNER_IDLE_TIMEOUT_SECONDS),
        INSTANCE_TAG_KEY: props.instanceTag.key,
        INSTANCE_TAG_VALUE: props.instanceTag.value,
      },
      // runner ごとに GitHub を呼ぶ (1 回 10 秒で打ち切る)。runner が多くても片付けが最後まで届くよう長めにする
      timeout: Duration.minutes(5),
    });
    // 失敗しても次の回 (10 分後) にやり直すので、Lambda の非同期の再試行で同じ失敗を重ねない
    fn.configureAsyncInvoke({ retryAttempts: 0 });
    this.function = fn;
    props.appSecret.grantRead(fn);
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['secretsmanager:ListSecrets'], resources: ['*'] }));
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['secretsmanager:DeleteSecret'],
        resources: [jitSecretArns(props.projectName)],
      }),
    );
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['ec2:DescribeInstances'], resources: ['*'] }));
    // 止められるのは runner の instance だけ
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ec2:TerminateInstances'],
        resources: [`arn:${Aws.PARTITION}:ec2:${Aws.REGION}:${Aws.ACCOUNT_ID}:instance/*`],
        conditions: {
          StringEquals: { [`aws:ResourceTag/${props.instanceTag.key}`]: props.instanceTag.value },
          // オーケストレーターが起動した instance だけ (AMI を作る Image Builder の instance にも provider のタグは付く)
          Null: { 'aws:ResourceTag/RunnerName': 'false' },
        },
      }),
    );

    new events.Rule(this, 'Schedule', {
      description: 'Cleans up leftover runners',
      schedule: events.Schedule.rate(INTERVAL),
      targets: [new targets.LambdaFunction(fn, { retryAttempts: 0 })],
    });

    // 直近 30 分 (5 分 × 6) のうちに 1 回でも起きたら ALARM。起きた直後の 5 分だけで OK に戻らないよう幅を持たせる
    const alarm = (alarmId: string, description: string, metric: cloudwatch.IMetric) =>
      new cloudwatch.Alarm(this, alarmId, {
        alarmDescription: description,
        metric,
        threshold: 1,
        evaluationPeriods: 6,
        datapointsToAlarm: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
    const metricOptions = { period: Duration.minutes(5), statistic: cloudwatch.Stats.SUM };
    this.alarms = [
      alarm('LaunchFailedAlarm', 'Launching a runner (Step Functions execution) failed', props.stateMachine.metricFailed(metricOptions)),
      alarm('LaunchTimedOutAlarm', 'Launching a runner (Step Functions execution) timed out', props.stateMachine.metricTimedOut(metricOptions)),
      alarm('WebhookErrorsAlarm', 'The webhook Lambda failed', props.webhookFunction.metricErrors(metricOptions)),
      alarm('ReaperErrorsAlarm', 'Cleaning up runners (reaper Lambda) failed', fn.metricErrors(metricOptions)),
    ];
  }
}
