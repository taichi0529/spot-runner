import { Token } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';
import { AZ_COUNT } from '../config';
import { tagRunnerProvider, type RunnerProviderTag } from '../tags';

export interface RunnerNetworkProps {
  readonly runnerProviderTag: RunnerProviderTag;
  /** subnet を作る AZ。省略するとリージョンの先頭の 2 つ */
  readonly availabilityZones?: readonly string[];
}

/**
 * runner を置くネットワーク。
 * public subnet だけの VPC を作り、NAT Gateway は作らない (時間課金を避ける)。runner は public IP で GitHub と AWS の API に出ていく
 * (subnet が、起動した instance に public IP を付ける設定になっている)。
 * 外からの通信は security group で全部断る
 */
export class RunnerNetwork extends Construct {
  readonly vpc: ec2.IVpc;
  /** runner (と AMI を作る instance) を置く subnet */
  readonly subnets: readonly ec2.ISubnet[];
  readonly securityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: RunnerNetworkProps) {
    super(scope, id);
    tagRunnerProvider(this, props.runnerProviderTag);

    const vpc = createVpc(this, props.availabilityZones);
    this.vpc = vpc;
    this.subnets = vpc.publicSubnets;

    this.securityGroup = new ec2.SecurityGroup(this, 'RunnerSecurityGroup', {
      vpc: this.vpc,
      description: 'runner: inbound none, outbound all',
      allowAllOutbound: true,
    });
  }
}

function createVpc(scope: Construct, availabilityZones: readonly string[] | undefined): ec2.Vpc {
  const vpc = new ec2.Vpc(scope, 'Vpc', {
    ...(availabilityZones ? { availabilityZones: [...availabilityZones] } : { maxAzs: AZ_COUNT }),
    natGateways: 0,
    subnetConfiguration: [{ name: 'Public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
  });
  // CDK は subnet の CIDR を並べた順に割り当て、subnet の論理 ID も並べた位置で決まる (PublicSubnet1 / 2)。
  // AZ を替えると CloudFormation はその位置の subnet を作り直し、古いのを消す前に新しいのを作るので、CIDR が古い subnet と重なると失敗する。
  // CIDR を位置と AZ の末尾の文字の両方で決めて (1 つ目の a = 10.0.0.0/24、2 つ目の d = 10.0.35.0/24)、AZ を替えても並べ替えても重ならないようにする。
  // AZ を書かないときも同じにする (書いた状態と書かない状態を行き来しても重ならないように)。
  // AZ の名前が deploy まで決まらない (env の無いスタック) ときは CDK の割り当てのまま。
  // CDK の subnet.ipv4CidrBlock はここで替えた値にならない (CDK が割り当てた値のまま) ので使わない
  vpc.publicSubnets.forEach((subnet, slot) => {
    if (Token.isUnresolved(subnet.availabilityZone)) return;
    const letter = subnet.availabilityZone.charCodeAt(subnet.availabilityZone.length - 1) - 'a'.charCodeAt(0);
    (subnet.node.defaultChild as ec2.CfnSubnet).cidrBlock = `10.0.${slot * 32 + letter}.0/24`;
  });
  return vpc;
}
