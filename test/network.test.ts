import { App, Aws, CfnParameter, Fn, Lazy, Stack } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { RunnerStack, type RunnerConfig, type RunnerStackProps, type RunnerVpc } from '../lib';

const config: RunnerConfig = {
  github: { owner: 'my-org', repo: 'my-repo' },
  projectName: 'TestRunner',
};

const VPC_ID = 'vpc-0123456789abcdef0';
const PUBLIC_SUBNETS = ['subnet-0aaaaaaaaaaaaaaa1', 'subnet-0aaaaaaaaaaaaaaa2'];
const PRIVATE_SUBNETS = ['subnet-0bbbbbbbbbbbbbbb1', 'subnet-0bbbbbbbbbbbbbbb2'];
const ISOLATED_SUBNETS = ['subnet-0ccccccccccccccc1', 'subnet-0ccccccccccccccc2'];
/** vpcSubnets.subnets に渡す subnet。ID は文字列のまま入るので、runner のスタックと別の場所に import してよい */
function importSubnets(ids: readonly string[]): ec2.ISubnet[] {
  const scope = new Stack();
  return ids.map((id) => ec2.Subnet.fromSubnetId(scope, id, id));
}

/** AWS の lookup をせずに import した既存の VPC (synth に認証情報が要らない形) */
function existingVpc(subnets: { public?: boolean; private?: boolean; isolated?: boolean }): RunnerVpc {
  return (scope) =>
    ec2.Vpc.fromVpcAttributes(scope, 'Vpc', {
      vpcId: VPC_ID,
      availabilityZones: ['us-west-2a', 'us-west-2b'],
      ...(subnets.public ? { publicSubnetIds: PUBLIC_SUBNETS } : {}),
      ...(subnets.private ? { privateSubnetIds: PRIVATE_SUBNETS } : {}),
      ...(subnets.isolated ? { isolatedSubnetIds: ISOLATED_SUBNETS } : {}),
    });
}

function synth(props: Partial<RunnerStackProps> = {}): Template {
  const app = new App();
  return Template.fromStack(new RunnerStack(app, 'Test', { config, ...props }));
}

/** オーケストレーターの state machine の定義の部品 (文字列と、ARN などの参照) */
function orchestratorParts(template: Template): unknown[] {
  const [machine] = Object.entries(template.findResources('AWS::StepFunctions::StateMachine'))
    .filter(([id]) => id.startsWith('Orchestrator'))
    .map(([, resource]) => resource);
  return machine.Properties.DefinitionString['Fn::Join'][1];
}

/** オーケストレーターの state machine の、起動の state (ARN などの参照は REF に置き換える) */
function launchStates(template: Template) {
  const parts = orchestratorParts(template);
  const definition = JSON.parse(parts.map((p: unknown) => (typeof p === 'string' ? p : 'REF')).join(''));
  return definition.States.Attempt.Branches[0].States.Launch.Branches[0].States;
}

/** runner を置く subnet と public IP の付け方 (CreateFleet の候補と launch template、AMI を作る instance) */
function placement(template: Template) {
  const states = launchStates(template);
  const [launchTemplate] = Object.values(template.findResources('AWS::EC2::LaunchTemplate'));
  const [infrastructure] = Object.values(template.findResources('AWS::ImageBuilder::InfrastructureConfiguration'));
  return {
    // 参照 (REF) で入る subnet も区別できるよう、state machine の定義の参照のうち subnet のものを数える
    subnetRefs: new Set(orchestratorParts(template).filter((p) => typeof p !== 'string' && JSON.stringify(p).includes('Subnet')).map((p) => JSON.stringify(p))),
    ec2Subnets: [...new Set(states.UseEc2SizeLARGE.Result.map((o: { SubnetId: string }) => o.SubnetId))],
    ec2NetworkInterfaces: launchTemplate.Properties.LaunchTemplateData.NetworkInterfaces,
    ec2SecurityGroupIds: launchTemplate.Properties.LaunchTemplateData.SecurityGroupIds,
    imageBuildSubnet: infrastructure.Properties.SubnetId,
  };
}

describe('RunnerNetwork', () => {
  test('VPC を渡さなければ、今と同じ public subnet だけの VPC を作り、public IP を付ける (launch template は subnet の設定に任せる)', () => {
    const template = synth();
    template.resourceCountIs('AWS::EC2::VPC', 1);
    template.resourceCountIs('AWS::EC2::NatGateway', 0);
    const p = placement(template);
    expect(p.ec2NetworkInterfaces).toBeUndefined();
    expect(p.ec2SecurityGroupIds).toHaveLength(1);
    expect(p.imageBuildSubnet).toEqual({ Ref: expect.stringMatching(/^NetworkVpcPublicSubnet1/) });
  });

  test('public subnet を持つ既存の VPC では VPC を作らず、その subnet に public IP 付きで起動する', () => {
    const template = synth({ vpc: existingVpc({ public: true }) });
    template.resourceCountIs('AWS::EC2::VPC', 0);
    template.resourceCountIs('AWS::EC2::Subnet', 0);
    const p = placement(template);
    expect(p.ec2Subnets).toEqual(PUBLIC_SUBNETS);
    // 既存の subnet が起動時に public IP を付ける設定とは限らないので、launch template に書く
    expect(p.ec2NetworkInterfaces).toEqual([{ DeviceIndex: 0, AssociatePublicIpAddress: true, Groups: [{ 'Fn::GetAtt': [expect.any(String), 'GroupId'] }] }]);
    expect(p.ec2SecurityGroupIds).toBeUndefined();
    expect(p.imageBuildSubnet).toBe(PUBLIC_SUBNETS[0]);
  });

  test('private subnet がある既存の VPC では、既定で private subnet に public IP を付けずに起動する', () => {
    const p = placement(synth({ vpc: existingVpc({ public: true, private: true }) }));
    expect(p.ec2Subnets).toEqual(PRIVATE_SUBNETS);
    expect(p.ec2NetworkInterfaces).toEqual([expect.objectContaining({ DeviceIndex: 0, AssociatePublicIpAddress: false })]);
    expect(p.imageBuildSubnet).toBe(PRIVATE_SUBNETS[0]);
  });

  test('vpcSubnets で public subnet を選べば、private subnet があっても public IP 付きで起動する', () => {
    const p = placement(synth({ vpc: existingVpc({ public: true, private: true }), vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC } }));
    expect(p.ec2Subnets).toEqual(PUBLIC_SUBNETS);
    expect(p.ec2NetworkInterfaces).toEqual([expect.objectContaining({ AssociatePublicIpAddress: true })]);
  });

  test('private subnet だけを渡すと、public IP を付けない', () => {
    const p = placement(
      synth({
        vpc: existingVpc({}),
        vpcSubnets: { subnets: PRIVATE_SUBNETS.map((subnetId, i) => ec2.Subnet.fromSubnetAttributes(new Stack(), `S${i}`, { subnetId, availabilityZone: `us-west-2${'ab'[i]}` })) },
      }),
    );
    expect(p.ec2Subnets).toEqual(PRIVATE_SUBNETS);
    expect(p.ec2NetworkInterfaces).toEqual([expect.objectContaining({ AssociatePublicIpAddress: false })]);
  });

  test('isolated の subnet も明示して選べば、private として public IP を付けずに置き、外に出る経路が要ると警告する', () => {
    const stack = new RunnerStack(new App(), 'Test', {
      config,
      vpc: existingVpc({ isolated: true }),
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
    });
    const p = placement(Template.fromStack(stack));
    expect(p.ec2Subnets).toEqual(ISOLATED_SUBNETS);
    expect(p.ec2NetworkInterfaces).toEqual([expect.objectContaining({ AssociatePublicIpAddress: false })]);
    expect(Annotations.fromStack(stack).findWarning('*', Match.stringLikeRegexp('selects isolated subnets'))).toHaveLength(1);
  });

  test.each<[string, ec2.SubnetSelection]>([
    ['AZ', { availabilityZones: ['us-west-2a', 'us-west-2b'] }],
    ['onePerAz', { onePerAz: true }],
    ['空', {}],
  ])('種類を書かない vpcSubnets (%s) は、isolated ではなく既定 (private が無ければ public) から選ぶ', (_, vpcSubnets) => {
    const p = placement(synth({ vpc: existingVpc({ public: true, isolated: true }), vpcSubnets }));
    expect(p.ec2Subnets).toEqual(PUBLIC_SUBNETS);
    expect(p.ec2NetworkInterfaces).toEqual([expect.objectContaining({ AssociatePublicIpAddress: true })]);
  });

  test('AZ が deploy まで決まらない VPC でも、同じ AZ の subnet を 2 つ以上選ぶとエラー', () => {
    const app = new App();
    const shared = new ec2.Vpc(new Stack(app, 'Shared'), 'Vpc', {
      maxAzs: 2,
      natGateways: 1,
      subnetConfiguration: [
        { name: 'Public', subnetType: ec2.SubnetType.PUBLIC },
        { name: 'App', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
        { name: 'Batch', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      ],
    });
    expect(() => new RunnerStack(app, 'Test', { config, vpc: shared, vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS } })).toThrow(
      /more than one subnet in the same AZ \(Shared\/Vpc\/AppSubnet1 and Shared\/Vpc\/BatchSubnet1; /,
    );
  });

  test('private の subnet group が複数ある VPC では、既定で AZ ごとに 1 つ選ぶ (EC2 Fleet は同じ AZ の別の subnet をまたげない)', () => {
    const app = new App();
    const shared = new ec2.Vpc(new Stack(app, 'Shared', { env: { region: 'us-west-2' } }), 'Vpc', {
      maxAzs: 2,
      natGateways: 1,
      subnetConfiguration: [
        { name: 'Public', subnetType: ec2.SubnetType.PUBLIC },
        { name: 'App', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
        { name: 'Batch', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      ],
    });
    const p = placement(Template.fromStack(new RunnerStack(app, 'Test', { config, env: { region: 'us-west-2' }, vpc: shared })));
    // subnet はほかのスタックへの参照 (REF) になるので、数で見る
    expect(p.subnetRefs.size).toBe(2);
  });

  test('既存の VPC の public subnet に置くと、AMI を作る instance の public IP は subnet の設定次第だと警告する', () => {
    const warnings = (props: Partial<RunnerStackProps>) =>
      Annotations.fromStack(new RunnerStack(new App(), 'Test', { config, ...props })).findWarning('*', Match.stringLikeRegexp('MapPublicIpOnLaunch'));
    expect(warnings({ vpc: existingVpc({ public: true }) })).toHaveLength(1);
    expect(warnings({ vpc: existingVpc({ public: true, private: true }) })).toHaveLength(0);
    expect(warnings({})).toHaveLength(0);
    // 同じ app で作った subnet でも、override や Aspect で後から変えられるので警告する
    const app = new App();
    const shared = new ec2.Vpc(new Stack(app, 'Shared'), 'Vpc', { natGateways: 0, subnetConfiguration: [{ name: 'Public', subnetType: ec2.SubnetType.PUBLIC }] });
    const stack = new RunnerStack(app, 'Test', { config, vpc: shared });
    expect(Annotations.fromStack(stack).findWarning('*', Match.stringLikeRegexp('MapPublicIpOnLaunch'))).toHaveLength(1);
  });

  describe('AMI を作る instance の subnet の public IP の設定を、deploy で AMI を作る前に確かめる', () => {
    const checks = (template: Template) => template.findResources('Custom::ImageBuildSubnetCheck');

    test('既存の VPC の public subnet では、AMI ごとに最初の subnet を確かめ、その AMI は確認のあとに作られる', () => {
      const template = synth({ vpc: existingVpc({ public: true }), config: { ...config, ec2Images: ['ubuntu', 'al2023'] } });
      const found = checks(template);
      expect(Object.keys(found)).toHaveLength(2);
      for (const check of Object.values(found)) {
        expect(check.Properties).toEqual(expect.objectContaining({ SubnetId: PUBLIC_SUBNETS[0] }));
      }
      const images = Object.values(template.findResources('AWS::ImageBuilder::Image'));
      expect(images).toHaveLength(2);
      // AMI ごとに別の確認に依存する
      const dependencies = images.map((image) => (image.DependsOn as string[]).filter((id) => id in found));
      expect(dependencies.map((ids) => ids.length)).toEqual([1, 1]);
      expect(new Set(dependencies.flat()).size).toBe(2);
      // Lambda と provider は 1 つを分け合う
      expect(Object.keys(template.findResources('AWS::Lambda::Function')).filter((id) => id.includes('SubnetCheckFunction'))).toHaveLength(1);
      template.hasResourceProperties('AWS::IAM::Policy', {
        PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Action: 'ec2:DescribeSubnets', Resource: '*' })]) },
      });
    });

    test('private subnet と、VPC を作るとき (今のテンプレート) には足さない', () => {
      expect(Object.keys(checks(synth({ vpc: existingVpc({ public: true, private: true }) })))).toHaveLength(0);
      expect(Object.keys(checks(synth({})))).toHaveLength(0);
    });

    describe('Lambda は Create だけを確かめるので、確かめ直す deploy では論理 ID を変える', () => {
      const idsOf = (props: Partial<RunnerStackProps>, images: RunnerConfig['ec2Images'] = ['ubuntu', 'al2023']) =>
        Object.keys(checks(synth({ vpc: existingVpc({ public: true }), ...props, config: { ...config, ec2Images: images } }))).sort();

      test('同じ config なら変わらず、subnet を替えると全部の AMI の確認が変わる', () => {
        const base = idsOf({});
        expect(idsOf({})).toEqual(base);
        const moved = idsOf({ vpcSubnets: { subnets: importSubnets([PUBLIC_SUBNETS[1]]) } });
        expect(moved.filter((id) => base.includes(id))).toEqual([]);
      });

      test('AMI を足しても外しても、ほかの AMI の確認は作り直さない (AMI を作らない deploy で確かめ直さない)', () => {
        const both = idsOf({});
        const ubuntu = idsOf({}, ['ubuntu']);
        expect(ubuntu).toHaveLength(1);
        expect(both).toEqual(expect.arrayContaining(ubuntu));
      });

      test('AMI の中身が変わると、その AMI の確認だけが変わる', () => {
        const base = idsOf({});
        const changed = idsOf({}, [{ name: 'ubuntu', os: 'ubuntu', php: '8.5' }, 'al2023']);
        expect(changed.filter((id) => base.includes(id))).toHaveLength(1);
      });

      test('ほかのスタックの VPC (subnet の ID が token) でも、別の subnet に替えれば変わる', () => {
        const ids = (subnet: number) => {
          const app = new App();
          const shared = new ec2.Vpc(new Stack(app, 'Shared'), 'Vpc', { natGateways: 0, subnetConfiguration: [{ name: 'Public', subnetType: ec2.SubnetType.PUBLIC }] });
          const stack = new RunnerStack(app, 'Test', { config, vpc: shared, vpcSubnets: { subnets: [shared.publicSubnets[subnet]] } });
          return Object.keys(Template.fromStack(stack).findResources('Custom::ImageBuildSubnetCheck'));
        };
        expect(ids(0)).toEqual(ids(0));
        expect(ids(1)).not.toEqual(ids(0));
      });

      test('別のスタックの、同じ論理 ID の subnet に替えても変わる', () => {
        const ids = (network: string) => {
          const app = new App();
          const shared = new ec2.Vpc(new Stack(app, network), 'Vpc', { natGateways: 0, subnetConfiguration: [{ name: 'Public', subnetType: ec2.SubnetType.PUBLIC }] });
          return Object.keys(Template.fromStack(new RunnerStack(app, 'Test', { config, vpc: shared })).findResources('Custom::ImageBuildSubnetCheck'));
        };
        expect(ids('NetA')).toEqual(ids('NetA'));
        expect(ids('NetB')).not.toEqual(ids('NetA'));
      });

      test('construct の時点で解決できない subnet の ID でも synth できる', () => {
        let ready = false;
        const subnetId = Lazy.string({
          produce: () => {
            if (!ready) throw new Error('not set yet');
            return PUBLIC_SUBNETS[0];
          },
        });
        const app = new App();
        const stack = new RunnerStack(app, 'Test', {
          config,
          vpc: (scope) => ec2.Vpc.fromVpcAttributes(scope, 'Vpc', { vpcId: VPC_ID, availabilityZones: ['us-west-2a'], publicSubnetIds: [subnetId] }),
        });
        ready = true;
        expect(Object.values(Template.fromStack(stack).findResources('Custom::ImageBuildSubnetCheck'))).toEqual([
          expect.objectContaining({ Properties: expect.objectContaining({ SubnetId: PUBLIC_SUBNETS[0] }) }),
        ]);
      });
    });
  });

  test('security group は渡した VPC に作り、外からの通信は全部断り、外への通信は全部通す', () => {
    synth({ vpc: existingVpc({ public: true }) }).hasResourceProperties('AWS::EC2::SecurityGroup', {
      VpcId: VPC_ID,
      GroupDescription: 'runner: inbound none, outbound all',
      SecurityGroupIngress: Match.absent(),
      SecurityGroupEgress: [{ CidrIp: '0.0.0.0/0', IpProtocol: '-1' }],
    });
  });

  test('ほかのスタックの VPC をそのまま渡せる', () => {
    const app = new App();
    const shared = new ec2.Vpc(new Stack(app, 'Shared'), 'Vpc', { natGateways: 1 });
    const template = Template.fromStack(new RunnerStack(app, 'Test', { config, vpc: shared }));
    template.resourceCountIs('AWS::EC2::VPC', 0);
    expect(placement(template).ec2NetworkInterfaces).toEqual([expect.objectContaining({ AssociatePublicIpAddress: false })]);
  });

  describe('関数で渡すと、スタックの env で Vpc.fromLookup できる', () => {
    const env = { account: '111111111111', region: 'us-west-2' };
    const vpc: RunnerVpc = (scope) => ec2.Vpc.fromLookup(scope, 'Vpc', { vpcId: VPC_ID });

    test('lookup の結果 (cdk.context.json) の subnet に置く', () => {
      const subnet = (subnetId: string, i: number) => ({ subnetId, cidr: `10.1.${i}.0/24`, availabilityZone: `us-west-2${'ab'[i]}`, routeTableId: `rtb-0${i}` });
      const app = new App({
        context: {
          [`vpc-provider:account=${env.account}:filter.vpc-id=${VPC_ID}:region=${env.region}:returnAsymmetricSubnets=true`]: {
            vpcId: VPC_ID,
            vpcCidrBlock: '10.1.0.0/16',
            availabilityZones: [],
            subnetGroups: [
              { name: 'Public', type: 'Public', subnets: PUBLIC_SUBNETS.map(subnet) },
              { name: 'Private', type: 'Private', subnets: PRIVATE_SUBNETS.map(subnet) },
            ],
          },
        },
      });
      const p = placement(Template.fromStack(new RunnerStack(app, 'Test', { config, env, vpc })));
      expect(p.ec2Subnets).toEqual(PRIVATE_SUBNETS);
      expect(p.ec2NetworkInterfaces).toEqual([expect.objectContaining({ AssociatePublicIpAddress: false })]);
    });

    test.each<[string, ec2.SubnetSelection | undefined]>([
      ['省略', undefined],
      // 仮の VPC の subnet に合わず 0 個になる選び方
      ['ID', { subnetFilters: [ec2.SubnetFilter.byIds(PRIVATE_SUBNETS)] }],
      ['subnet group の名前', { subnetGroupName: 'App' }],
      ['AZ', { availabilityZones: ['us-west-2a'] }],
    ])('lookup の結果がまだ無い (CLI が lookup する前の) synth でも、vpcSubnets が %s ならエラーにしない', (_, vpcSubnets) => {
      expect(() => new RunnerStack(new App(), 'Test', { config, env, vpc, vpcSubnets })).not.toThrow();
    });
  });

  test('availabilityZones と既存の VPC を両方書くとエラー', () => {
    expect(() =>
      synth({ config: { ...config, availabilityZones: ['us-west-2a', 'us-west-2b'] }, env: { region: 'us-west-2' }, vpc: existingVpc({ public: true }) }),
    ).toThrow(/availabilityZones cannot be set together with vpc/);
  });

  /** AZ を token で書いて import した 2 つの private subnet */
  const subnetsInAzs = (azs: readonly string[]): Partial<RunnerStackProps> => ({
    vpc: existingVpc({ private: true }),
    vpcSubnets: { subnets: PRIVATE_SUBNETS.map((subnetId, i) => ec2.Subnet.fromSubnetAttributes(new Stack(), `S${i}`, { subnetId, availabilityZone: azs[i] })) },
  });

  test.each<[string, () => string[]]>([
    ['Fn.getAzs() と Fn.getAzs(Aws.REGION)', () => [Fn.select(0, Fn.getAzs()), Fn.select(0, Fn.getAzs(Aws.REGION))]],
    // 並びに token が残るので、Fn::Select のまま解決される
    ['リテラルと、並びの要素を Fn::Select で選んだもの', () => ['us-west-2a', Fn.select(0, ['us-west-2a', Fn.select(1, Fn.getAzs())])]],
    ['同じスタックの同じ参照を別々の token にしたもの', () => [Fn.ref('Az'), Fn.ref('Az')]],
    [
      '文字列に解決される token を分け方を変えてつないだもの',
      () => [`${Lazy.string({ produce: () => 'us-west-2' })}a`, `${Lazy.string({ produce: () => 'us-west-' })}${Lazy.string({ produce: () => '2a' })}`],
    ],
  ])('同じ AZ を別の書き方の token にしても、同じ AZ と見てエラー (%s)', (_, azs) => {
    expect(() => synth(subnetsInAzs(azs()))).toThrow(/more than one subnet in the same AZ/);
  });

  test('別々のスタックの同じ論理 ID を参照する AZ は、同じ AZ と見なさない', () => {
    const azs = ['NetA', 'NetB'].map((name) => new CfnParameter(new Stack(new App(), name), 'Az').valueAsString);
    expect(() => synth(subnetsInAzs(azs))).not.toThrow();
    // 参照を Fn::Select で包んでも同じ
    const lists = ['NetA', 'NetB'].map((name) => new CfnParameter(new Stack(new App(), name), 'Azs', { type: 'List<AWS::EC2::AvailabilityZone::Name>' }).valueAsList);
    expect(() => synth(subnetsInAzs(lists.map((list) => Fn.select(0, list))))).not.toThrow();
  });

  test('同じスタックの同じ参照は、Fn::Select で包んでも同じ AZ と見てエラー', () => {
    const az = new CfnParameter(new Stack(new App(), 'Net'), 'Az').valueAsString;
    expect(() => synth(subnetsInAzs([az, Fn.select(0, [az, Fn.select(1, Fn.getAzs())])]))).toThrow(/more than one subnet in the same AZ/);
  });

  test('AZ を list token で書いた VPC では、subnet が 1 つなら synth でき、2 つ以上なら AZ を書くよう案内する', () => {
    const vpc = (count: number): RunnerVpc => (scope) =>
      ec2.Vpc.fromVpcAttributes(scope, 'Vpc', { vpcId: VPC_ID, availabilityZones: Fn.getAzs(), privateSubnetIds: PRIVATE_SUBNETS.slice(0, count) });
    expect(() => synth({ vpc: vpc(1) })).not.toThrow();
    expect(() => synth({ vpc: vpc(2), vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS } })).toThrow(/subnets whose AZ is unknown/);
  });

  test('vpc を渡さずに vpcSubnets を書くとエラー', () => {
    expect(() => synth({ vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC } })).toThrow(/vpcSubnets requires vpc/);
  });

  test.each<[string, Partial<RunnerStackProps>, RegExp]>([
    [
      '同じ AZ の 2 つの subnet',
      {
        vpc: existingVpc({ private: true }),
        vpcSubnets: { subnets: PRIVATE_SUBNETS.map((subnetId, i) => ec2.Subnet.fromSubnetAttributes(new Stack(), `S${i}`, { subnetId, availabilityZone: 'us-west-2a' })) },
      },
      /more than one subnet in the same AZ \(us-west-2a: subnet-0bbbbbbbbbbbbbbb1 and subnet-0bbbbbbbbbbbbbbb2\)/,
    ],
    [
      'public と private を混ぜた subnet',
      // VPC の subnet と別のオブジェクトでも、ID で public subnet だと分かる
      {
        vpc: existingVpc({ public: true, private: true }),
        vpcSubnets: { subnets: importSubnets([PUBLIC_SUBNETS[0], PRIVATE_SUBNETS[0]]) },
      },
      /either only public subnets or only private subnets/,
    ],
    [
      'AZ を書かずに import した、VPC では同じ AZ の 2 つの subnet',
      { vpc: existingVpc({ private: true, isolated: true }), vpcSubnets: { subnets: importSubnets([PRIVATE_SUBNETS[0], ISOLATED_SUBNETS[0]]) } },
      /more than one subnet in the same AZ \(us-west-2a: subnet-0bbbbbbbbbbbbbbb1 and subnet-0ccccccccccccccc1\)/,
    ],
    [
      '別々に書いた同じ AZ の token を持つ 2 つの subnet',
      {
        vpc: existingVpc({ private: true }),
        vpcSubnets: {
          subnets: PRIVATE_SUBNETS.map((subnetId, i) =>
            ec2.Subnet.fromSubnetAttributes(new Stack(), `S${i}`, { subnetId, availabilityZone: Fn.select(0, Fn.getAzs()) }),
          ),
        },
      },
      /more than one subnet in the same AZ \(subnet-0bbbbbbbbbbbbbbb1 and subnet-0bbbbbbbbbbbbbbb2\)/,
    ],
    [
      'VPC が知らず、AZ も書かずに import した subnet を含む 2 つの subnet',
      { vpc: existingVpc({ private: true }), vpcSubnets: { subnets: importSubnets([PRIVATE_SUBNETS[0], 'subnet-0ddddddddddddddd1']) } },
      /subnets whose AZ is unknown \(subnet-0ddddddddddddddd1\)/,
    ],
    [
      '種類を書かずに、既定の種類に無い subnet を ID で絞る',
      { vpc: existingVpc({ public: true, isolated: true }), vpcSubnets: { subnetFilters: [ec2.SubnetFilter.byIds(ISOLATED_SUBNETS)] } },
      /without subnetType, subnetGroupName or subnets, it chooses from the Public subnets/,
    ],
    ['subnet を 1 つも選ばない', { vpc: existingVpc({ public: true }), vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC, subnetFilters: [ec2.SubnetFilter.byIds([])] } }, /selects no subnets/],
  ])('%s を選ぶとエラー', (_, props, error) => {
    expect(() => synth(props)).toThrow(error);
  });

  test('不正なネットワークではスタックを作れず、App ツリーにも残らない', () => {
    const app = new App();
    expect(() => new RunnerStack(app, 'Test', { config, vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC } })).toThrow(/vpcSubnets/);
    expect(app.node.tryFindChild('Test')).toBeUndefined();
  });
});
