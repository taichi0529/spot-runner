import { Aws, CfnOutput, Stack, Token, type StackProps } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import type * as ec2 from 'aws-cdk-lib/aws-ec2';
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
import { RunnerNetwork, type RunnerVpc } from './providers/network';
import { Reaper } from './reaper';
import { SpotRerun } from './spot-rerun';
import { costTagsFor, runnerProviderTag, tagProject, tagRunnerProvider } from './tags';

export interface RunnerStackProps extends StackProps {
  readonly config: RunnerConfig;
  /**
   * runner を置く既存の VPC。config は素の値だけなので、construct の値はここで渡す。
   * 省略すると public subnet だけの VPC を作る (config の availabilityZones の AZ に)。渡すときは config の availabilityZones を書かない。
   * ほかのスタックの VPC をそのまま渡すか、関数で渡してこのスタックの中で import する
   * (`(scope) => ec2.Vpc.fromVpcAttributes(scope, 'Vpc', {...})` は synth に AWS の認証情報が要らない。
   * `(scope) => ec2.Vpc.fromLookup(scope, 'Vpc', {...})` はスタックの env (account と region) と、synth のときの認証情報が要る)。
   * runner の security group は外への通信を全部通すので、ジョブのコードは VPC の中の、runner からの通信を受け付けるリソースにも届く。
   * 届かせたくないものは、渡す VPC の側 (相手の security group や NACL) で断る
   */
  readonly vpc?: RunnerVpc;
  /**
   * vpc の中で runner (と ec2 の AMI を作る instance) を置く subnet。vpc を渡したときだけ書ける。
   * 省略すると vpc の private subnet (NAT などで外に出られるもの) があればそれ、無ければ public subnet を、AZ ごとに 1 つ選ぶ。
   * 種類 (subnetType / subnetGroupName / subnets) を書かないときも、同じ既定の種類から選ぶ。isolated subnet は明示したときだけ選び、警告を出す。
   * 同じ AZ の subnet は 2 つ以上選べない (EC2 Fleet が同じ AZ の別の subnet をまたいで起動できないため)。
   * vpc が持っていない subnet を subnets に 2 つ以上書くときは、`Subnet.fromSubnetAttributes` で availabilityZone も書く (AZ が重ならないことを確かめるため)。
   * subnetFilters だけでは種類の指定にならない (上の既定の種類の中から絞る)。
   * public subnet に置くと runner に public IP を付け、private subnet では付けない。public と private を混ぜては選べない。
   * vpc が public subnet として持っていない subnet (isolated、`Subnet.fromSubnetId` で渡したものなど) は private として扱う。
   * ec2 の AMI を作る instance には public IP を付けるかを指定できない (subnet の設定に従う) ので、public subnet は起動時に public IP を自動で付ける設定にしておく。
   * deploy では AMI を作る前にこの設定を確かめ、off なら失敗する。
   * runner は GitHub と AWS の API、パッケージの取得先に出ていく必要がある。出られない subnet では runner が GitHub に接続できない (synth では確かめられない)
   */
  readonly vpcSubnets?: ec2.SubnetSelection;
}

export class RunnerStack extends Stack {
  readonly config: RunnerConfig;

  constructor(scope: Construct, id: string, props: RunnerStackProps) {
    super(scope, id, props);
    // projectName の既定 (スタックの名前) と AZ の検証 (env.region) にスタックの値が要るので、super の後に検証する
    const region = Token.isUnresolved(this.region) ? undefined : this.region;
    try {
      this.config = validateConfig(props.config, { stackName: this.stackName, region, vpc: Boolean(props.vpc) });
      this.build(this.config, props);
    } catch (error) {
      // 不正な config (construct を作る途中で分かるもの、AMI の component の長さなども) のときに App ツリーへ stack を残さない。
      // id の '/' は登録時に置き換わるので、登録された id で外す
      this.node.scope?.node.tryRemoveChild(this.node.id);
      throw error;
    }
  }

  private build(config: RunnerConfig, { vpc, vpcSubnets }: RunnerStackProps): void {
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
    const network = new RunnerNetwork(this, 'Network', { runnerProviderTag: shared, availabilityZones: config.availabilityZones, vpc, vpcSubnets });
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
