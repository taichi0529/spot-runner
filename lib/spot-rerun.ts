import { Duration } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import type * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import { Construct } from 'constructs';
import { githubTargetEnvironment } from '../lambda/github-target';
import { resolveGitHubTargets, type GitHubConfig } from './config';
import { createNodeFunction } from './lambda-function';
import { withFirstRepository } from './orchestrator';
import { tagRunnerProvider, type RunnerProviderTag } from './tags';

export interface SpotRerunProps {
  readonly github: GitHubConfig;
  /** GitHub App の App ID と秘密鍵 (ジョブを再実行するため。App には Actions: Read and write が要る) */
  readonly appSecret: secretsmanager.ISecret;
  /** runner の instance のタグ。このタグの instance の Spot の中断予告を受ける */
  readonly instanceTag: RunnerProviderTag;
  readonly runnerProviderTag: RunnerProviderTag;
}

/** run が終わったか確かめる間隔。1 回で 10 イベントほど使うので、24 時間で Standard の上限 (25,000) を超えないよう 1 分より短くしない */
const POLL_INTERVAL = Duration.minutes(1);
/** 中断を受けてからジョブを探すまで。EC2 は中断予告の 2 分後に止まり、その間にもジョブを取りうる */
const SHUTDOWN_DELAY = Duration.minutes(3);

/**
 * Spot の中断で失敗したジョブを再実行する。中断を EventBridge で受け、中断された runner が動かしていたジョブの
 * run が終わるのを Step Functions で待ってから、run の失敗したジョブを再実行する (GitHub は run が終わってからしか受け付けない)
 */
export class SpotRerun extends Construct {
  readonly stateMachine: sfn.StateMachine;
  readonly alarm: cloudwatch.Alarm;

  constructor(scope: Construct, id: string, props: SpotRerunProps) {
    super(scope, id);
    tagRunnerProvider(this, props.runnerProviderTag);

    const githubTargets = resolveGitHubTargets(props.github);
    const environment = {
      ...githubTargetEnvironment(githubTargets),
      INSTANCE_TAG_KEY: props.instanceTag.key,
      INSTANCE_TAG_VALUE: props.instanceTag.value,
    };
    // 中断を受けて待ち合わせを始める関数と、待ち合わせから呼ばれる関数を分ける (互いの ARN を持つと循環する)
    const spotRerunFunction = (functionId: string, handler: string, extraEnvironment: Record<string, string> = {}) =>
      createNodeFunction(this, functionId, {
        entry: 'spot-rerun',
        handler,
        environment: { ...environment, ...extraEnvironment },
        timeout: Duration.minutes(3),
      });
    // GitHub を呼ぶのは待ち合わせの関数だけ
    const waiterFn = spotRerunFunction('WaiterFunction', 'waiterHandler', { SECRET_ID: props.appSecret.secretArn });
    props.appSecret.grantRead(waiterFn);
    // GitHub の一時的なエラーや、App の権限の承認待ち (Actions の書き込みが無い) では、待ち合わせを終わらせずに次の回にやり直す
    const invoke = (taskId: string, payload: Record<string, unknown>, resultPath: string, onError: sfn.IChainable) =>
      new tasks.LambdaInvoke(this, taskId, { lambdaFunction: waiterFn, payload: sfn.TaskInput.fromObject(payload), payloadResponseOnly: true, resultPath })
        .addRetry({ maxAttempts: 3, interval: Duration.seconds(30) })
        .addCatch(onError, { resultPath: '$.error' });

    const waitForShutdown = new sfn.Wait(this, 'WaitForShutdown', { time: sfn.WaitTime.duration(SHUTDOWN_DELAY) });
    const waitForRun = new sfn.Wait(this, 'WaitForRun', { time: sfn.WaitTime.duration(POLL_INTERVAL) });
    const findJob = invoke(
      'FindJob',
      {
        action: 'findJob',
        runnerName: sfn.JsonPath.stringAt('$.runnerName'),
        interruptedAt: sfn.JsonPath.stringAt('$.interruptedAt'),
        repo: sfn.JsonPath.stringAt('$.repo'),
      },
      '$.job',
      waitForShutdown,
    );
    const check = invoke(
      'RerunIfFailed',
      {
        action: 'rerunIfFailed',
        jobId: sfn.JsonPath.numberAt('$.job.jobId'),
        runId: sfn.JsonPath.numberAt('$.job.runId'),
        repo: sfn.JsonPath.stringAt('$.repo'),
      },
      '$.check',
      waitForRun,
    );
    waitForShutdown
      .next(findJob)
      .next(new sfn.Choice(this, 'JobFound').when(sfn.Condition.booleanEquals('$.job.found', true), waitForRun).otherwise(new sfn.Succeed(this, 'NoJob')));
    waitForRun
      .next(check)
      .next(new sfn.Choice(this, 'RunCompleted').when(sfn.Condition.booleanEquals('$.check.done', true), new sfn.Succeed(this, 'Done')).otherwise(waitForRun));
    this.stateMachine = new sfn.StateMachine(this, 'Waiter', {
      // 中断された runner の repository ($.repo)。repository を運ぶ前の版が始めた待ち合わせには無い
      definitionBody: sfn.DefinitionBody.fromChainable(withFirstRepository(this, githubTargets.repos[0], waitForShutdown)),
      // GitHub Actions のジョブの既定のタイムアウト (6 時間) と、ほかのジョブや承認待ちが終わるまでの余裕
      timeout: Duration.hours(24),
    });
    const fn = spotRerunFunction('InterruptedFunction', 'interruptedHandler', { WAITER_ARN: this.stateMachine.stateMachineArn });
    this.stateMachine.grantStartExecution(fn);

    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['ec2:DescribeInstances'], resources: ['*'] }));
    new events.Rule(this, 'Ec2Interruption', {
      description: 'Spot interruption warnings for ec2 runners',
      eventPattern: { source: ['aws.ec2'], detailType: ['EC2 Spot Instance Interruption Warning'] },
      targets: [new targets.LambdaFunction(fn, { retryAttempts: 2 })],
    });

    const metricOptions = { period: Duration.minutes(5), statistic: cloudwatch.Stats.SUM };
    this.alarm = new cloudwatch.Alarm(this, 'FailedAlarm', {
      alarmDescription: 'Rerunning a job that failed due to a Spot interruption failed (Lambda error, or the wait failed or timed out)',
      metric: new cloudwatch.MathExpression({
        // データの無い期間は足し算の結果も無くなるので 0 で埋める
        expression: 'FILL(interrupted, 0) + FILL(waiter, 0) + FILL(failed, 0) + FILL(timedOut, 0)',
        usingMetrics: {
          interrupted: fn.metricErrors(metricOptions),
          waiter: waiterFn.metricErrors(metricOptions),
          failed: this.stateMachine.metricFailed(metricOptions),
          timedOut: this.stateMachine.metricTimedOut(metricOptions),
        },
        period: metricOptions.period,
      }),
      threshold: 1,
      evaluationPeriods: 6,
      datapointsToAlarm: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
  }
}
