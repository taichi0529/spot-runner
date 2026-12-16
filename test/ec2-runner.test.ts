import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import type { RunnerConfig } from '../lib/config';
import { RunnerStack } from '../lib';

const config: RunnerConfig = {
  github: { owner: 'my-org', repo: 'my-repo' },
  projectName: 'TestRunner',
  architecture: 'arm64',
  // 元の実装で作っていた 3 つの AMI
  ec2Images: ['ubuntu', 'al2023', { name: 'ubuntu-php85', os: 'ubuntu', php: '8.5' }],
};

function synth(overrides: Partial<RunnerConfig> = {}) {
  const app = new App();
  return Template.fromStack(new RunnerStack(app, 'Test', { config: { ...config, ...overrides } }));
}

/** Fn::Join の DefinitionString から、ARN などの参照を除いた state machine の定義を取り出す */
function launchStates(template: Template) {
  const [machine] = Object.values(template.findResources('AWS::StepFunctions::StateMachine'));
  const [, parts] = machine.Properties.DefinitionString['Fn::Join'];
  const definition = JSON.parse(parts.map((p: unknown) => (typeof p === 'string' ? p : 'REF')).join(''));
  return definition.States.Attempt.Branches[0].States.Launch.Branches[0].States;
}

function launchTemplates(template: Template) {
  return Object.values(template.findResources('AWS::EC2::LaunchTemplate'));
}

function userData(template: Template): string {
  return launchTemplates(template)[0].Properties.LaunchTemplateData.UserData['Fn::Base64'];
}

describe('Ec2Runner', () => {
  test('ジョブの AMI ($.os) の launch template を選ぶ', () => {
    const states = launchStates(synth());
    expect(states.ChooseEc2Os).toEqual({
      Type: 'Choice',
      Choices: [
        { And: [{ Variable: '$.os', IsPresent: true }, { Variable: '$.os', StringEquals: 'ubuntu' }], Next: 'UseEc2Ubuntu' },
        { And: [{ Variable: '$.os', IsPresent: true }, { Variable: '$.os', StringEquals: 'al2023' }], Next: 'UseEc2Al2023' },
        { And: [{ Variable: '$.os', IsPresent: true }, { Variable: '$.os', StringEquals: 'ubuntu-php85' }], Next: 'UseEc2UbuntuPhp85' },
      ],
      Default: 'UnknownEc2Os',
    });
    expect(states.UseEc2Al2023).toMatchObject({ Type: 'Pass', ResultPath: '$.launchTemplate', Next: 'ChooseEc2Size' });
    expect(Object.keys(states.UseEc2Al2023.Result)).toEqual(['id', 'version']);
    // 未知の OS は起動し直しても無駄なので、オーケストレーターがそのまま失敗させる
    expect(states.UnknownEc2Os).toMatchObject({ Type: 'Fail', Error: 'UnknownProvider' });
    expect(states.RunEc2Spot.Parameters.LaunchTemplateConfigs[0].LaunchTemplateSpecification).toEqual({
      'LaunchTemplateId.$': '$.launchTemplate.id',
      'Version.$': '$.launchTemplate.version',
    });
  });

  test('Spot で起動し、失敗 (例外か instance が無い) したらオンデマンドで起動し直す', () => {
    const states = launchStates(synth());

    expect(states.RunEc2Spot).toMatchObject({
      Resource: 'arn:REF:states:::aws-sdk:ec2:createFleet',
      TimeoutSeconds: 60,
      ResultPath: '$.spot',
      Parameters: {
        Type: 'instant',
        TargetCapacitySpecification: { TotalTargetCapacity: 1, DefaultTargetCapacityType: 'spot' },
        SpotOptions: { AllocationStrategy: 'capacity-optimized-prioritized' },
        'ClientToken.$': "States.Format('{}-spot', States.Hash(States.Format('{}/{}', $$.Execution.Id, $.jit.runnerId), 'SHA-1'))",
      },
      // タイムアウトでは instance が起動済みかもしれないので、オンデマンドを重ねない
      Catch: [{ ErrorEquals: ['States.TaskFailed'], ResultPath: '$.spotError', Next: 'RunEc2OnDemand' }],
      Next: 'Ec2SpotStarted',
    });
    expect(states.Ec2SpotStarted).toEqual({
      Type: 'Choice',
      Choices: [{ Variable: '$.spot.Instances[0].InstanceIds[0]', IsPresent: false, Next: 'RunEc2OnDemand' }],
      Default: 'Ec2Started',
    });
    expect(states.RunEc2OnDemand).toMatchObject({
      ResultPath: '$.onDemand',
      Parameters: {
        TargetCapacitySpecification: { TotalTargetCapacity: 1, DefaultTargetCapacityType: 'on-demand' },
        OnDemandOptions: { AllocationStrategy: 'prioritized' },
        // runner ID は repository ごとに振られるので、実行の ID (state machine の ARN を含む) も入れて、ほかのスタックと重ならないようにする
        'ClientToken.$': "States.Format('{}-on-demand', States.Hash(States.Format('{}/{}', $$.Execution.Id, $.jit.runnerId), 'SHA-1'))",
      },
    });
    expect(states.Ec2OnDemandStarted.Choices).toEqual([
      { Variable: '$.onDemand.Instances[0].InstanceIds[0]', IsPresent: false, Next: 'Ec2CreateFleetFailed' },
    ]);
    expect(states.Ec2OnDemandStarted.Default).toBe('RecordEc2OnDemand');
  });

  test('オンデマンドで起動したらメトリクスに 1 を送り、送れなくても起動は成功にする。アラームを作る', () => {
    const template = synth();
    expect(launchStates(template).RecordEc2OnDemand).toMatchObject({
      Resource: 'arn:REF:states:::aws-sdk:cloudwatch:putMetricData',
      TimeoutSeconds: 5,
      Retry: [{ ErrorEquals: ['States.ALL'], MaxAttempts: 2, IntervalSeconds: 1 }],
      Parameters: {
        Namespace: 'SelfHostedRunner',
        MetricData: [
          {
            MetricName: 'OnDemandLaunches',
            Dimensions: [
              { Name: 'Project', Value: 'TestRunner' },
              { Name: 'Provider', Value: 'ec2' },
            ],
            Value: 1,
            Unit: 'Count',
          },
        ],
      },
      ResultPath: null,
      Catch: [{ ErrorEquals: ['States.ALL'], ResultPath: null, Next: 'Ec2Started' }],
      Next: 'Ec2Started',
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      Namespace: 'SelfHostedRunner',
      MetricName: 'OnDemandLaunches',
      Dimensions: [
        { Name: 'Project', Value: 'TestRunner' },
        { Name: 'Provider', Value: 'ec2' },
      ],
      Statistic: 'Sum',
      Period: 300,
      Threshold: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      EvaluationPeriods: 6,
      DatapointsToAlarm: 1,
      TreatMissingData: 'notBreaching',
    });
    // state machine の role がメトリクスを送れる
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Action: 'cloudwatch:PutMetricData', Resource: '*' })]) },
    });
  });

  test('instance には JIT config そのものではなく secret の ID をタグで渡し、コスト配分タグを付ける', () => {
    const { Parameters } = launchStates(synth()).RunEc2Spot;
    expect(Parameters.TagSpecifications).toEqual([
      {
        ResourceType: 'instance',
        Tags: [
          { Key: 'Project', Value: 'TestRunner' },
          { Key: 'TestRunner-RunnerProvider', Value: 'ec2' },
          { Key: 'RunnerJitSecretId', 'Value.$': '$.jit.secretId' },
          { Key: 'RunnerName', 'Value.$': '$.runnerName' },
          // ジョブの repository (コスト配分タグにすると repository ごとに費用を分けられる)
          { Key: 'GitHubRepository', 'Value.$': "States.Format('my-org/{}', $.repo)" },
        ],
      },
      // root volume にもジョブの repository のタグ (launch template の volume のタグと合わさる)
      { ResourceType: 'volume', Tags: [{ Key: 'GitHubRepository', 'Value.$': "States.Format('my-org/{}', $.repo)" }] },
    ]);
  });

  test.each([
    ['arm64', ['c9g.large', 'c8g.large', 'c7g.large', 'm9g.large', 'm8g.large', 'm7g.large', 'r9g.large', 'r8g.large', 'r7g.large']],
    ['x86_64', ['c8i.large', 'c7i.large', 'm8i.large', 'm7i.large']],
  ] as const)('architecture が %s ならそのインスタンスタイプを、c 系の新しい世代から優先して起動する', (architecture, types) => {
    const states = launchStates(synth({ architecture }));
    const overrides = states.UseEc2SizeLARGE.Result;
    // インスタンスタイプごとに 2 つの public subnet
    expect(overrides).toHaveLength(types.length * 2);
    expect([...new Set(overrides.map((o: { InstanceType: string }) => o.InstanceType))]).toEqual(types);
    // Priority は並べた順 (小さいほど優先)。同じタイプはどの subnet でも同じ
    expect(overrides.map((o: { InstanceType: string; Priority: number }) => [o.InstanceType, o.Priority])).toEqual(
      types.flatMap((type, i) => [
        [type, i],
        [type, i],
      ]),
    );
    for (const id of ['RunEc2Spot', 'RunEc2OnDemand']) {
      expect(states[id].Parameters.LaunchTemplateConfigs[0]['Overrides.$']).toBe('$.fleetOverrides');
    }
  });

  test('architecture、ec2InstanceFamilies と spot を省略した config と、既定の値を書いた config は、同じテンプレートになる', () => {
    expect(synth({ architecture: undefined, ec2InstanceFamilies: undefined, spot: undefined }).toJSON()).toEqual(
      synth({
        architecture: 'arm64',
        ec2InstanceFamilies: ['c9g', 'c8g', 'c7g', 'm9g', 'm8g', 'm7g', 'r9g', 'r8g', 'r7g'],
        spot: true,
      }).toJSON(),
    );
  });

  test('ec2InstanceFamilies を書くと、その順の Priority でジョブのサイズのインスタンスタイプを候補にする', () => {
    const states = launchStates(synth({ ec2InstanceFamilies: ['m7g', 'c7g'], sizes: ['large', 'xlarge'] }));
    for (const [state, size] of [['UseEc2SizeLARGE', 'large'], ['UseEc2SizeXLARGE', 'xlarge']]) {
      expect(states[state].Result.map((o: { InstanceType: string; Priority: number }) => [o.InstanceType, o.Priority])).toEqual([
        [`m7g.${size}`, 0],
        [`m7g.${size}`, 0],
        [`c7g.${size}`, 1],
        [`c7g.${size}`, 1],
      ]);
    }
  });

  test('spot が false なら Spot を通らずオンデマンドで起動し、オンデマンドの起動を数えない', () => {
    const template = synth({ spot: false });
    const states = launchStates(template);
    expect(states.RunEc2Spot).toBeUndefined();
    expect(states.Ec2SpotStarted).toBeUndefined();
    expect(states.RecordEc2OnDemand).toBeUndefined();
    expect(states.UseEc2SizeLARGE.Next).toBe('RunEc2OnDemand');
    expect(states.RunEc2OnDemand.Parameters).toMatchObject({
      TargetCapacitySpecification: { TotalTargetCapacity: 1, DefaultTargetCapacityType: 'on-demand' },
      OnDemandOptions: { AllocationStrategy: 'prioritized' },
    });
    expect(states.RunEc2OnDemand.Parameters.SpotOptions).toBeUndefined();
    expect(states.Ec2OnDemandStarted).toEqual({
      Type: 'Choice',
      Choices: [{ Variable: '$.onDemand.Instances[0].InstanceIds[0]', IsPresent: false, Next: 'Ec2CreateFleetFailed' }],
      Default: 'Ec2Started',
    });
    expect(states.Ec2CreateFleetFailed).toMatchObject({ Type: 'Fail', Error: 'CreateFleetFailed', Cause: 'Could not launch the instance as On-Demand' });
    template.resourcePropertiesCountIs('AWS::CloudWatch::Alarm', { MetricName: 'OnDemandLaunches' }, 0);
  });

  test('ジョブのサイズ ($.size) のインスタンスタイプを候補にする。config に無いサイズは起動しない', () => {
    const states = launchStates(synth({ sizes: ['large', '2xlarge'] }));
    expect(states.ChooseEc2Size).toEqual({
      Type: 'Choice',
      Choices: [
        {
          // サイズを送らない前の webhook のジョブは large
          Or: [{ Variable: '$.size', IsPresent: false }, { And: [{ Variable: '$.size', IsPresent: true }, { Variable: '$.size', StringEquals: 'large' }] }],
          Next: 'UseEc2SizeLARGE',
        },
        { And: [{ Variable: '$.size', IsPresent: true }, { Variable: '$.size', StringEquals: '2xlarge' }], Next: 'UseEc2Size2XLARGE' },
      ],
      Default: 'UnknownEc2Size',
    });
    expect(states.UseEc2Size2XLARGE).toMatchObject({ Type: 'Pass', ResultPath: '$.fleetOverrides', Next: 'RunEc2Spot' });
    expect([...new Set(states.UseEc2Size2XLARGE.Result.map((o: { InstanceType: string }) => o.InstanceType))]).toEqual(
      ['c9g', 'c8g', 'c7g', 'm9g', 'm8g', 'm7g', 'r9g', 'r8g', 'r7g'].map((f) => `${f}.2xlarge`),
    );
    expect(states.UseEc2SizeXLARGE).toBeUndefined();
    expect(states.UnknownEc2Size).toMatchObject({ Type: 'Fail', Error: 'UnknownProvider' });
  });

  test.each([
    ['ubuntu', '/dev/sda1'],
    ['al2023', '/dev/xvda'],
    ['ubuntu-php85', '/dev/sda1'],
  ])('%s の launch template は、Image Builder が書いたパラメータの AMI で起動する', (os, rootDevice) => {
    synth().hasResourceProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateData: Match.objectLike({
        ImageId: `resolve:ssm:/imagebuilder/TestRunner/runner/${os}`,
        BlockDeviceMappings: [{ DeviceName: rootDevice, Ebs: { DeleteOnTermination: true, Encrypted: true, VolumeSize: 30, VolumeType: 'gp3' } }],
      }),
    });
  });

  test('launch template は、パラメータを書く AMI ができてから作る', () => {
    const template = synth();
    const resources = template.toJSON().Resources as Record<string, { Type: string; DependsOn?: string[] }>;
    for (const [os, lt] of [['Ubuntu', 'UbuntuLaunchTemplate'], ['Al2023', 'Al2023LaunchTemplate'], ['UbuntuPhp85', 'UbuntuPhp85LaunchTemplate']]) {
      const [ltId] = Object.keys(resources).filter((id) => resources[id].Type === 'AWS::EC2::LaunchTemplate' && id.startsWith(`Ec2Runner${lt}`));
      const [imageId] = Object.keys(resources).filter((id) => resources[id].Type === 'AWS::ImageBuilder::Image' && id.includes(`${os}Image`));
      expect(resources[ltId].DependsOn).toContain(imageId);
    }
  });

  test('IMDSv2 必須でホップ制限 1、shutdown で terminate し、instance と volume にコスト配分タグを付ける', () => {
    const template = synth();
    expect(launchTemplates(template)).toHaveLength(3);
    template.allResourcesProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateData: Match.objectLike({
        MetadataOptions: { HttpTokens: 'required', HttpPutResponseHopLimit: 1, InstanceMetadataTags: 'enabled' },
        InstanceInitiatedShutdownBehavior: 'terminate',
        TagSpecifications: [
          { ResourceType: 'instance', Tags: Match.arrayWith([{ Key: 'TestRunner-RunnerProvider', Value: 'ec2' }]) },
          {
            ResourceType: 'volume',
            Tags: Match.arrayWith([
              { Key: 'Project', Value: 'TestRunner' },
              { Key: 'TestRunner-RunnerProvider', Value: 'ec2' },
            ]),
          },
        ],
      }),
    });
  });

  test('IMDS のタグを有効にしているので、instance に付くタグのキーに / を使わない (使うと起動できない)', () => {
    const template = synth();
    const keys = launchTemplates(template).flatMap((lt) =>
      lt.Properties.LaunchTemplateData.TagSpecifications.flatMap((s: { Tags: { Key: string }[] }) => s.Tags.map((t) => t.Key)),
    );
    const fleetKeys = launchStates(template).RunEc2Spot.Parameters.TagSpecifications[0].Tags.map((t: { Key: string }) => t.Key);
    for (const key of [...keys, ...fleetKeys]) {
      expect(key).toMatch(/^[A-Za-z0-9+\-=.,_:@]+$/);
    }
  });

  test('user data は AMI に入れた runner を見張り付きで動かし、IMDS を止めてからジョブを受ける (インストールはしない)', () => {
    const template = synth();
    const script = userData(template);
    // どちらの OS も同じ user data
    expect(new Set(launchTemplates(template).map((lt) => JSON.stringify(lt.Properties.LaunchTemplateData.UserData))).size).toBe(1);
    expect(script).toMatch(/^#!\/bin\/bash\nJIT_SECRET_TAG='RunnerJitSecretId'\nRUNNER_IDLE_TIMEOUT_SECONDS='1800'\n/);
    expect(script).not.toMatch(/apt-get|dnf |awscliv2|actions-runner-linux/);
    // 作る AMI の user data には、ami の AMI だけに足す確認 (ami-check.sh) を入れない
    expect(script).not.toContain('The AMI does not have what the ec2 runner needs');
    expect(script).not.toContain('ROOT_DEVICE');
    // SSM Agent は Ubuntu (snap) でも AL2023 (systemd) でも止める
    expect(script).toContain('snap stop --disable amazon-ssm-agent');
    expect(script).toContain('systemctl disable --now amazon-ssm-agent');
    expect(script.indexOf('Could not stop the SSM Agent')).toBeLessThan(script.indexOf('get-secret-value'));
    const disableImds = script.indexOf('--http-endpoint disabled');
    expect(disableImds).toBeGreaterThan(script.indexOf('get-secret-value'));
    // IMDS が実際に止まったことを確かめてから runner を動かす
    const imdsStopped = script.indexOf('Could not disable IMDS');
    expect(imdsStopped).toBeGreaterThan(disableImds);
    expect(script.indexOf('/usr/local/bin/runner-supervise "$jit_config"')).toBeGreaterThan(imdsStopped);
  });

  test('runner は cloud-init とは別の systemd の unit で動かし、shutdown で network より先に止めて SIGTERM を見張りに渡す', () => {
    const script = userData(synth());
    // user data の最後の、runner を起動するコマンド (行の継続をつなげる)
    const run = script.slice(script.indexOf('\nsystemd-run ') + 1).replace(/\\\n\s*/g, '');
    for (const option of [
      '--unit=github-runner',
      // 説明が無いとコマンド (JIT config を含む) が unit の説明になり、起動のメッセージでコンソール出力に出る
      '--description="GitHub Actions runner"',
      // runner の終了を待ってから EXIT の trap で instance を止める
      '--wait',
      '--uid=runner',
      // supervise.sh は ./run.sh を動かす
      '--working-directory=/home/runner',
      // shutdown では network より先に止まる
      '--property=After=network-online.target',
      '--property=Wants=network-online.target',
      // SIGTERM は見張りだけが受け、run.sh に渡す (RUNNER_MANUALLY_TRAP_SIG)
      '--property=KillMode=mixed',
      '--property=TimeoutStopSec=5min',
      // ジョブの中の OOM で unit ごと止めず、タスクの数も絞らない (cloud-init の unit と同じ)
      '--property=OOMPolicy=continue',
      '--property=TasksMax=infinity',
      // systemd が足す環境変数を消し、今までと同じものだけを渡す
      '/usr/bin/env -i',
      'HOME=/home/runner',
      'RUNNER_MANUALLY_TRAP_SIG=1',
      'RUNNER_IDLE_TIMEOUT_SECONDS="$RUNNER_IDLE_TIMEOUT_SECONDS"',
      // ジョブには GitHub-hosted runner と同じような PATH と locale を渡す
      'LANG=C.UTF-8',
      'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin',
      // 見張りの時間切れなどの出力をコンソール出力に残す
      '--property=StandardOutput=journal+console',
      '--property=StandardError=journal+console',
    ]) {
      expect(run).toContain(` ${option} `);
    }
    expect(run).toMatch(/^systemd-run [^\n]* \/usr\/local\/bin\/runner-supervise "\$jit_config" \|\| true$/);
  });

  test('instance role は JIT config の secret の読み書きと、ec2 の runner の IMDS の設定変更だけ', () => {
    const template = synth();
    const [policy] = Object.values(template.findResources('AWS::IAM::Policy')).filter((p) =>
      p.Properties.Roles.some((r: { Ref: string }) => r.Ref.includes('InstanceRole')),
    );
    expect(policy.Properties.PolicyDocument.Statement).toEqual([
      expect.objectContaining({ Action: ['secretsmanager:GetSecretValue', 'secretsmanager:DeleteSecret'] }),
      expect.objectContaining({
        Action: 'ec2:ModifyInstanceMetadataOptions',
        Condition: {
          StringEquals: { 'aws:ResourceTag/TestRunner-RunnerProvider': 'ec2', 'ec2:Attribute/HttpEndpoint': 'disabled' },
          Null: { 'ec2:Attribute/HttpEndpoint': 'false', 'aws:ResourceTag/RunnerName': 'false' },
        },
      }),
    ]);
  });

  test('state machine は instance role だけを ec2 に渡せ、Spot / EC2 Fleet の service-linked role を作れる', () => {
    const template = synth();
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          // launch template の AMI のパラメータを起動時に読む
          Match.objectLike({
            Action: 'ssm:GetParameters',
            Resource: ['ubuntu', 'al2023', 'ubuntu-php85'].map((os) => ({
              'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':ssm:', { Ref: 'AWS::Region' }, ':', { Ref: 'AWS::AccountId' }, `:parameter/imagebuilder/TestRunner/runner/${os}`]],
            })),
          }),
          Match.objectLike({ Action: 'ec2:CreateTags', Condition: { StringEquals: { 'ec2:CreateAction': ['CreateFleet', 'RunInstances'] } } }),
          Match.objectLike({ Action: 'iam:PassRole', Condition: { StringEquals: { 'iam:PassedToService': 'ec2.amazonaws.com' } } }),
          Match.objectLike({
            Action: 'iam:CreateServiceLinkedRole',
            Condition: { StringEquals: { 'iam:AWSServiceName': ['ec2fleet.amazonaws.com', 'spot.amazonaws.com'] } },
          }),
        ]),
      },
    });
  });

  test('ec2Images を省略すると、Ubuntu の launch template だけを作り、ジョブの AMI はそれだけを選ぶ', () => {
    const template = synth({ ec2Images: undefined });
    expect(launchTemplates(template)).toHaveLength(1);
    expect(launchStates(template).ChooseEc2Os.Choices).toEqual([
      { And: [{ Variable: '$.os', IsPresent: true }, { Variable: '$.os', StringEquals: 'ubuntu' }], Next: 'UseEc2Ubuntu' },
    ]);
  });

  test('ubuntu を作らない config でも、config の AMI の launch template を OS の root volume で作る', () => {
    const template = synth({ ec2Images: [{ name: 'tools', os: 'al2023' }] });
    expect(launchTemplates(template)).toHaveLength(1);
    template.hasResourceProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateData: Match.objectLike({
        ImageId: 'resolve:ssm:/imagebuilder/TestRunner/runner/tools',
        BlockDeviceMappings: [Match.objectLike({ DeviceName: '/dev/xvda' })],
      }),
    });
    expect(launchStates(template).ChooseEc2Os.Choices).toEqual([
      { And: [{ Variable: '$.os', IsPresent: true }, { Variable: '$.os', StringEquals: 'tools' }], Next: 'UseEc2Tools' },
    ]);
  });

  describe('自分で作った AMI (ami)', () => {
    const ssmGetParameters = (template: Template) =>
      Object.values(template.findResources('AWS::IAM::Policy'))
        .flatMap((p) => p.Properties.PolicyDocument.Statement)
        .filter((s: { Action: unknown }) => s.Action === 'ssm:GetParameters');

    test('AMI の ID を書くと、その AMI の launch template を作り、Image Builder のリソースは作らない', () => {
      const template = synth({ ec2Images: [{ name: 'mine', os: 'al2023', ami: 'ami-0123456789abcdef0' }] });
      expect(launchTemplates(template)).toHaveLength(1);
      template.hasResourceProperties('AWS::EC2::LaunchTemplate', {
        LaunchTemplateData: Match.objectLike({
          ImageId: 'ami-0123456789abcdef0',
          BlockDeviceMappings: [Match.objectLike({ DeviceName: '/dev/xvda' })],
        }),
      });
      for (const type of ['Component', 'ImageRecipe', 'Image', 'ImagePipeline', 'InfrastructureConfiguration', 'DistributionConfiguration']) {
        template.resourceCountIs(`AWS::ImageBuilder::${type}`, 0);
      }
      // 古い AMI を片付ける Lambda と、AMI を作るのに失敗したときのアラームも作らない
      template.resourcePropertiesCountIs('AWS::Lambda::Function', { Environment: { Variables: Match.objectLike({ IMAGE_TAG_KEY: Match.anyValue() }) } }, 0);
      template.resourcePropertiesCountIs('AWS::CloudWatch::Alarm', { AlarmDescription: Match.stringLikeRegexp('Building an AMI') }, 0);
      // launch template は AMI ができるのを待たない
      const [lt] = Object.values(template.toJSON().Resources as Record<string, { Type: string; DependsOn?: string[] }>).filter((r) => r.Type === 'AWS::EC2::LaunchTemplate');
      expect(lt.DependsOn?.filter((id) => id.includes('Image'))).toEqual([]);
      // パラメータを読まないので、state machine に ssm:GetParameters を許さない
      expect(ssmGetParameters(template)).toEqual([]);
      expect(launchStates(template).ChooseEc2Os.Choices).toEqual([
        { And: [{ Variable: '$.os', IsPresent: true }, { Variable: '$.os', StringEquals: 'mine' }], Next: 'UseEc2Mine' },
      ]);
    });

    test.each([
      ['ssm:/my-team/runner-ami', '/my-team/runner-ami', 'parameter/my-team/runner-ami'],
      ['ssm:runner-ami', 'runner-ami', 'parameter/runner-ami'],
    ])('%s を書くと、起動のたびにそのパラメータの AMI で起動し、state machine はそのパラメータだけを読める', (ami, name, arnSuffix) => {
      const template = synth({ ec2Images: [{ name: 'mine', os: 'ubuntu', ami }] });
      template.hasResourceProperties('AWS::EC2::LaunchTemplate', {
        LaunchTemplateData: Match.objectLike({ ImageId: `resolve:ssm:${name}`, BlockDeviceMappings: [Match.objectLike({ DeviceName: '/dev/sda1' })] }),
      });
      template.resourceCountIs('AWS::ImageBuilder::Image', 0);
      expect(ssmGetParameters(template)).toEqual([
        expect.objectContaining({
          Resource: { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':ssm:', { Ref: 'AWS::Region' }, ':', { Ref: 'AWS::AccountId' }, `:${arnSuffix}`]] },
        }),
      ]);
    });

    test('Image Builder で作る AMI と自分の AMI を並べると、作る AMI だけを作り、それぞれのラベルで選べる', () => {
      const template = synth({
        ec2Images: ['ubuntu', { name: 'mine', os: 'ubuntu', ami: 'ami-0123456789abcdef0' }, { name: 'team', os: 'al2023', ami: 'ssm:/my-team/runner-ami' }],
      });
      template.resourceCountIs('AWS::ImageBuilder::Image', 1);
      template.resourceCountIs('AWS::ImageBuilder::ImagePipeline', 1);
      template.hasResourceProperties('AWS::ImageBuilder::Component', { Name: 'TestRunner-runner-ubuntu' });
      // 片付けの Lambda は作る AMI のパラメータだけを見る
      template.hasResourceProperties('AWS::Lambda::Function', {
        Environment: { Variables: { IMAGE_TAG_KEY: 'TestRunner-RunnerImage', IMAGE_PARAMETERS: JSON.stringify({ ubuntu: '/imagebuilder/TestRunner/runner/ubuntu' }) } },
      });
      expect(launchTemplates(template).map((lt) => lt.Properties.LaunchTemplateData.ImageId)).toEqual([
        'resolve:ssm:/imagebuilder/TestRunner/runner/ubuntu',
        'ami-0123456789abcdef0',
        'resolve:ssm:/my-team/runner-ami',
      ]);
      expect(launchStates(template).ChooseEc2Os.Choices.map((c: { Next: string }) => c.Next)).toEqual(['UseEc2Ubuntu', 'UseEc2Mine', 'UseEc2Team']);
      const [statement] = ssmGetParameters(template);
      expect(statement.Resource.map((r: { 'Fn::Join': [string, unknown[]] }) => r['Fn::Join'][1].at(-1))).toEqual([
        ':parameter/imagebuilder/TestRunner/runner/ubuntu',
        ':parameter/my-team/runner-ami',
      ]);
      // 自分の AMI の user data だけが、作る AMI の user data の前で、起動に要るものと root のデバイス名 (os のもの) を確かめる
      const scripts = launchTemplates(template).map((lt) => lt.Properties.LaunchTemplateData.UserData['Fn::Base64'] as string);
      const body = scripts[0].replace(/^#!\/bin\/bash\n/, '');
      for (const [script, device] of [[scripts[1], '/dev/sda1'], [scripts[2], '/dev/xvda']]) {
        expect(script.startsWith(`#!/bin/bash\nROOT_DEVICE='${device}'\n`)).toBe(true);
        expect(script.endsWith(`\n${body}`)).toBe(true);
        const check = script.indexOf('The AMI does not have what the ec2 runner needs');
        expect(check).toBeGreaterThan(0);
        expect(check).toBeLessThan(script.indexOf('get-secret-value'));
        expect(script).toContain('block-device-mapping/root');
        // runner を動かす unit の設定 (OOMPolicy は systemd 243 から) を、同じ形の systemd-run で確かめる
        const probe = script.slice(script.indexOf('systemd-run --wait'), script.indexOf("missing+=('systemd 243 or later"));
        expect(probe).toMatch(/--property=KillMode=mixed .*--property=OOMPolicy=continue --property=TasksMax=infinity/s);
        expect(probe.indexOf('systemd-run --wait')).toBeLessThan(script.indexOf('get-secret-value'));
        // 見張りは確認の前に、このライブラリの版で書き出す
        const supervise = script.indexOf("cat > /usr/local/bin/runner-supervise <<'SUPERVISE'");
        expect(supervise).toBeGreaterThan(0);
        expect(supervise).toBeLessThan(check);
        // launch template の user data の上限 (base64 にする前で 16 KB)
        expect(Buffer.byteLength(script, 'utf8')).toBeLessThan(16 * 1024);
      }
    });

    test('ami の AMI の名前が Object の prototype のキー (constructor) でも、作る AMI と並べて synth できる', () => {
      const template = synth({ ec2Images: ['ubuntu', { name: 'constructor', os: 'ubuntu', ami: 'ami-0123456789abcdef0' }] });
      expect(launchTemplates(template)).toHaveLength(2);
    });
  });
});
