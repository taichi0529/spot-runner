import { Annotations, Aws, CustomResource, Duration, RemovalPolicy, Token, Tokenization } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as imagebuilder from 'aws-cdk-lib/aws-imagebuilder';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cr from 'aws-cdk-lib/custom-resources';
import { Construct } from 'constructs';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { imageId, type Architecture, type Ec2ImageConfig, type Ec2Os } from '../config';
import { createNodeFunction } from '../lambda-function';
import { ReferenceOwnerResolver, type RunnerNetwork } from './network';
import { AWS_CLI_SHA256, AWS_CLI_VERSION, COMPOSER_SHA256, COMPOSER_VERSION, PHP_BUILDER_COMMIT, PHP_BUILDER_SHA256, RUNNER_DIR, RUNNER_TARBALL_SHA256, RUNNER_VERSION } from './runner-versions';

export interface Ec2RunnerImagesProps {
  readonly network: RunnerNetwork;
  readonly projectName: string;
  readonly architecture: Architecture;
  /** 作る AMI (config の ec2Images) */
  readonly images: readonly Ec2ImageConfig[];
  /** AMI を作る instance のタイプ (architecture に合うもの) */
  readonly instanceTypes: readonly string[];
  /** AMI を作る instance と、できた AMI に付けるタグ (コスト配分タグ) */
  readonly tags: readonly { readonly key: string; readonly value: string }[];
}

/** 元にする AWS 公式のイメージ。版は x.x.x で、作るときの最新を使う */
const PARENT_IMAGES: Record<Ec2Os, Record<Architecture, string>> = {
  ubuntu: { arm64: 'ubuntu-server-24-lts-arm64', x86_64: 'ubuntu-server-24-lts-x86' },
  al2023: { arm64: 'amazon-linux-2023-arm64', x86_64: 'amazon-linux-2023-x86' },
};

/** Image Builder の component にインラインで書ける中身 (data) の長さの上限 (CreateComponent の API リファレンス)。数え方が書かれていないので、多めになる UTF-8 のバイト数で比べる */
export const COMPONENT_DATA_MAX_LENGTH = 16000;

/** OS のセキュリティ更新を取り込むため、毎週日曜 3:00 (JST) に作り直す */
const REBUILD_SCHEDULE = 'cron(0 18 ? * sat *)';

/** AMI の ID を入れる SSM パラメータ。Image Builder の service-linked role が書けるのは /imagebuilder/ の下だけ */
export function imageParameterName(projectName: string, image: string): string {
  return `/imagebuilder/${projectName}/runner/${image}`;
}

export function imageParameterArn(projectName: string, image: string): string {
  return `arn:${Aws.PARTITION}:ssm:${Aws.REGION}:${Aws.ACCOUNT_ID}:parameter${imageParameterName(projectName, image)}`;
}

/**
 * supervise.sh を /usr/local/bin/runner-supervise に書き出す処理 (1 行ずつ)。作る AMI と、config の ami に書いた AMI の起動で使う。
 * 全文 (コメントも) を AMI の component と launch template の user data に埋め込むので、コメントだけの変更でも、
 * 次の deploy で全 AMI を作り直し、launch template の版も増える。言い回しの直しは、中身を変えるときにまとめる
 */
export function superviseInstallCommands(): string[] {
  return [
    "cat > /usr/local/bin/runner-supervise <<'SUPERVISE'",
    fs.readFileSync(path.join(RUNNER_DIR, 'supervise.sh'), 'utf8').trimEnd(),
    'SUPERVISE',
    'chmod 755 /usr/local/bin/runner-supervise',
  ];
}

/** AMI に付けるタグのキー。値は AMI の名前 (config の ec2Images)。古い AMI を消すときにこのタグで探す */
export function imageTagKey(projectName: string): string {
  return `${projectName}-RunnerImage`;
}

/**
 * ec2 の runner の AMI (config の ec2Images) を EC2 Image Builder で作る。
 * deploy のときは runner の版やインストール処理が変わったら作り直し、週 1 回は pipeline で作り直す。
 * どちらも、できた AMI の ID を SSM パラメータに書く (launch template はそれを起動時に読む)。
 * AMI ができるたびに、AMI ごとにパラメータの AMI と新しい 2 つを残して古い AMI とスナップショットを消す
 */
export class Ec2RunnerImages extends Construct {
  /** AMI ごとの、deploy のときに作る AMI。launch template はこれができてから作る (パラメータがまだ無いため) */
  readonly images: Record<string, imagebuilder.CfnImage>;
  /** AMI を作るのに失敗した、または古い AMI を消せなかった */
  readonly alarm: cloudwatch.Alarm;

  constructor(scope: Construct, id: string, props: Ec2RunnerImagesProps) {
    super(scope, id);
    const { projectName } = props;
    const tags = Object.fromEntries(props.tags.map((t) => [t.key, t.value]));

    const role = new iam.Role(this, 'BuildInstanceRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
        iam.ManagedPolicy.fromAwsManagedPolicyName('EC2InstanceProfileForImageBuilder'),
      ],
    });
    const instanceProfile = new iam.InstanceProfile(this, 'BuildInstanceProfile', { role });
    const buildSubnet = props.network.subnets[0];
    const infrastructure = new imagebuilder.CfnInfrastructureConfiguration(this, 'Infrastructure', {
      name: `${projectName}-runner`,
      instanceProfileName: instanceProfile.instanceProfileName,
      instanceTypes: [...props.instanceTypes],
      // runner と同じ subnet から出ていく (外からの通信は security group で断る)
      subnetId: buildSubnet.subnetId,
      securityGroupIds: [props.network.securityGroup.securityGroupId],
      terminateInstanceOnFailure: true,
      instanceMetadataOptions: { httpTokens: 'required' },
      resourceTags: tags,
    });
    // Image Builder の instance には public IP を付けるかを指定できず、subnet の設定 (MapPublicIpOnLaunch) に従う。
    // 既存の VPC の public subnet でその設定が off だと、AMI を作る instance が外に出られず、AMI ができずに deploy が失敗する (synth では確かめられない)。
    // 同じ app で作った subnet でも override や Aspect で後から変えられるので、設定は見ずに警告する (分かっている人は acknowledge で消す)。
    // deploy のときは AMI を作る前にカスタムリソースで設定を確かめ、off なら英語のエラーで止める (下の ImageBuildSubnetCheck)
    const subnetCheck = props.network.associatePublicIpAddress === true ? new ImageBuildSubnetCheck(this, buildSubnet.subnetId) : undefined;
    if (subnetCheck) {
      Annotations.of(this).addWarningV2(
        'spot-runner:imageBuildPublicIp',
        'The EC2 image build instance is placed in a public subnet of the given vpc and gets a public IP only if the subnet auto-assigns one ' +
          '(MapPublicIpOnLaunch). Without it, the image build cannot reach the internet, so the deployment checks the subnet and fails before building the AMI. ' +
          'Place the runners in private subnets with a NAT (vpcSubnets), or enable auto-assign public IPv4 addresses on the subnet',
      );
    }

    const settings = {
      RUNNER_VERSION,
      RUNNER_ARCH: props.architecture === 'arm64' ? 'arm64' : 'x64',
      RUNNER_SHA256: props.architecture === 'arm64' ? RUNNER_TARBALL_SHA256.arm64 : RUNNER_TARBALL_SHA256.x64,
      AWS_CLI_VERSION,
      AWS_CLI_SHA256: props.architecture === 'arm64' ? AWS_CLI_SHA256.aarch64 : AWS_CLI_SHA256.x86_64,
    };
    const install = [
      ...Object.entries(settings).map(([key, value]) => `${key}='${value}'`),
      // 見張り付きで runner を動かす (runner/supervise.sh)
      ...superviseInstallCommands(),
      fs.readFileSync(path.join(RUNNER_DIR, 'ec2', 'install.sh'), 'utf8').trimEnd(),
    ].join('\n');
    // Image Builder が AMI から起動し直した instance で確かめる
    const test = [
      'set -euo pipefail',
      `[[ "$(sudo -u runner /home/runner/bin/Runner.Listener --version)" == '${RUNNER_VERSION}' ]]`,
      `/usr/local/bin/aws --version | grep -F 'aws-cli/${AWS_CLI_VERSION} '`,
      'sudo -u runner docker info > /dev/null',
      'git --version',
      // grep -q は先に終わって ldconfig を SIGPIPE で落とし、pipefail で失敗しうるので -q を使わない
      'ldconfig -p | grep -F libatomic.so.1 > /dev/null',
      'test -x /usr/local/bin/runner-supervise',
    ].join('\n');
    const ubuntu = ubuntuCommands();

    const images: Record<string, imagebuilder.CfnImage> = {};
    for (const spec of props.images) {
      const image = spec.name;
      const name = `${projectName}-runner-${image}`;
      if (spec.parentImage !== undefined && Token.isUnresolved(spec.parentImage)) {
        // 版の計算に値が入らず、親が変わっても recipe を作り直せない
        throw new Error(`ec2Images "${image}": parentImage must be a plain string, not a token`);
      }
      // 版の計算に入れる親のイメージ。AWS 公式のイメージは名前 (ARN は token を含む)
      const parentImage = spec.parentImage ?? PARENT_IMAGES[spec.os][props.architecture];
      // apt の設定は Ubuntu の AMI に、PHP の処理は PHP を入れる AMI に、使う人の処理は書いた AMI にだけ、この順で足す
      // (ほかの AMI の component は変えず、deploy で作り直さない)。
      // Ubuntu の AMI は最後に apt のキャッシュを作る (PHP や使う人の処理が dpkg の状態を変えたあとでも、AMI のキャッシュが使えるように)
      const extras = [
        ...(spec.os === 'ubuntu' ? [ubuntu] : []),
        ...(spec.php === undefined ? [] : [phpCommands(spec.php)]),
        userScriptCommands(spec),
        ...(spec.os === 'ubuntu' ? [{ install: ['apt-cache gencaches'], test: [] }] : []),
      ];
      // YAML として読まれる (JSON は YAML でもある)
      const data = JSON.stringify({
        name,
        schemaVersion: '1.0',
        phases: [
          { name: 'build', steps: [{ name: 'InstallRunner', action: 'ExecuteBash', inputs: { commands: [[install, ...extras.flatMap((e) => e.install)].join('\n')] } }] },
          { name: 'test', steps: [{ name: 'TestRunner', action: 'ExecuteBash', inputs: { commands: [[test, ...extras.flatMap((e) => e.test)].join('\n')] } }] },
        ],
      });
      const dataLength = Buffer.byteLength(data, 'utf8');
      if (dataLength > COMPONENT_DATA_MAX_LENGTH) {
        throw new Error(
          `ec2Images "${image}": the Image Builder component is ${dataLength} bytes, over the limit of ${COMPONENT_DATA_MAX_LENGTH}. ` +
            'Make installScript / testScript shorter (e.g. download larger files from the script)',
        );
      }
      const componentProps = { name, platform: 'Linux', data, description: `ec2 runner for ${projectName} (${image})` };
      // parentImage と components は下で足す (どちらも token を含むので版の計算に入れない)
      const recipeProps = { name };
      // component と recipe は書き換えられず (タグ以外の項目を変えると置き換えになる)、同じ名前で作り直すには版を変える必要がある。
      // 版は置き換えになる項目すべてから決め、それが変わった deploy でだけ作り直す (AMI も作り直す)。recipe に項目を足すときは recipeProps に入れる
      const versionSource = JSON.stringify({ parentImage, component: componentProps, recipe: recipeProps });
      const version = `1.0.${parseInt(createHash('sha256').update(versionSource).digest('hex').slice(0, 7), 16)}`;
      const component = new imagebuilder.CfnComponent(this, `${imageId(image)}Component`, { ...componentProps, version });
      const recipe = new imagebuilder.CfnImageRecipe(this, `${imageId(image)}Recipe`, {
        ...recipeProps,
        version,
        parentImage: spec.parentImage ?? `arn:${Aws.PARTITION}:imagebuilder:${Aws.REGION}:aws:image/${parentImage}/x.x.x`,
        components: [{ componentArn: component.attrArn }],
      });
      const distribution = new imagebuilder.CfnDistributionConfiguration(this, `${imageId(image)}Distribution`, {
        name,
        distributions: [
          {
            region: Aws.REGION,
            // この項目は型が無く、CloudFormation の書き方 (PascalCase) のまま渡す
            amiDistributionConfiguration: {
              Name: `${name}-{{ imagebuilder:buildDate }}`,
              AmiTags: { ...tags, [imageTagKey(projectName)]: image },
            },
            ssmParameterConfigurations: [{ parameterName: imageParameterName(projectName, image), dataType: 'aws:ec2:image' }],
          },
        ],
      });
      const build = {
        imageRecipeArn: recipe.attrArn,
        infrastructureConfigurationArn: infrastructure.attrArn,
        distributionConfigurationArn: distribution.attrArn,
        imageTestsConfiguration: { imageTestsEnabled: true, timeoutMinutes: 60 },
        // 作った AMI に SSM Inventory の情報を付けない (付けると作るのが数分遅くなる)
        enhancedImageMetadataEnabled: false,
        tags,
      };
      // Image Builder が作るログの group を先に作り、1 か月で消す (Image Builder に作らせると無期限で、スタックを消しても残る)
      const logGroups = [`/aws/imagebuilder/${name}`, `/aws/imagebuilder/pipeline/${name.toLowerCase()}`].map(
        (logGroupName, i) =>
          new logs.LogGroup(this, `${imageId(image)}${i === 0 ? 'Build' : 'Pipeline'}Logs`, {
            logGroupName,
            retention: logs.RetentionDays.ONE_MONTH,
            removalPolicy: RemovalPolicy.DESTROY,
          }),
      );
      // recipe が変わると (中身が変わった deploy で) 作り直す。CloudFormation は AMI ができるまで待つ
      const cfnImage = new imagebuilder.CfnImage(this, `${imageId(image)}Image`, build);
      subnetCheck?.before(cfnImage, imageId(image), { version, build });
      const pipeline = new imagebuilder.CfnImagePipeline(this, `${imageId(image)}Pipeline`, {
        name,
        ...build,
        schedule: { scheduleExpression: REBUILD_SCHEDULE, pipelineExecutionStartCondition: 'EXPRESSION_MATCH_ONLY' },
        status: 'ENABLED',
      });
      for (const logGroup of logGroups) {
        cfnImage.node.addDependency(logGroup);
        pipeline.node.addDependency(logGroup);
      }
      images[image] = cfnImage;
    }
    this.images = images;
    const imageNames = props.images.map((spec) => spec.name);

    const parameterNames = Object.fromEntries(imageNames.map((image) => [image, imageParameterName(projectName, image)]));
    const cleanup = createNodeFunction(this, 'CleanupFunction', {
      entry: 'image-cleanup',
      environment: { IMAGE_TAG_KEY: imageTagKey(projectName), IMAGE_PARAMETERS: JSON.stringify(parameterNames) },
      timeout: Duration.minutes(1),
    });
    cleanup.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:GetParameter'],
        resources: imageNames.map((image) => imageParameterArn(projectName, image)),
      }),
    );
    cleanup.addToRolePolicy(new iam.PolicyStatement({ actions: ['ec2:DescribeImages'], resources: ['*'] }));
    // 消せるのはこのタグが付いた AMI とスナップショット (この construct が作ったもの) だけ。
    // スナップショットは DeregisterImage の DeleteAssociatedSnapshots で消す。Image Builder は AMI のタグをスナップショットにも付ける
    cleanup.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ec2:DeregisterImage', 'ec2:DeleteSnapshot'],
        resources: [`arn:${Aws.PARTITION}:ec2:${Aws.REGION}::image/*`, `arn:${Aws.PARTITION}:ec2:${Aws.REGION}::snapshot/*`],
        conditions: { StringEquals: { [`aws:ResourceTag/${imageTagKey(projectName)}`]: imageNames } },
      }),
    );
    // このスタックのイメージの ARN (名前が小文字になる)。同じリージョンのほかのスタックのイメージには反応しない
    const ownImages = events.Match.prefix(`arn:${Aws.PARTITION}:imagebuilder:${Aws.REGION}:${Aws.ACCOUNT_ID}:image/${projectName.toLowerCase()}-runner-`);
    // このスタックのイメージができたら片付ける (消すのはタグの付いた AMI だけ)。deploy の AMI も週 1 回の AMI も、できると AVAILABLE になる
    new events.Rule(this, 'ImageAvailable', {
      eventPattern: {
        source: ['aws.imagebuilder'],
        detailType: ['EC2 Image Builder Image State Change'],
        detail: { state: { status: ['AVAILABLE'] } },
        resources: ownImages,
      },
      targets: [new targets.LambdaFunction(cleanup)],
    });

    // このスタックの AMI を作るのに失敗したら (deploy の失敗は CloudFormation で分かるので、主に週 1 回の pipeline)、アラームを鳴らす。
    // 片付けの Lambda に送ってイベントをログに残す
    const failed = new events.Rule(this, 'ImageFailed', {
      eventPattern: {
        source: ['aws.imagebuilder'],
        detailType: ['EC2 Image Builder Image State Change'],
        detail: { state: { status: ['FAILED'] } },
        resources: ownImages,
      },
      targets: [new targets.LambdaFunction(cleanup)],
    });
    const metricOptions = { period: Duration.minutes(5), statistic: cloudwatch.Stats.SUM };
    this.alarm = new cloudwatch.Alarm(this, 'FailedAlarm', {
      alarmDescription: 'Building an AMI for the ec2 runners failed, or old AMIs could not be deleted',
      metric: new cloudwatch.MathExpression({
        // データの無い期間は足し算の結果も無くなるので 0 で埋める
        expression: 'FILL(failed, 0) + FILL(cleanup, 0)',
        usingMetrics: {
          failed: new cloudwatch.Metric({ namespace: 'AWS/Events', metricName: 'TriggeredRules', dimensionsMap: { RuleName: failed.ruleName }, ...metricOptions }),
          cleanup: cleanup.metricErrors(metricOptions),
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

/**
 * AMI を作る instance の subnet が public IP を付けるか (MapPublicIpOnLaunch) を、deploy で AMI を作る前に確かめる (lambda/subnet-check.ts)。
 * Lambda が確かめるのは Create のときだけ (Update で失敗にすると、ロールバックで前の値の Update が来たときにも失敗しうる) なので、
 * AMI ごとに、subnet と AMI の作り方 (版と CfnImage の props) から論理 ID を決め、どちらかが変わった deploy で作り直して確かめ直す。
 * AMI の作り方が変わると CfnImage が置き換わって AMI を作り直す。subnet が変わったときは deploy では AMI を作らないが、
 * 週 1 回の pipeline がその subnet で作るので、deploy のうちに確かめる。外した AMI の確認は消えるだけで、残る AMI の確認は作り直さない。
 * token は参照の形 (Ref や Fn::GetAtt に参照先のスタックを付けたもの) で比べるので、ほかのスタックの別の subnet に替えれば確かめ直す。
 * 参照の形が同じまま値だけ変わるもの (CfnParameter の値や、export の中身、construct の path を変えずに stackName だけ替えたスタックの subnet) を
 * 替えたときは、AMI を作り直す deploy まで確かめない。
 * construct の時点で解決できない token (値が決まるまで例外を投げる Lazy など) は、比べずに null として扱う
 * 古いものはその deploy の後片付けで消える (Delete では何もしない)
 */
class ImageBuildSubnetCheck extends Construct {
  private readonly serviceToken: string;

  constructor(
    scope: Construct,
    private readonly subnetId: string,
  ) {
    super(scope, 'SubnetCheck');
    const onEvent = createNodeFunction(this, 'Function', { entry: 'subnet-check', timeout: Duration.minutes(1) });
    onEvent.addToRolePolicy(new iam.PolicyStatement({ actions: ['ec2:DescribeSubnets'], resources: ['*'] }));
    const provider = new cr.Provider(this, 'Provider', {
      onEventHandler: onEvent,
      // 既定では provider の Lambda のログが無期限で残る
      logGroup: new logs.LogGroup(this, 'ProviderLogs', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY }),
    });
    this.serviceToken = provider.serviceToken;
  }

  /** image (CfnImage) を作る前に subnet を確かめる。source は AMI の作り方 (変わると CfnImage が置き換わるもの) */
  before(image: imagebuilder.CfnImage, id: string, source: unknown): void {
    const key = createHash('sha256')
      .update(JSON.stringify({ subnetId: this.referenceKey(this.subnetId), source: this.referenceKey(source) }))
      .digest('hex')
      .slice(0, 8)
      .toUpperCase();
    const check = new CustomResource(this, `${id}${key}`, {
      serviceToken: this.serviceToken,
      resourceType: 'Custom::ImageBuildSubnetCheck',
      properties: { SubnetId: this.subnetId },
    });
    image.node.addDependency(check);
  }

  /** 論理 ID のキーにする形。ほかのスタックの参照は参照先のスタックの path を付ける (同じ論理 ID の別のスタックの subnet と見分ける) */
  private referenceKey(value: unknown): unknown {
    try {
      return Tokenization.resolve(value, { scope: this, resolver: new ReferenceOwnerResolver() });
    } catch {
      return JSON.parse(JSON.stringify(value, (_key, v: unknown) => (typeof v === 'string' && Token.isUnresolved(v) ? null : v)));
    }
  }
}

/** Ubuntu の AMI の build と test に足す処理 (1 行ずつ) */
function ubuntuCommands(): { install: string[]; test: string[] } {
  return {
    install: [fs.readFileSync(path.join(RUNNER_DIR, 'ec2', 'ubuntu-apt.sh'), 'utf8').trimEnd()],
    // AMI から起動し直した instance で、cloud-init が apt の設定を変えず、最初の apt がキャッシュを作り直さず、
    // キャッシュに primary と security の一覧がそろっている (cloud-init の apt の設定を待ってから見る)
    test: [
      'cloud-init status --wait > /dev/null || true',
      'test -e /etc/cloud/cloud.cfg.d/99-runner-apt.cfg',
      "grep -qE '^URIs: http://[a-z0-9-]+\\.ec2\\.(ports|archive)\\.ubuntu\\.com/' /etc/apt/sources.list.d/ubuntu.sources",
      'before=$(stat -c %Y /var/cache/apt/pkgcache.bin)',
      'policy=$(apt-cache policy)',
      '[[ "$(stat -c %Y /var/cache/apt/pkgcache.bin)" == "$before" ]]',
      'codename=$(. /etc/os-release && echo "$VERSION_CODENAME")',
      // (bash -e は && の前のコマンドの失敗では止まらないので、1 つずつ書く)
      'grep -qF " ${codename}/main " <<< "$policy"',
      'grep -qF " ${codename}-security/main " <<< "$policy"',
    ],
  };
}

/**
 * 使う人のスクリプトを AMI の build と test に足す処理 (1 行ずつ)。書いていなければ何も足さない。
 * 中身は base64 で埋め込み、ファイルに戻して別の bash で動かす。そのまま埋め込むと、AWSTOE が {{ }} を変数として置き換え、
 * スクリプトの exit や set が後ろの処理 (apt のキャッシュ) まで効いてしまう。
 * 別の bash は親の set -e を受け継がないので、GitHub Actions の run の既定と同じく -eo pipefail で動かし、途中のコマンドの失敗で build / test を失敗させる
 */
function userScriptCommands(spec: Ec2ImageConfig): { install: string[]; test: string[] } {
  const run = (file: string | undefined) => {
    if (file === undefined) return [];
    // base64 の文字 (英数字と + / =) は ' の中でそのまま書ける
    const encoded = fs.readFileSync(path.resolve(file)).toString('base64');
    return ['runner_script=$(mktemp)', `base64 -d > "$runner_script" <<< '${encoded}'`, 'bash -eo pipefail "$runner_script"', 'rm -f "$runner_script"'];
  };
  return { install: run(spec.installScript), test: run(spec.testScript) };
}

/** PHP を入れる AMI の build と test に足す処理 (1 行ずつ) */
function phpCommands(version: string): { install: string[]; test: string[] } {
  const settings = { PHP_VERSION: version, PHP_BUILDER_COMMIT, PHP_BUILDER_SHA256, COMPOSER_VERSION, COMPOSER_SHA256 };
  return {
    install: [
      ...Object.entries(settings).map(([key, value]) => `${key}='${value}'`),
      fs.readFileSync(path.join(RUNNER_DIR, 'ec2', 'php.sh'), 'utf8').trimEnd(),
    ],
    // setup-php は php-config があり版が合えば PHP を入れ直さない
    test: [
      `php -r 'exit(PHP_MAJOR_VERSION . "." . PHP_MINOR_VERSION === "${version}" ? 0 : 1);'`,
      `test -x /usr/bin/php${version} && test -x /usr/bin/php-config${version}`,
      `[[ "$(php-config --version)" == ${version}.* ]]`,
      // php-builder は拡張を入れるが、すべては有効にしない (setup-php の extensions: が有効にする)
      `test -e "$(php-config --extension-dir)/opentelemetry.so"`,
      // php-fpm のサービスは動かさない (bash -e は ! を付けたコマンドの失敗では止まらないので if で失敗させる)
      `if systemctl is-enabled --quiet php${version}-fpm; then exit 1; fi`,
      `sudo -u runner composer --version | grep -F 'Composer version ${COMPOSER_VERSION} '`,
    ],
  };
}
