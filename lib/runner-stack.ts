import { Aws, CfnOutput, Stack, Token, type StackProps } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sns from 'aws-cdk-lib/aws-sns';
import type { Construct } from 'constructs';
import {
  ec2RunnerType,
  resolveArchitecture,
  resolveEc2Images,
  resolveEc2InstanceFamilies,
  resolveGitHubTargets,
  resolveProjectName,
  resolveSizes,
  resolveSpot,
  validateConfig,
  type RunnerConfig,
} from './config';
import { Orchestrator } from './orchestrator';
import { Ec2Runner } from './providers/ec2-runner';
import { RunnerNetwork } from './providers/network';
import { Reaper } from './reaper';
import { SpotRerun } from './spot-rerun';
import { costTagsFor, runnerProviderTag, tagProject, tagRunnerProvider } from './tags';

export interface RunnerStackProps extends StackProps {
  readonly config: RunnerConfig;
}

export class RunnerStack extends Stack {
  readonly config: RunnerConfig;

  constructor(scope: Construct, id: string, props: RunnerStackProps) {
    super(scope, id, props);
    // projectName の既定 (スタックの名前) と AZ の検証 (env.region) にスタックの値が要るので、super の後に検証する
    const region = Token.isUnresolved(this.region) ? undefined : this.region;
    try {
      this.config = validateConfig(props.config, { stackName: this.stackName, region });
      this.build(this.config);
    } catch (error) {
      // 不正な config (construct を作る途中で分かるもの、AMI の component の長さなども) のときに App ツリーへ stack を残さない。
      // id の '/' は登録時に置き換わるので、登録された id で外す
      this.node.scope?.node.tryRemoveChild(this.node.id);
      throw error;
    }
  }

  private build(config: RunnerConfig): void {
    const projectName = resolveProjectName(config, this.stackName);
    const costTags = costTagsFor(projectName);
    // スタックタグは CloudFormation が Tags.of の届かないリソース (CustomResourceProvider 等) にも伝播させる。
    // 使う人の app で @aws-cdk/core:explicitStackTags が有効だと Tags.of(stack) はスタック自体に付かないので、
    // flag の値に関係なく付くよう、スタックのタグに直接入れる。
    // props.tags の値 (priority 50) より高い priority にして、使う人が Project を渡してもリソースのタグとそろえる
    this.tags.setTag(costTags.project.key, costTags.project.value, 100);
    tagProject(this, costTags);

    const architecture = resolveArchitecture(config);
    const sizes = resolveSizes(config);
    const spot = resolveSpot(config);
    const ec2Images = resolveEc2Images(config);
    const github = resolveGitHubTargets(config.github);

    const shared = runnerProviderTag(costTags, 'shared');
    const network = new RunnerNetwork(this, 'Network', { runnerProviderTag: shared, availabilityZones: config.availabilityZones });
    const ec2Tag = runnerProviderTag(costTags, 'ec2');
    const ec2Runner = new Ec2Runner(this, 'Ec2Runner', {
      network,
      projectName,
      architecture,
      images: ec2Images,
      sizes,
      instanceFamilies: resolveEc2InstanceFamilies(config),
      spot,
      runnerProviderTag: ec2Tag,
      instanceTags: [costTags.project, ec2Tag],
      githubOwner: github.owner,
    });

    const orchestrator = new Orchestrator(this, 'Orchestrator', {
      github: config.github,
      projectName,
      runnerTypes: ec2Images.map((image) => ec2RunnerType(image.name)),
      sizes,
      launcher: ec2Runner.launcher,
      runnerProviderTag: shared,
      costTags,
    });

    new Reaper(this, 'Reaper', {
      github: config.github,
      projectName,
      appSecret: orchestrator.appSecret,
      instanceTag: ec2Tag,
      runnerProviderTag: shared,
      stateMachine: orchestrator.stateMachine,
      webhookFunction: orchestrator.webhookFunction,
    });

    // Spot を使わなければ、中断で失敗したジョブを再実行する仕組みは作らない。
    // spot を true から false にする deploy では、その前に Spot で起動した instance の中断と、待ち合わせ中の再実行が失われる (README の spot)
    if (spot) {
      new SpotRerun(this, 'SpotRerun', {
        github: config.github,
        appSecret: orchestrator.appSecret,
        instanceTag: ec2Tag,
        runnerProviderTag: shared,
      });
    }

    // スタックのすべてのアラームを、ALARM になったときと OK に戻ったときにこのトピックへ通知する。購読は利用者が登録する。
    // アラームを作る construct がすべてできてから探すので、constructor の最後に置く (constructor の外で足したアラームは対象にならない)。
    // CloudWatch のアラームは AWS 管理キーで暗号化したトピックには送れない (通知に秘密は入らないので暗号化しない)
    const alarms = this.node.findAll().filter((c): c is cloudwatch.Alarm => c instanceof cloudwatch.Alarm);
    const topic = new sns.Topic(this, 'AlarmTopic', { topicName: `${projectName}-alarms`, enforceSSL: true });
    tagRunnerProvider(topic, runnerProviderTag(costTags, 'shared'));
    // トピックのポリシーを作ると既定のポリシー (アカウント内からの publish を許す) が無くなるので、このアカウントのアラームからの publish を許す
    topic.addToResourcePolicy(
      new iam.PolicyStatement({
        actions: ['sns:Publish'],
        principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
        resources: [topic.topicArn],
        conditions: {
          ArnLike: { 'aws:SourceArn': `arn:${Aws.PARTITION}:cloudwatch:${Aws.REGION}:${Aws.ACCOUNT_ID}:alarm:*` },
          StringEquals: { 'aws:SourceAccount': Aws.ACCOUNT_ID },
        },
      }),
    );
    const notify = new actions.SnsAction(topic);
    for (const alarm of alarms) {
      alarm.addAlarmAction(notify);
      alarm.addOkAction(notify);
    }
    // GitHub App を作るスクリプト (scripts/create-github-app.ts) が、スタックの名前だけから読む
    new CfnOutput(this, 'ProjectName', { value: projectName, description: 'Name used in the runs-on labels and the cost allocation tag' });
    new CfnOutput(this, 'GitHubOwner', { value: github.owner, description: 'Owner of the repositories that the runners are registered to' });
    // GitHubRepo は前の版のスクリプトのために残す (1 つ目の repository)。GitHubRepos はカンマ区切りの全部
    new CfnOutput(this, 'GitHubRepo', { value: github.repos[0], description: 'First repository that the runners are registered to' });
    new CfnOutput(this, 'GitHubRepos', { value: github.repos.join(','), description: 'Repositories that the runners are registered to (comma-separated)' });
    new CfnOutput(this, 'AlarmTopicArn', { value: topic.topicArn, description: 'SNS topic that receives the alarm notifications (subscribe to it)' });
  }
}
