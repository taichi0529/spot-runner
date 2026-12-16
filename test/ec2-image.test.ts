import { App } from 'aws-cdk-lib';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Match, Template } from 'aws-cdk-lib/assertions';
import type { RunnerConfig } from '../lib/config';
import { RunnerStack } from '../lib';
import { COMPONENT_DATA_MAX_LENGTH } from '../lib/providers/ec2-image';
import { COMPOSER_SHA256, COMPOSER_VERSION, PHP_BUILDER_COMMIT, PHP_BUILDER_SHA256, RUNNER_TARBALL_SHA256, RUNNER_VERSION } from '../lib/providers/runner-versions';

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

interface ComponentDocument {
  phases: { name: string; steps: { action: string; inputs: { commands: string[] } }[] }[];
}

function components(template: Template): Record<string, { name: string; version: string; document: ComponentDocument }> {
  return Object.fromEntries(
    Object.values(template.findResources('AWS::ImageBuilder::Component')).map((c) => [
      c.Properties.Name.replace('TestRunner-runner-', ''),
      { name: c.Properties.Name, version: c.Properties.Version, document: JSON.parse(c.Properties.Data) },
    ]),
  );
}

function command(document: ComponentDocument, phase: string): string {
  return document.phases.find((p) => p.name === phase)!.steps[0].inputs.commands[0];
}

describe('Ec2RunnerImages', () => {
  test('config に並べた AMI (Ubuntu・Amazon Linux 2023・PHP を入れた Ubuntu) を作り、deploy でも週 1 回の pipeline でも作り直す', () => {
    const template = synth();
    expect(Object.keys(components(template))).toEqual(['ubuntu', 'al2023', 'ubuntu-php85']);
    template.resourceCountIs('AWS::ImageBuilder::ImageRecipe', 3);
    template.resourceCountIs('AWS::ImageBuilder::Image', 3);
    template.resourceCountIs('AWS::ImageBuilder::ImagePipeline', 3);
    template.allResourcesProperties('AWS::ImageBuilder::ImagePipeline', {
      Schedule: { ScheduleExpression: 'cron(0 18 ? * sat *)', PipelineExecutionStartCondition: 'EXPRESSION_MATCH_ONLY' },
      Status: 'ENABLED',
      ImageTestsConfiguration: { ImageTestsEnabled: true, TimeoutMinutes: 60 },
      EnhancedImageMetadataEnabled: false,
    });
    template.allResourcesProperties('AWS::ImageBuilder::Image', {
      ImageTestsConfiguration: { ImageTestsEnabled: true, TimeoutMinutes: 60 },
      EnhancedImageMetadataEnabled: false,
    });
  });

  test.each([
    ['arm64', 'ubuntu-server-24-lts-arm64', 'amazon-linux-2023-arm64', "RUNNER_ARCH='arm64'"],
    ['x86_64', 'ubuntu-server-24-lts-x86', 'amazon-linux-2023-x86', "RUNNER_ARCH='x64'"],
  ] as const)('architecture が %s なら、その AWS 公式イメージの最新版から作る', (architecture, ubuntu, al2023, runnerArch) => {
    const template = synth({ architecture });
    for (const parent of [ubuntu, al2023]) {
      template.hasResourceProperties('AWS::ImageBuilder::ImageRecipe', {
        ParentImage: { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':imagebuilder:', { Ref: 'AWS::Region' }, `:aws:image/${parent}/x.x.x`]] },
      });
    }
    expect(command(components(template).al2023.document, 'build')).toContain(runnerArch);
  });

  test('component は版とハッシュを固定して runner・Docker・AWS CLI を入れ、AMI から起動し直して確かめる', () => {
    const { document } = components(synth()).ubuntu;
    const build = command(document, 'build');
    expect(build.startsWith(`RUNNER_VERSION='${RUNNER_VERSION}'\n`)).toBe(true);
    expect(build).toContain(`RUNNER_SHA256='${RUNNER_TARBALL_SHA256.arm64}'`);
    expect(build).toContain("cat > /usr/local/bin/runner-supervise <<'SUPERVISE'");
    expect(build).toContain('apt-get -q install -y docker.io git unzip libatomic1');
    expect(build).toContain('dnf install -y -q --releasever=latest docker git unzip libatomic ');
    // AWSTOE の変数 ({{ }}) と取り違えない
    expect(build).not.toContain('{{');
    const test = command(document, 'test');
    expect(test).toContain(`Runner.Listener --version)" == '${RUNNER_VERSION}' ]]`);
    expect(test).toContain('sudo -u runner docker info');
    expect(test).toContain('ldconfig -p | grep -F libatomic.so.1 > /dev/null');
  });

  test('component と recipe の版は中身から決め、中身が同じなら変わらない (変わった deploy でだけ AMI を作り直す)', () => {
    const arm = components(synth());
    expect(components(synth())).toEqual(arm);
    expect(arm.ubuntu.version).toMatch(/^1\.0\.\d+$/);
    expect(arm.ubuntu.version).not.toBe(arm.al2023.version);
    expect(components(synth({ architecture: 'x86_64' })).ubuntu.version).not.toBe(arm.ubuntu.version);
    const template = synth();
    for (const recipe of Object.values(template.findResources('AWS::ImageBuilder::ImageRecipe'))) {
      expect(recipe.Properties.Version).toBe(arm[recipe.Properties.Name.replace('TestRunner-runner-', '')].version);
    }
  });

  test.each(['ubuntu', 'al2023', 'ubuntu-php85'])('%s の AMI の ID を SSM パラメータに書き、コスト配分タグと AMI のタグを付ける', (os) => {
    synth().hasResourceProperties('AWS::ImageBuilder::DistributionConfiguration', {
      Name: `TestRunner-runner-${os}`,
      Distributions: [
        {
          Region: { Ref: 'AWS::Region' },
          AmiDistributionConfiguration: {
            Name: `TestRunner-runner-${os}-{{ imagebuilder:buildDate }}`,
            AmiTags: { Project: 'TestRunner', 'TestRunner-RunnerProvider': 'ec2', 'TestRunner-RunnerImage': os },
          },
          SsmParameterConfigurations: [{ ParameterName: `/imagebuilder/TestRunner/runner/${os}`, DataType: 'aws:ec2:image' }],
        },
      ],
    });
  });

  test('AMI を作る instance は runner と同じ public subnet と security group に置き、コスト配分タグを付ける', () => {
    synth().hasResourceProperties('AWS::ImageBuilder::InfrastructureConfiguration', {
      SubnetId: { Ref: Match.stringLikeRegexp('NetworkVpcPublicSubnet1') },
      SecurityGroupIds: [{ 'Fn::GetAtt': [Match.stringLikeRegexp('NetworkRunnerSecurityGroup'), 'GroupId'] }],
      TerminateInstanceOnFailure: true,
      InstanceMetadataOptions: { HttpTokens: 'required' },
      ResourceTags: { Project: 'TestRunner', 'TestRunner-RunnerProvider': 'ec2' },
    });
  });

  test.each([
    ['arm64', ['m7g.large', 'm6g.large', 'c7g.large', 'c6g.large', 'r7g.large']],
    ['x86_64', ['m7i.large', 'm6i.large', 'c7i.large', 'c6i.large', 'm5.large']],
  ] as const)('architecture が %s なら、AMI は前から使っている 7 世代以前の instance で作る', (architecture, types) => {
    synth({ architecture }).hasResourceProperties('AWS::ImageBuilder::InfrastructureConfiguration', { InstanceTypes: types });
  });

  test('このスタックの AMI ができるたびに古い AMI を消す Lambda を呼ぶ。消せるのは AMI のタグが付いた AMI だけ', () => {
    const template = synth();
    template.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: {
        source: ['aws.imagebuilder'],
        'detail-type': ['EC2 Image Builder Image State Change'],
        detail: { state: { status: ['AVAILABLE'] } },
        // 同じリージョンのほかのスタックのイメージでは呼ばない
        resources: [
          {
            prefix: {
              'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':imagebuilder:', { Ref: 'AWS::Region' }, ':', { Ref: 'AWS::AccountId' }, ':image/testrunner-runner-']],
            },
          },
        ],
      },
    });
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: {
          IMAGE_TAG_KEY: 'TestRunner-RunnerImage',
          IMAGE_PARAMETERS: JSON.stringify({
            ubuntu: '/imagebuilder/TestRunner/runner/ubuntu',
            al2023: '/imagebuilder/TestRunner/runner/al2023',
            'ubuntu-php85': '/imagebuilder/TestRunner/runner/ubuntu-php85',
          }),
        },
      },
    });
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: ['ec2:DeregisterImage', 'ec2:DeleteSnapshot'],
            Condition: { StringEquals: { 'aws:ResourceTag/TestRunner-RunnerImage': ['ubuntu', 'al2023', 'ubuntu-php85'] } },
          }),
        ]),
      },
    });
  });

  test('Image Builder のログは 1 か月で消し、ログの group を AMI より先に作る', () => {
    const template = synth();
    for (const name of [
      '/aws/imagebuilder/TestRunner-runner-ubuntu',
      '/aws/imagebuilder/pipeline/testrunner-runner-ubuntu',
      '/aws/imagebuilder/TestRunner-runner-al2023',
      '/aws/imagebuilder/pipeline/testrunner-runner-al2023',
    ]) {
      template.hasResource('AWS::Logs::LogGroup', { Properties: { LogGroupName: name, RetentionInDays: 30 }, DeletionPolicy: 'Delete' });
    }
    const resources = template.toJSON().Resources as Record<string, { Type: string; DependsOn?: string[] }>;
    for (const [id, resource] of Object.entries(resources)) {
      if (resource.Type === 'AWS::ImageBuilder::Image' || resource.Type === 'AWS::ImageBuilder::ImagePipeline') {
        expect(resource.DependsOn?.filter((d) => d.includes('Logs'))).toHaveLength(2);
        expect(id).toMatch(/Ubuntu|Al2023/);
      }
    }
  });

  test('このスタックの AMI を作るのに失敗したか、古い AMI を消せなければアラームを鳴らす', () => {
    const template = synth();
    template.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: {
        source: ['aws.imagebuilder'],
        detail: { state: { status: ['FAILED'] } },
        resources: [
          {
            prefix: {
              'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':imagebuilder:', { Ref: 'AWS::Region' }, ':', { Ref: 'AWS::AccountId' }, ':image/testrunner-runner-']],
            },
          },
        ],
      },
    });
    // 失敗のイベントは片付けの Lambda に送ってログに残す (CloudWatch Logs に送る target は custom resource を足すので使わない)
    template.resourceCountIs('Custom::CloudwatchLogResourcePolicy', 0);
    const [failedRule] = Object.values(template.findResources('AWS::Events::Rule', { Properties: { EventPattern: { detail: { state: { status: ['FAILED'] } } } } }));
    expect(failedRule.Properties.Targets).toEqual([
      expect.objectContaining({ Arn: { 'Fn::GetAtt': [expect.stringMatching(/^Ec2RunnerImagesCleanupFunction/), 'Arn'] } }),
    ]);
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmDescription: Match.stringLikeRegexp('Building an AMI for the ec2 runners failed'),
      Metrics: Match.arrayWith([Match.objectLike({ Expression: 'FILL(failed, 0) + FILL(cleanup, 0)' })]),
      EvaluationPeriods: 6,
      DatapointsToAlarm: 1,
      TreatMissingData: 'notBreaching',
    });
  });

  test('PHP の AMI は Ubuntu から作り、setup-php と同じ php-builder で PHP を入れ、opentelemetry 拡張と composer があることを確かめる。ほかの AMI には PHP の処理を入れない', () => {
    const template = synth();
    template.hasResourceProperties('AWS::ImageBuilder::ImageRecipe', {
      Name: 'TestRunner-runner-ubuntu-php85',
      ParentImage: { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':imagebuilder:', { Ref: 'AWS::Region' }, ':aws:image/ubuntu-server-24-lts-arm64/x.x.x']] },
    });
    const all = components(template);
    const { document } = all['ubuntu-php85'];
    const build = command(document, 'build');
    // runner の処理のあとに PHP の処理を足す
    // (Ubuntu の AMI の最後の apt のキャッシュを作る行は、PHP の処理のあとに来る)
    expect(build.startsWith(command(all.ubuntu.document, 'build').replace(/\napt-cache gencaches$/, ''))).toBe(true);
    expect(build).toContain("PHP_VERSION='8.5'");
    expect(build).toContain(`PHP_BUILDER_COMMIT='${PHP_BUILDER_COMMIT}'`);
    expect(build).toContain(`PHP_BUILDER_SHA256='${PHP_BUILDER_SHA256}'`);
    expect(build).toContain('bash /tmp/php-builder.sh self-hosted "$PHP_VERSION" release nts');
    expect(build).toContain(`COMPOSER_VERSION='${COMPOSER_VERSION}'`);
    expect(build).toContain(`COMPOSER_SHA256='${COMPOSER_SHA256}'`);
    expect(build).not.toContain('{{');
    const test = command(document, 'test');
    expect(test.startsWith(command(all.ubuntu.document, 'test'))).toBe(true);
    expect(test).toContain('test -x /usr/bin/php8.5 && test -x /usr/bin/php-config8.5');
    expect(test).toContain('test -e "$(php-config --extension-dir)/opentelemetry.so"');
    expect(test).toContain('if systemctl is-enabled --quiet php8.5-fpm; then exit 1; fi');
    expect(test).toContain(`grep -F 'Composer version ${COMPOSER_VERSION} '`);
    for (const os of ['ubuntu', 'al2023']) {
      expect(command(all[os].document, 'build')).not.toContain('php');
      expect(command(all[os].document, 'test')).not.toContain('php');
    }
  });

  test('Ubuntu の AMI は、cloud-init が起動のたびに apt の一覧を変えないようにし、最初の apt がキャッシュを作り直さないことを確かめる。al2023 には入れない', () => {
    const all = components(synth());
    for (const image of ['ubuntu', 'ubuntu-php85']) {
      const build = command(all[image].document, 'build');
      expect(build).toContain('cloud-init single --name apt_configure --frequency always');
      expect(build).toContain("echo 'apt: {preserve_sources_list: true}' > /etc/cloud/cloud.cfg.d/99-runner-apt.cfg");
      expect(build).toContain('apt-cache gencaches');
      const test = command(all[image].document, 'test');
      expect(test).toContain('[[ "$(stat -c %Y /var/cache/apt/pkgcache.bin)" == "$before" ]]');
      expect(test).toContain('cloud-init status --wait > /dev/null || true');
      // set -e で止まるよう、&& でつながず 1 行ずつ確かめる
      expect(test).toContain('\ngrep -qF " ${codename}/main " <<< "$policy"\n');
      expect(test).toContain('\ngrep -qF " ${codename}-security/main " <<< "$policy"');
      expect(test).not.toMatch(/main " <<< "\$policy" &&/);
      expect(build).toContain('apt-get -q update && break');
    }
    // PHP は apt の設定を固めたあとに入れ、apt のキャッシュはすべての処理のあとに作る
    const php = command(all['ubuntu-php85'].document, 'build');
    expect(php.indexOf('99-runner-apt.cfg')).toBeLessThan(php.indexOf('php-builder'));
    expect(php.trimEnd().endsWith('apt-cache gencaches')).toBe(true);
    expect(command(all.ubuntu.document, 'build').trimEnd().endsWith('apt-cache gencaches')).toBe(true);
    expect(command(all.al2023.document, 'build')).not.toContain('cloud-init single');
    expect(command(all.al2023.document, 'test')).not.toContain('pkgcache');
  });

  test('ec2Images を省略すると Ubuntu の AMI だけを作る', () => {
    const template = synth({ ec2Images: undefined });
    expect(Object.keys(components(template))).toEqual(['ubuntu']);
    template.resourceCountIs('AWS::ImageBuilder::ImagePipeline', 1);
    template.resourceCountIs('AWS::EC2::LaunchTemplate', 1);
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: { Variables: { IMAGE_TAG_KEY: 'TestRunner-RunnerImage', IMAGE_PARAMETERS: JSON.stringify({ ubuntu: '/imagebuilder/TestRunner/runner/ubuntu' }) } },
    });
  });

  describe('使う人のスクリプトと親のイメージ', () => {
    let dir: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec2-image-'));
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    function writeScript(name: string, content: string): string {
      const file = path.join(dir, name);
      fs.writeFileSync(file, content);
      return file;
    }

    /** component に埋め込んだスクリプト (base64) を元に戻す */
    function embeddedScripts(command: string): string[] {
      return [...command.matchAll(/^base64 -d > "\$runner_script" <<< '([A-Za-z0-9+/=]*)'$/gm)].map((m) => Buffer.from(m[1], 'base64').toString('utf8'));
    }

    test('installScript は runner のインストール (と PHP) の後、apt のキャッシュを作る前に、別の bash で動かす。testScript は確認に足す', () => {
      // AWSTOE の変数 ({{ }}) や ' を含んでも、そのまま動く
      const install = "#!/bin/bash\necho '{{ not a variable }}'\nexit 0\n";
      const check = 'test -x /usr/local/bin/my-tool\n';
      const all = components(
        synth({
          ec2Images: [
            'ubuntu',
            { name: 'tools', os: 'ubuntu', php: '8.5', installScript: writeScript('install.sh', install), testScript: writeScript('test.sh', check) },
          ],
        }),
      );
      const build = command(all.tools.document, 'build');
      expect(embeddedScripts(build)).toEqual([install]);
      expect(build).not.toContain('{{');
      // ubuntu の AMI の build に PHP とスクリプトを足し、最後に apt のキャッシュを作る
      const ubuntuBuild = command(all.ubuntu.document, 'build').replace(/\napt-cache gencaches$/, '');
      expect(build.startsWith(ubuntuBuild)).toBe(true);
      expect(build.indexOf('php-builder')).toBeLessThan(build.indexOf('bash -eo pipefail "$runner_script"'));
      // 別の bash は親の set -e を受け継がないので、途中のコマンドの失敗で止まるよう -eo pipefail で動かす
      expect(build.endsWith('bash -eo pipefail "$runner_script"\nrm -f "$runner_script"\napt-cache gencaches')).toBe(true);
      const test = command(all.tools.document, 'test');
      expect(test.startsWith(command(all.ubuntu.document, 'test'))).toBe(true);
      expect(embeddedScripts(test)).toEqual([check]);
      // スクリプトを書いていない AMI には足さない
      expect(command(all.ubuntu.document, 'build')).not.toContain('runner_script');
    });

    test('al2023 でも installScript を runner のインストールの後に足す (apt のキャッシュは作らない)', () => {
      const all = components(synth({ ec2Images: [{ name: 'tools', os: 'al2023', installScript: writeScript('install.sh', 'dnf install -y jq\n') }] }));
      const build = command(all.tools.document, 'build');
      expect(embeddedScripts(build)).toEqual(['dnf install -y jq\n']);
      expect(build.endsWith('rm -f "$runner_script"')).toBe(true);
    });

    test('スクリプトの中身を変えると component と recipe の版が変わる', () => {
      const file = writeScript('install.sh', 'echo 1\n');
      const images = [{ name: 'tools', os: 'ubuntu' as const, installScript: file }];
      const before = components(synth({ ec2Images: images })).tools.version;
      expect(components(synth({ ec2Images: images })).tools.version).toBe(before);
      fs.writeFileSync(file, 'echo 2\n');
      expect(components(synth({ ec2Images: images })).tools.version).not.toBe(before);
    });

    test('parentImage を書くと recipe の親をそのイメージにし、変えると版が変わる', () => {
      const versionOf = (parentImage: string) => {
        const template = synth({ ec2Images: [{ name: 'custom', os: 'ubuntu', parentImage }] });
        template.hasResourceProperties('AWS::ImageBuilder::ImageRecipe', { Name: 'TestRunner-runner-custom', ParentImage: parentImage });
        return components(template).custom.version;
      };
      expect(versionOf('ami-0123456789abcdef0')).not.toBe(versionOf('ssm:/imagebuilder/my/base-image'));
    });

    test('component の中身が Image Builder の上限を超えるとエラー', () => {
      const big = writeScript('big.sh', `# ${'x'.repeat(COMPONENT_DATA_MAX_LENGTH)}\n`);
      expect(() => synth({ ec2Images: [{ name: 'big', os: 'al2023', installScript: big }] })).toThrow(
        /ec2Images "big": the Image Builder component is \d+ bytes, over the limit of 16000/,
      );
    });

    test('construct を作る途中のエラーでも、App ツリーにスタックを残さない (直して同じ名前で作り直せる)', () => {
      const app = new App();
      const big = writeScript('big.sh', `# ${'x'.repeat(COMPONENT_DATA_MAX_LENGTH)}\n`);
      expect(() => new RunnerStack(app, 'Test', { config: { ...config, ec2Images: [{ name: 'big', os: 'al2023', installScript: big }] } })).toThrow(/over the limit/);
      expect(() => new RunnerStack(app, 'Test', { config })).not.toThrow();
    });

    test('スクリプトのファイルが無ければ synth で英語のエラー', () => {
      expect(() => synth({ ec2Images: [{ name: 'tools', os: 'ubuntu', installScript: path.join(dir, 'missing.sh') }] })).toThrow(
        /Invalid config:[\s\S]*ec2Images\[0\]\.installScript is not a file/,
      );
    });
  });
});
