import { App, Stage, type CfnElement } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { Queue } from 'aws-cdk-lib/aws-sqs';
import { CURRENTLY_RECOMMENDED_FLAGS } from 'aws-cdk-lib/cx-api';
import { Construct } from 'constructs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RunnerStack, type RunnerConfig } from '../lib';
import { costTagsFor, runnerProviderTag, tagRunnerProvider } from '../lib/tags';

const config: RunnerConfig = {
  github: { owner: 'my-org', repo: 'my-repo' },
};

/** us-west-2 (AZ は a〜d) に置いたスタックの subnet の [AZ, CIDR] */
function subnetsOf(stackConfig: RunnerConfig): [string, string][] {
  const env = { account: '111111111111', region: 'us-west-2' };
  const app = new App({
    context: { [`availability-zones:account=${env.account}:region=${env.region}`]: ['us-west-2a', 'us-west-2b', 'us-west-2c', 'us-west-2d'] },
  });
  const stack = new RunnerStack(app, 'Test', { config: stackConfig, env });
  return Object.values(Template.fromStack(stack).findResources('AWS::EC2::Subnet')).map((r) => [r.Properties.AvailabilityZone, r.Properties.CidrBlock]);
}

describe('RunnerStack', () => {
  test('スタック内のリソースに Project タグが付く', () => {
    const stack = new RunnerStack(new App(), 'Test', { config });
    new Queue(stack, 'Queue');

    Template.fromStack(stack).hasResourceProperties('AWS::SQS::Queue', {
      Tags: [{ Key: 'Project', Value: 'Test' }],
    });
  });

  test('explicitStackTags が有効でもスタック自体に Project タグが付く', () => {
    const app = new App({ context: { '@aws-cdk/core:explicitStackTags': true } });
    new RunnerStack(app, 'Test', { config, tags: { Owner: 'me' } });

    expect(app.synth().getStackByName('Test').tags).toEqual({ Owner: 'me', Project: 'Test' });
  });

  test('tagRunnerProvider を付けた construct 配下だけに RunnerProvider タグが付く', () => {
    const stack = new RunnerStack(new App(), 'Test', { config });
    const ec2 = new Construct(stack, 'Ec2');
    tagRunnerProvider(ec2, runnerProviderTag(costTagsFor('Test'), 'ec2'));
    const tagged = new Queue(ec2, 'Tagged');
    const untagged = new Queue(stack, 'Untagged');

    const queues = Template.fromStack(stack).findResources('AWS::SQS::Queue');
    const tagsOf = (queue: Queue) => queues[stack.getLogicalId(queue.node.defaultChild as CfnElement)].Properties.Tags;
    expect(tagsOf(tagged)).toEqual(
      expect.arrayContaining([
        { Key: 'Project', Value: 'Test' },
        { Key: 'Test-RunnerProvider', Value: 'ec2' },
      ]),
    );
    expect(tagsOf(untagged)).toEqual([{ Key: 'Project', Value: 'Test' }]);
  });

  test('projectName からコスト配分タグを作る', () => {
    const app = new App({ context: { '@aws-cdk/core:explicitStackTags': true } });
    const stack = new RunnerStack(app, 'Test', { config: { ...config, projectName: 'TestRunner' } });

    Template.fromStack(stack).hasResourceProperties('AWS::IAM::Role', {
      Tags: Match.arrayWith([
        { Key: 'Project', Value: 'TestRunner' },
        { Key: 'TestRunner-RunnerProvider', Value: 'ec2' },
      ]),
    });
    expect(app.synth().getStackByName('Test').tags).toEqual({ Project: 'TestRunner' });
  });

  test('runner は ec2 だけで、コンテナの runner のリソース (ECS の cluster、イメージを作る CodeBuild と ECR) は作らない', () => {
    const template = Template.fromStack(new RunnerStack(new App(), 'Test', { config }));
    template.resourceCountIs('AWS::EC2::LaunchTemplate', 1);
    for (const type of ['AWS::ECS::Cluster', 'AWS::ECS::TaskDefinition', 'AWS::CodeBuild::Project', 'AWS::ECR::Repository']) {
      template.resourceCountIs(type, 0);
    }
  });

  test('不正な config ではスタックを作れず、App ツリーにも残らない', () => {
    const app = new App();
    expect(() => new RunnerStack(app, 'Test', { config: { ...config, projectName: '1runner' } })).toThrow(/projectName is invalid/);
    expect(app.node.tryFindChild('Test')).toBeUndefined();
  });

  test('organization を指す github (repo が無い) では synth できず、まだ対応していないと分かる', () => {
    // 型は organization の形を受け付ける (tsc ではなく synth のエラーで未対応だと分かる)
    const organization: RunnerConfig = { ...config, github: { owner: 'my-org' } };
    expect(() => new RunnerStack(new App(), 'Test', { config: organization })).toThrow(
      /github without repo or repos means organization runners, which are not supported yet/,
    );
  });

  test('id に / がある不正な config のスタックも App ツリーに残らない', () => {
    const app = new App();
    expect(() => new RunnerStack(app, 'team/runner', { config: { ...config, projectName: '1runner' } })).toThrow(/projectName is invalid/);
    expect(app.node.children).toHaveLength(0);
  });

  test('projectName を省略するとスタックの名前を使い、スタックの出力に repository と projectName を出す', () => {
    const app = new App();
    const template = Template.fromStack(new RunnerStack(app, 'MyRunner', { config }));

    expect(app.synth().getStackByName('MyRunner').tags).toEqual({ Project: 'MyRunner' });
    template.hasResourceProperties('AWS::SNS::Topic', { TopicName: 'MyRunner-alarms' });
    template.hasOutput('ProjectName', { Value: 'MyRunner' });
    template.hasOutput('GitHubOwner', { Value: 'my-org' });
    template.hasOutput('GitHubRepo', { Value: 'my-repo' });
    template.hasOutput('GitHubRepos', { Value: 'my-repo' });
  });

  test('github.repos なら、GitHubRepo に 1 つ目、GitHubRepos にカンマ区切りの全部を出す (GitHub App を作るスクリプトが読む)', () => {
    const multiple: RunnerConfig = { ...config, github: { owner: 'my-user', repos: ['repo-a', 'repo-b'] } };
    const template = Template.fromStack(new RunnerStack(new App(), 'MyRunner', { config: multiple }));
    template.hasOutput('GitHubOwner', { Value: 'my-user' });
    template.hasOutput('GitHubRepo', { Value: 'repo-a' });
    template.hasOutput('GitHubRepos', { Value: 'repo-a,repo-b' });
  });

  test('projectName を省略したときは stackName を指定すればその名前を使う', () => {
    const stack = new RunnerStack(new App(), 'Id', { config, stackName: 'NamedRunner' });
    Template.fromStack(stack).hasOutput('ProjectName', { Value: 'NamedRunner' });
  });

  test('projectName を省略していて、スタックの名前が projectName に使えないならエラー', () => {
    // Stage の中のスタックの名前は Stage の名前とつなげたものになる
    const stage = new Stage(new App(), 'VeryLongStageNameForTesting');
    expect(() => new RunnerStack(stage, 'VeryLongStackNameForTesting', { config })).toThrow(/projectName is omitted/);
    expect(() => new RunnerStack(stage, 'Runner', { config: { ...config, projectName: 'TestRunner' } })).not.toThrow();
  });

  test('availabilityZones を書くのに、スタックの env.region が無いならエラー', () => {
    expect(() => new RunnerStack(new App(), 'Test', { config: { ...config, availabilityZones: ['us-west-2a', 'us-west-2b'] } })).toThrow(
      /env\.region/,
    );
  });

  test('availabilityZones はスタックの env.region の AZ でなければエラー', () => {
    expect(() =>
      new RunnerStack(new App(), 'Test', {
        config: { ...config, availabilityZones: ['us-east-1a', 'us-east-1b'] },
        env: { region: 'us-west-2' },
      }),
    ).toThrow(/not AZs of the region \(us-west-2\)/);
  });

  test('すべてのアラームを、ALARM と OK のときに SNS トピックへ通知する (購読は利用者が登録する)', () => {
    const template = Template.fromStack(
      new RunnerStack(new App(), 'Test', {
        config: { ...config, projectName: 'TestRunner' },
      }),
    );
    template.resourceCountIs('AWS::SNS::Topic', 1);
    template.resourceCountIs('AWS::SNS::Subscription', 0);
    const [topicId] = Object.keys(template.findResources('AWS::SNS::Topic', { Properties: { TopicName: 'TestRunner-alarms' } }));
    const alarms = Object.values(template.findResources('AWS::CloudWatch::Alarm'));
    // reaper の 4 つ、Spot の中断の再実行、AMI、オンデマンドでの起動
    expect(alarms).toHaveLength(7);
    for (const alarm of alarms) {
      expect(alarm.Properties.AlarmActions).toEqual([{ Ref: topicId }]);
      expect(alarm.Properties.OKActions).toEqual([{ Ref: topicId }]);
    }
    template.hasOutput('AlarmTopicArn', { Value: { Ref: topicId } });
    // TLS でない publish を断り、このアカウントのアラームからの publish を許す (ポリシーを作ると既定のポリシーは無くなる)
    template.hasResourceProperties('AWS::SNS::TopicPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
          Match.objectLike({
            Effect: 'Allow',
            Action: 'sns:Publish',
            Principal: { Service: 'cloudwatch.amazonaws.com' },
            Condition: {
              ArnLike: {
                'aws:SourceArn': { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':cloudwatch:', { Ref: 'AWS::Region' }, ':', { Ref: 'AWS::AccountId' }, ':alarm:*']] },
              },
              StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } },
            },
          }),
        ]),
      },
    });
  });

  test.each([
    // 省略すると先頭の 2 つの AZ に作る。CIDR は並べた位置と AZ の文字で決める
    [undefined, [['us-west-2a', '10.0.0.0/24'], ['us-west-2b', '10.0.33.0/24']]],
    [['us-west-2a', 'us-west-2b'], [['us-west-2a', '10.0.0.0/24'], ['us-west-2b', '10.0.33.0/24']]],
    [['us-west-2a', 'us-west-2d'], [['us-west-2a', '10.0.0.0/24'], ['us-west-2d', '10.0.35.0/24']]],
    [['us-west-2d', 'us-west-2b'], [['us-west-2d', '10.0.3.0/24'], ['us-west-2b', '10.0.33.0/24']]],
  ])('availabilityZones が %j なら subnet の AZ と CIDR は %j', (availabilityZones, subnets) => {
    expect(subnetsOf({ ...config, availabilityZones })).toEqual(subnets);
  });

  test('AZ の名前が deploy まで決まらない (env の無い) スタックは、CDK が割り当てた CIDR のまま', () => {
    const template = Template.fromStack(new RunnerStack(new App(), 'Test', { config }));
    const cidrs = Object.values(template.findResources('AWS::EC2::Subnet')).map((r) => r.Properties.CidrBlock);
    expect(cidrs).toEqual(['10.0.0.0/24', '10.0.1.0/24']);
  });

  test.each([
    [['us-west-2a', 'us-west-2d'], ['us-west-2d', 'us-west-2a']],
    [['us-west-2a', 'us-west-2d'], ['us-west-2d', 'us-west-2c']],
    [['us-west-2a', 'us-west-2d'], ['us-west-2b', 'us-west-2a']],
    [undefined, ['us-west-2a', 'us-west-2d']],
    [['us-west-2a', 'us-west-2b'], undefined],
    [['us-west-2b', 'us-west-2d'], undefined],
    [undefined, ['us-west-2b', 'us-west-2a']],
  ])('availabilityZones を %j から %j に替えても、作り直す subnet の CIDR は残っている subnet と重ならない', (before, after) => {
    // CloudFormation は位置 (論理 ID) ごとに作り直し、古い subnet を消す前に新しい subnet を作る
    const old = subnetsOf({ ...config, availabilityZones: before });
    const replaced = subnetsOf({ ...config, availabilityZones: after }).filter(([az, cidr], slot) => old[slot][0] !== az || old[slot][1] !== cidr);
    for (const [, cidr] of replaced) {
      expect(old.map(([, c]) => c)).not.toContain(cidr);
    }
  });
});

// ライブラリでは使う人の app の feature flag が効く。flag を何も書かない app でも、cdk init で作った新しい app でも同じように動くこと
// (examples/cdk.json の flag は下の test で cdk init の flag と同じことを確かめているので、ここでは並べない)
describe.each<[string, Record<string, unknown>]>([
  ['flag を何も書かない app', {}],
  ['cdk init で作った新しい app と同じ flag', CURRENTLY_RECOMMENDED_FLAGS],
])('feature flag: %s', (_, flags) => {
  let template: Template;
  let stackTags: Record<string, string>;
  beforeAll(() => {
    const app = new App({ context: flags });
    const stack = new RunnerStack(app, 'MyRunner', { config, env: { region: 'us-west-2' } });
    template = Template.fromStack(stack);
    stackTags = app.synth().getStackByName('MyRunner').tags;
  });

  test('synth でき、スタック自体とリソースに Project タグが付く', () => {
    expect(stackTags).toEqual({ Project: 'MyRunner' });
    template.hasResourceProperties('AWS::EC2::VPC', { Tags: Match.arrayWith([{ Key: 'Project', Value: 'MyRunner' }]) });
    template.hasResourceProperties('AWS::IAM::Role', { Tags: Match.arrayWith([{ Key: 'MyRunner-RunnerProvider', Value: 'ec2' }]) });
  });

  test('使う人が tags に Project を渡しても、スタックのタグは projectName にそろう', () => {
    const app = new App({ context: flags });
    new RunnerStack(app, 'Tagged', { config, tags: { Project: 'billing-team', Owner: 'me' } });
    expect(app.synth().getStackByName('Tagged').tags).toEqual({ Project: 'Tagged', Owner: 'me' });
  });

  test('runner の security group は外からの通信を全部断る', () => {
    template.hasResourceProperties('AWS::EC2::SecurityGroup', {
      GroupDescription: 'runner: inbound none, outbound all',
      SecurityGroupIngress: Match.absent(),
    });
  });
});

test('examples/cdk.json の flag は、cdk init で作った新しい app と同じ', () => {
  const examplesFlags: unknown = JSON.parse(readFileSync(join(__dirname, '..', 'examples', 'cdk.json'), 'utf8')).context;
  expect(examplesFlags).toEqual(CURRENTLY_RECOMMENDED_FLAGS);
});
