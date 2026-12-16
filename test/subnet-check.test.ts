import type { CloudFormationCustomResourceEvent } from 'aws-lambda';
import { createSubnetCheck } from '../lambda/subnet-check';

const SUBNET = 'subnet-0aaaaaaaaaaaaaaa1';

function event(requestType: 'Create' | 'Update' | 'Delete'): CloudFormationCustomResourceEvent {
  const common = {
    ServiceToken: 'token',
    ResponseURL: 'https://example.com',
    StackId: 'stack',
    RequestId: 'request',
    LogicalResourceId: 'SubnetCheck',
    ResourceType: 'Custom::ImageBuildSubnetCheck',
    ResourceProperties: { ServiceToken: 'token', SubnetId: SUBNET },
  };
  if (requestType === 'Create') return { ...common, RequestType: 'Create' };
  if (requestType === 'Update') return { ...common, RequestType: 'Update', PhysicalResourceId: SUBNET, OldResourceProperties: { ServiceToken: 'token', SubnetId: SUBNET } };
  return { ...common, RequestType: 'Delete', PhysicalResourceId: SUBNET };
}

describe('subnet-check', () => {
  test('subnet が public IP を付ければ成功する', async () => {
    const mapPublicIpOnLaunch = jest.fn(async () => true);
    await expect(createSubnetCheck({ mapPublicIpOnLaunch })(event('Create'))).resolves.toEqual({ PhysicalResourceId: SUBNET });
    expect(mapPublicIpOnLaunch).toHaveBeenCalledWith(SUBNET);
  });

  test('subnet が public IP を付けなければ、理由と直し方を英語で返して失敗する', async () => {
    const check = createSubnetCheck({ mapPublicIpOnLaunch: async () => false });
    await expect(check(event('Create'))).rejects.toThrow(/subnet-0aaaaaaaaaaaaaaa1 does not auto-assign public IPv4 addresses.*vpcSubnets/);
  });

  test('subnet を読めなければ失敗する', async () => {
    const check = createSubnetCheck({ mapPublicIpOnLaunch: async () => Promise.reject(new Error('InvalidSubnetID.NotFound')) });
    await expect(check(event('Create'))).rejects.toThrow('InvalidSubnetID.NotFound');
  });

  test.each(['Update', 'Delete'] as const)('%s では確かめない (ロールバックの Update を失敗させない)', async (type) => {
    const mapPublicIpOnLaunch = jest.fn(async () => false);
    await expect(createSubnetCheck({ mapPublicIpOnLaunch })(event(type))).resolves.toEqual({ PhysicalResourceId: SUBNET });
    expect(mapPublicIpOnLaunch).not.toHaveBeenCalled();
  });
});
