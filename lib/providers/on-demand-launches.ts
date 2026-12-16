import { Duration } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import type { Construct } from 'constructs';
import type { Provider } from '../config';

/** オンデマンドで起動した runner の数を送るカスタムメトリクス */
const ON_DEMAND_METRIC = { namespace: 'SelfHostedRunner', metricName: 'OnDemandLaunches' } as const;

export interface OnDemandLaunchesProps {
  /** state の名前に入れる provider の名前 (`Record<name>OnDemand`) */
  readonly name: string;
  readonly projectName: string;
  readonly provider: Provider;
  /** メトリクスを送ったあと (送れなかったときも) に進む state */
  readonly next: sfn.IChainable;
}

/**
 * オンデマンドで起動できたときに通る state を返し、そのアラームを作る。
 * Spot で起動できずオンデマンドになってもジョブはそのまま動くので、メトリクスに 1 を送ってアラームで気づけるようにする。
 * ジョブごとに SNS へ送ると Spot の容量が無い時間帯に通知が大量に来るので、アラームでまとめる。
 * アラームの ID は scope ごとに 1 つなので、scope ごとに 1 回だけ呼ぶ
 */
export function onDemandLaunches(scope: Construct, props: OnDemandLaunchesProps): sfn.IChainable {
  const dimensionsMap = { Project: props.projectName, Provider: props.provider };
  const record = new tasks.CallAwsService(scope, `Record${props.name}OnDemand`, {
    service: 'cloudwatch',
    action: 'putMetricData',
    parameters: {
      Namespace: ON_DEMAND_METRIC.namespace,
      MetricData: [
        {
          MetricName: ON_DEMAND_METRIC.metricName,
          Dimensions: Object.entries(dimensionsMap).map(([Name, Value]) => ({ Name, Value })),
          Value: 1,
          Unit: 'Count',
        },
      ],
    },
    // PutMetricData はリソースで絞れない
    iamAction: 'cloudwatch:PutMetricData',
    iamResources: ['*'],
    resultPath: sfn.JsonPath.DISCARD,
    // runner は起動済みで、待つのは接続の確認に進むまで (やり直しを含めて最長 18 秒)
    taskTimeout: sfn.Timeout.duration(Duration.seconds(5)),
  });
  // Spot の容量が無い時間帯はまとめて送るので、throttling などの一時的な失敗はやり直す
  record.addRetry({ maxAttempts: 2, interval: Duration.seconds(1) });
  // runner は起動済みなので、メトリクスを送れなくても起動は失敗させない (Launch の Catch で runner の登録を消さない)。
  // そのときはアラームが鳴らない (Step Functions の実行履歴に残る)
  record.addCatch(props.next, { errors: [sfn.Errors.ALL], resultPath: sfn.JsonPath.DISCARD }).next(props.next);

  // 直近 30 分 (5 分 × 6) のうちに 1 回でもオンデマンドで起動したら ALARM (reaper のアラームと同じ幅)
  new cloudwatch.Alarm(scope, 'OnDemandAlarm', {
    alarmDescription: `Could not launch as Spot, so a ${props.provider} runner was launched as On-Demand`,
    metric: new cloudwatch.Metric({ ...ON_DEMAND_METRIC, dimensionsMap, period: Duration.minutes(5), statistic: cloudwatch.Stats.SUM }),
    threshold: 1,
    evaluationPeriods: 6,
    datapointsToAlarm: 1,
    comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  });
  return record;
}
