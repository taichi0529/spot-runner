import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { RunnerStack, type RunnerConfig } from '../lib';

const config: RunnerConfig = {
  github: { owner: 'my-org', repo: 'my-repo' },
  projectName: 'TestRunner',
};

function synth(): Template {
  return Template.fromStack(new RunnerStack(new App(), 'Test', { config }));
}

/** オーケストレーターの state machine の、起動の state (ARN などの参照は REF に置き換える) */
function launchStates(template: Template) {
  const [machine] = Object.entries(template.findResources('AWS::StepFunctions::StateMachine'))
    .filter(([id]) => id.startsWith('Orchestrator'))
    .map(([, resource]) => resource);
  const parts: unknown[] = machine.Properties.DefinitionString['Fn::Join'][1];
  const subnetRefs = parts.filter((p) => typeof p !== 'string' && JSON.stringify(p).includes('Subnet')).map((p) => JSON.stringify(p));
  const definition = JSON.parse(parts.map((p) => (typeof p === 'string' ? p : 'REF')).join(''));
  return { states: definition.States.Attempt.Branches[0].States.Launch.Branches[0].States, subnetRefs: new Set(subnetRefs) };
}

describe('RunnerNetwork', () => {
  test('public subnet だけの VPC を 2 つの AZ に作り、NAT Gateway は作らない', () => {
    const template = synth();
    template.resourceCountIs('AWS::EC2::VPC', 1);
    template.resourceCountIs('AWS::EC2::NatGateway', 0);
    template.resourceCountIs('AWS::EC2::Subnet', 2);
    // runner と AMI を作る instance の public IP は、subnet の設定で付ける
    template.allResourcesProperties('AWS::EC2::Subnet', { MapPublicIpOnLaunch: true });
  });

  test('runner は 2 つの subnet に置き、launch template には public IP の付け方を書かない (subnet の設定に任せる)', () => {
    const template = synth();
    expect(launchStates(template).subnetRefs.size).toBe(2);
    const [launchTemplate] = Object.values(template.findResources('AWS::EC2::LaunchTemplate'));
    expect(launchTemplate.Properties.LaunchTemplateData.NetworkInterfaces).toBeUndefined();
    expect(launchTemplate.Properties.LaunchTemplateData.SecurityGroupIds).toHaveLength(1);
  });

  test('AMI を作る instance は 1 つ目の subnet に置く', () => {
    synth().hasResourceProperties('AWS::ImageBuilder::InfrastructureConfiguration', {
      SubnetId: { Ref: Match.stringLikeRegexp('^NetworkVpcPublicSubnet1') },
    });
  });

  test('security group は外からの通信を全部断り、外への通信は全部通す', () => {
    synth().hasResourceProperties('AWS::EC2::SecurityGroup', {
      VpcId: { Ref: Match.stringLikeRegexp('^NetworkVpc') },
      GroupDescription: 'runner: inbound none, outbound all',
      SecurityGroupIngress: Match.absent(),
      SecurityGroupEgress: [{ CidrIp: '0.0.0.0/0', IpProtocol: '-1' }],
    });
  });
});
