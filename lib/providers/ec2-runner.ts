import { Aws, Duration } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import { Construct } from 'constructs';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { amiParameterName, imageId, type Architecture, type Ec2ImageConfig, type Ec2Os, type RunnerSize } from '../config';
import { REPOSITORY_TAG } from '../../lambda/types';
import { grantJitConfigRead, launchClientToken } from '../orchestrator';
import { tagRunnerProvider, type RunnerProviderTag } from '../tags';
import { Ec2RunnerImages, imageParameterName, superviseInstallCommands } from './ec2-image';
import type { RunnerNetwork } from './network';
import { onDemandLaunches } from './on-demand-launches';
import { RUNNER_DIR, RUNNER_IDLE_TIMEOUT_SECONDS } from './runner-versions';
import { sizeChoice } from './size-choice';

export interface Ec2RunnerProps {
  readonly network: RunnerNetwork;
  readonly projectName: string;
  readonly architecture: Architecture;
  /** config の ec2Images (ami を書いたものは作らずにそのまま使う)。ジョブの AMI ($.os) で launch template を選ぶ */
  readonly images: readonly Ec2ImageConfig[];
  /** runs-on のラベルで選べるサイズ。インスタンスタイプのサイズ (`<ファミリー>.<サイズ>`) になる */
  readonly sizes: readonly RunnerSize[];
  /** インスタンスタイプのファミリーを優先する順に並べたもの (config の ec2InstanceFamilies)。サイズを付けて候補にする */
  readonly instanceFamilies: readonly string[];
  /** 先に Spot で起動するか (config の spot)。false ならはじめからオンデマンドで起動する */
  readonly spot: boolean;
  readonly runnerProviderTag: RunnerProviderTag;
  /** 起動した instance に付けるタグ (コスト配分タグ) */
  readonly instanceTags: readonly { readonly key: string; readonly value: string }[];
  /** 登録先の repository の owner。instance にジョブの repository のタグ (`<owner>/<repo>`) を付ける */
  readonly githubOwner: string;
}

/** instance がタグから JIT config の secret の ID を読む (IMDS のタグのキーには / を使えない) */
const JIT_SECRET_TAG = 'RunnerJitSecretId';

/** AMI の root volume のデバイス名 */
const ROOT_DEVICES: Record<Ec2Os, string> = { ubuntu: '/dev/sda1', al2023: '/dev/xvda' };

/**
 * AMI を作る instance のタイプ。前から使っている 7 世代以前に絞り、新しい世代が無いリージョンでも AMI を作れるようにする。
 * Image Builder は書いたタイプから使えるものを選ぶので、config で上書きできるようにはしない (6 世代と m5 まで入れてある)
 */
const IMAGE_BUILD_INSTANCE_TYPES: Record<Architecture, readonly string[]> = {
  arm64: ['m7g.large', 'm6g.large', 'c7g.large', 'c6g.large', 'r7g.large'],
  x86_64: ['m7i.large', 'm6i.large', 'c7i.large', 'c6i.large', 'm5.large'],
};

/**
 * EC2 の使い捨て runner (既定は Spot を先に試す)。Step Functions の launcher として、ジョブの AMI ($.os) の instance を 1 台起動する。
 * runner は AMI に入れてあり (Ec2RunnerImages。config の ami に書いた AMI は使う人が入れる)、instance は 1 ジョブ終えると自分で止まって terminate される
 */
export class Ec2Runner extends Construct {
  /** Orchestrator に渡す起動処理。Spot で起動できなければオンデマンドで起動し直す (spot が false ならオンデマンドだけ) */
  readonly launcher: sfn.IChainable;

  constructor(scope: Construct, id: string, props: Ec2RunnerProps) {
    super(scope, id);
    tagRunnerProvider(this, props.runnerProviderTag);

    const role = new iam.Role(this, 'InstanceRole', { assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com') });
    grantJitConfigRead(role, props.projectName);
    // JIT config を読んだら、ジョブのステップから instance role を使えないよう自分の IMDS を止める。
    // 止める方向にだけ使え、対象は ec2 の runner の instance だけ (ほかの runner の IMDS を止めても、その runner が起動に失敗するだけ)
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['ec2:ModifyInstanceMetadataOptions'],
        resources: [`arn:${Aws.PARTITION}:ec2:${Aws.REGION}:${Aws.ACCOUNT_ID}:instance/*`],
        conditions: {
          StringEquals: {
            [`aws:ResourceTag/${props.runnerProviderTag.key}`]: props.runnerProviderTag.value,
            // 頼んだ値は ec2:Attribute/* で見る (ec2:Metadata* は instance の今の値)
            'ec2:Attribute/HttpEndpoint': 'disabled',
          },
          // AMI を作る Image Builder の instance (provider のタグは付くが RunnerName は付かない) には使えない
          Null: { 'ec2:Attribute/HttpEndpoint': 'false', 'aws:ResourceTag/RunnerName': 'false' },
        },
      }),
    );

    // ami を書いた AMI は作らない。作る AMI が無ければ Image Builder のリソース (と片付けの Lambda・アラーム) も作らない
    const built = props.images.filter((image) => image.ami === undefined);
    const images =
      built.length > 0
        ? new Ec2RunnerImages(this, 'Images', {
            network: props.network,
            projectName: props.projectName,
            architecture: props.architecture,
            images: built,
            instanceTypes: IMAGE_BUILD_INSTANCE_TYPES[props.architecture],
            tags: props.instanceTags,
          })
        : undefined;

    const settings = { JIT_SECRET_TAG, RUNNER_IDLE_TIMEOUT_SECONDS: String(RUNNER_IDLE_TIMEOUT_SECONDS) };
    const script = fs.readFileSync(path.join(RUNNER_DIR, 'ec2', 'user-data.sh'), 'utf8').trimEnd();
    const userData = ec2.UserData.forLinux();
    userData.addCommands(...Object.entries(settings).map(([key, value]) => `${key}='${value}'`), script);
    // ami に書いた AMI は、起動に要るものを持っているかを user-data.sh の前で確かめる (ami-check.sh)。
    // 作る AMI は AMI を作るときの test で確かめてあるので、user data は今までと同じにする
    // 見張り (runner-supervise) は AMI のものに頼らず、起動のたびにこのライブラリの版で書き出す (user-data.sh の呼び方と食い違わないように)
    // (書き出せたかは ami-check.sh が確かめる)
    const amiPrelude = [
      'mkdir -p /usr/local/bin',
      ...superviseInstallCommands(),
      fs.readFileSync(path.join(RUNNER_DIR, 'ec2', 'ami-check.sh'), 'utf8').trimEnd(),
    ];
    const checkedUserData = (rootDevice: string) => {
      const checked = ec2.UserData.forLinux();
      checked.addCommands(`ROOT_DEVICE='${rootDevice}'`, ...amiPrelude, ...Object.entries(settings).map(([key, value]) => `${key}='${value}'`), script);
      return checked;
    };

    const started = new sfn.Succeed(this, 'Ec2Started');
    // CreateFleet (instant) は起動できなかった分を例外ではなく Errors で返す
    const notStarted = (resultPath: string) => sfn.Condition.isNotPresent(`${resultPath}.Instances[0].InstanceIds[0]`);
    // オンデマンドだけで起動する設定では、オンデマンドで起動するのが普通なので数えない
    const onDemandStarted = props.spot ? onDemandLaunches(this, { name: 'Ec2', projectName: props.projectName, provider: 'ec2', next: started }) : started;
    const onDemand = this.createFleet('RunEc2OnDemand', 'on-demand', '$.onDemand', props, role).next(
      new sfn.Choice(this, 'Ec2OnDemandStarted')
        .when(
          notStarted('$.onDemand'),
          new sfn.Fail(this, 'Ec2CreateFleetFailed', {
            error: 'CreateFleetFailed',
            cause: props.spot ? 'Could not launch the instance as either Spot or On-Demand' : 'Could not launch the instance as On-Demand',
          }),
        )
        .otherwise(onDemandStarted),
    );
    const launch = props.spot
      ? this.createFleet('RunEc2Spot', 'spot', '$.spot', props, role)
          // タイムアウト (States.Timeout) では instance が起動済みかもしれないので重ねて起動しない
          .addCatch(onDemand, { errors: [sfn.Errors.TASKS_FAILED], resultPath: '$.spotError' })
          .next(new sfn.Choice(this, 'Ec2SpotStarted').when(notStarted('$.spot'), onDemand).otherwise(started))
      : onDemand;

    // ジョブのサイズのインスタンスタイプを候補にする
    const chooseSize = sizeChoice(this, {
      name: 'Ec2',
      sizes: props.sizes,
      result: (size) =>
        sfn.Result.fromArray(
          props.instanceFamilies.flatMap((family, priority) =>
            // Priority は小さいほど優先する
            props.network.subnets.map((subnet) => ({ InstanceType: `${family}.${size}`, SubnetId: subnet.subnetId, Priority: priority })),
          ),
        ),
      resultPath: '$.fleetOverrides',
      next: launch,
    });

    // ジョブの AMI の launch template で起動する (state の名前は AMI が OS ごとだったころの ChooseEc2Os のまま。互換のためではない)
    const chooseOs = new sfn.Choice(this, 'ChooseEc2Os');
    for (const imageConfig of props.images) {
      const { name: image, os, ami } = imageConfig;
      const launchTemplate = new ec2.LaunchTemplate(this, `${imageId(image)}LaunchTemplate`, {
        machineImage: machineImageOf(props.projectName, imageConfig),
        userData: ami === undefined ? userData : checkedUserData(ROOT_DEVICES[os]),
        role,
        securityGroup: props.network.securityGroup,
        // 既存の VPC の subnet では、subnet の設定に任せず public IP を付けるかを書く (作った VPC では書かない)
        associatePublicIpAddress: props.network.associatePublicIpAddress,
        requireImdsv2: true,
        // ジョブの docker コンテナからは IMDS に届かないようにする
        httpPutResponseHopLimit: 1,
        instanceMetadataTags: true,
        // ジョブを終えた runner の shutdown で instance を消す
        instanceInitiatedShutdownBehavior: ec2.InstanceInitiatedShutdownBehavior.TERMINATE,
        blockDevices: [
          {
            deviceName: ROOT_DEVICES[os],
            volume: ec2.BlockDeviceVolume.ebs(30, { volumeType: ec2.EbsDeviceVolumeType.GP3, encrypted: true, deleteOnTermination: true }),
          },
        ],
      });
      // パラメータは AMI ができたときに Image Builder が作る (ami を書いた AMI は作らないので待たない)
      // (images.images は素のオブジェクトなので、ami の AMI の名前で引くと constructor などの prototype の値を拾う。引く前に分ける)
      if (ami === undefined && images !== undefined) launchTemplate.node.addDependency(images.images[image]);
      chooseOs.when(
        sfn.Condition.and(sfn.Condition.isPresent('$.os'), sfn.Condition.stringEquals('$.os', image)),
        new sfn.Pass(this, `UseEc2${imageId(image)}`, {
          result: sfn.Result.fromObject({ id: launchTemplate.launchTemplateId, version: launchTemplate.latestVersionNumber }),
          resultPath: '$.launchTemplate',
        }).next(chooseSize),
      );
    }
    this.launcher = chooseOs.otherwise(new sfn.Fail(this, 'UnknownEc2Os', { error: 'UnknownProvider', cause: 'Unknown AMI' }));
  }

  private createFleet(
    id: string,
    capacityType: 'spot' | 'on-demand',
    resultPath: string,
    props: Ec2RunnerProps,
    role: iam.IRole,
  ): tasks.CallAwsService {
    const parameterArns = props.images.flatMap((image) => {
      const parameter = launchParameterOf(props.projectName, image);
      return parameter === undefined ? [] : [parameterArn(parameter)];
    });
    const repositoryTag = { Key: REPOSITORY_TAG, Value: sfn.JsonPath.format(`${props.githubOwner}/{}`, sfn.JsonPath.stringAt('$.repo')) };
    return new tasks.CallAwsService(this, id, {
      service: 'ec2',
      action: 'createFleet',
      parameters: {
        Type: 'instant',
        LaunchTemplateConfigs: [
          {
            LaunchTemplateSpecification: {
              LaunchTemplateId: sfn.JsonPath.stringAt('$.launchTemplate.id'),
              Version: sfn.JsonPath.stringAt('$.launchTemplate.version'),
            },
            // インスタンスタイプ × サブネット。ChooseEc2Size がジョブのサイズのものを入れる
            Overrides: sfn.JsonPath.listAt('$.fleetOverrides'),
          },
        ],
        TargetCapacitySpecification: { TotalTargetCapacity: 1, DefaultTargetCapacityType: capacityType },
        // Spot は空き容量の多いものに絞ってから、オンデマンドはそのまま、Overrides の Priority の順に選ぶ (Spot の順番は努力目標)
        ...(capacityType === 'spot'
          ? { SpotOptions: { AllocationStrategy: 'capacity-optimized-prioritized' } }
          : { OnDemandOptions: { AllocationStrategy: 'prioritized' } }),
        TagSpecifications: [
          {
            ResourceType: 'instance',
            Tags: [
              ...props.instanceTags.map((t) => ({ Key: t.key, Value: t.value })),
              { Key: JIT_SECRET_TAG, Value: sfn.JsonPath.stringAt('$.jit.secretId') },
              // 取り残された instance を runner 名で探せるようにする
              { Key: 'RunnerName', Value: sfn.JsonPath.stringAt('$.runnerName') },
              // $.repo はオーケストレーターが必ず入れる (repository を運ぶ前の webhook の実行には 1 つ目を入れる)
              repositoryTag,
            ],
          },
          // root volume にもジョブの repository のタグを付ける (launch template の volume のタグとは合わさる)
          { ResourceType: 'volume', Tags: [repositoryTag] },
        ],
        ClientToken: launchClientToken(capacityType),
      },
      iamAction: 'ec2:CreateFleet',
      iamResources: ['*'],
      additionalIamStatements: [
        // CreateFleet は呼び出し元の権限で instance を起動し、タグを付ける
        new iam.PolicyStatement({ actions: ['ec2:RunInstances', 'ec2:DescribeLaunchTemplateVersions', 'ec2:DescribeImages', 'ec2:DescribeSubnets'], resources: ['*'] }),
        // launch template の AMI (resolve:ssm:) を起動時に読む。ami に AMI の ID を書いた AMI は読まない
        ...(parameterArns.length > 0 ? [new iam.PolicyStatement({ actions: ['ssm:GetParameters'], resources: parameterArns })] : []),
        new iam.PolicyStatement({
          actions: ['ec2:CreateTags'],
          resources: ['*'],
          conditions: { StringEquals: { 'ec2:CreateAction': ['CreateFleet', 'RunInstances'] } },
        }),
        new iam.PolicyStatement({
          actions: ['iam:PassRole'],
          resources: [role.roleArn],
          conditions: { StringEquals: { 'iam:PassedToService': 'ec2.amazonaws.com' } },
        }),
        // 初めて Spot / EC2 Fleet を使うアカウントでは、service-linked role を作る
        new iam.PolicyStatement({
          actions: ['iam:CreateServiceLinkedRole'],
          resources: ['*'],
          conditions: { StringEquals: { 'iam:AWSServiceName': ['ec2fleet.amazonaws.com', 'spot.amazonaws.com'] } },
        }),
      ],
      resultPath,
      taskTimeout: sfn.Timeout.duration(Duration.minutes(1)),
    });
  }
}

/** launch template が起動のたびに AMI の ID を読む SSM パラメータの名前。ami に AMI の ID を書いたものは undefined */
function launchParameterOf(projectName: string, { name, ami }: Ec2ImageConfig): string | undefined {
  return ami === undefined ? imageParameterName(projectName, name) : amiParameterName(ami);
}

/**
 * launch template の AMI。パラメータがあれば起動のたびにそこから読む
 * (週 1 回作り直した AMI や、使う人が差し替えた AMI を、launch template を変えずに使う)
 */
function machineImageOf(projectName: string, image: Ec2ImageConfig): ec2.IMachineImage {
  const parameter = launchParameterOf(projectName, image);
  if (parameter !== undefined) return ec2.MachineImage.resolveSsmParameterAtLaunch(parameter, { os: ec2.OperatingSystemType.LINUX });
  // パラメータが無いのは ami に AMI の ID を書いたときだけ。そのまま書く (MachineImage.genericLinux はリージョンごとの対応表が要る)
  const amiId = image.ami as string;
  return { getImage: () => ({ imageId: amiId, osType: ec2.OperatingSystemType.LINUX, userData: ec2.UserData.forLinux() }) };
}

/** このアカウントの SSM パラメータの ARN (名前は / で始まっても始まらなくてもよい) */
function parameterArn(name: string): string {
  return `arn:${Aws.PARTITION}:ssm:${Aws.REGION}:${Aws.ACCOUNT_ID}:parameter/${name.replace(/^\//, '')}`;
}
