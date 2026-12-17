import { DescribeSubnetsCommand, EC2Client } from '@aws-sdk/client-ec2';
import type { CloudFormationCustomResourceEvent } from 'aws-lambda';

/**
 * AMI を作る instance を置く subnet が、起動した instance に public IP を付けるか (MapPublicIpOnLaunch) を deploy のときに確かめる。
 * Image Builder の instance には public IP を付けるかを指定できず、既存の VPC の public subnet でこの設定が off だと、
 * instance が外に出られずに AMI の build が長く待ってから失敗し、deploy がロールバックする。その前に英語のエラーで止める。
 *
 * 確かめるのは Create のときだけ。Update で失敗にすると、ロールバックで前の値の Update が来たときにも失敗し、
 * スタックが UPDATE_ROLLBACK_FAILED になることがある。subnet か AMI の版が変わると construct の側で論理 ID を変え、Create にする
 */
export interface SubnetCheckDeps {
  /** subnet の MapPublicIpOnLaunch。subnet が無ければ例外 */
  readonly mapPublicIpOnLaunch: (subnetId: string) => Promise<boolean>;
}

export interface SubnetCheckResult {
  readonly PhysicalResourceId: string;
}

export function createSubnetCheck(deps: SubnetCheckDeps) {
  return async (event: CloudFormationCustomResourceEvent): Promise<SubnetCheckResult> => {
    if (event.RequestType !== 'Create') {
      return { PhysicalResourceId: event.PhysicalResourceId };
    }
    const subnetId = String(event.ResourceProperties.SubnetId ?? '');
    if (!subnetId) {
      throw new Error('SubnetId is required');
    }
    const enabled = await deps.mapPublicIpOnLaunch(subnetId);
    console.log(JSON.stringify({ action: 'checkSubnet', subnetId, mapPublicIpOnLaunch: enabled }));
    if (!enabled) {
      throw new Error(
        `The subnet ${subnetId} does not auto-assign public IPv4 addresses (MapPublicIpOnLaunch is off), ` +
          'so the EC2 image build instance placed in it cannot reach the internet and the AMI build would fail. ' +
          'Enable auto-assign public IPv4 addresses on the subnet, or place the runners in private subnets with a NAT (vpcSubnets)',
      );
    }
    return { PhysicalResourceId: subnetId };
  };
}

const ec2 = new EC2Client({});

export const handler = createSubnetCheck({
  mapPublicIpOnLaunch: async (subnetId) => {
    const output = await ec2.send(new DescribeSubnetsCommand({ SubnetIds: [subnetId] }));
    const subnet = output.Subnets?.[0];
    if (!subnet) {
      throw new Error(`The subnet ${subnetId} was not found`);
    }
    return subnet.MapPublicIpOnLaunch === true;
  },
});
