import { Annotations, DefaultTokenResolver, Reference, Stack, Token, Tokenization, type IPostProcessor, type IResolvable, type IResolveContext } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';
import { AZ_COUNT } from '../config';
import { tagRunnerProvider, type RunnerProviderTag } from '../tags';

/**
 * 既存の VPC。関数で渡すと、このスタックの中で呼ぶ (`Vpc.fromLookup` をスタックの env で探せる。引数の scope に作る)
 */
export type RunnerVpc = ec2.IVpc | ((scope: Construct) => ec2.IVpc);

export interface RunnerNetworkProps {
  readonly runnerProviderTag: RunnerProviderTag;
  /** subnet を作る AZ。省略するとリージョンの先頭の 2 つ。vpc を渡したときは使わない (一緒に書いた config は validateConfig が断る) */
  readonly availabilityZones?: readonly string[];
  /** runner を置く既存の VPC。省略すると public subnet だけの VPC を作る */
  readonly vpc?: RunnerVpc;
  /** vpc の中で runner を置く subnet。省略すると private subnet (NAT などで外に出られる) があればそれ、無ければ public subnet */
  readonly vpcSubnets?: ec2.SubnetSelection;
}

/**
 * runner を置くネットワーク。
 * 既存の VPC を渡さなければ、public subnet だけの VPC を作り、NAT Gateway は作らない (時間課金を避ける)。runner は public IP で GitHub と AWS の API に出ていく。
 * 既存の VPC の private subnet に置くときは public IP を付けない (subnet の NAT などで出ていく)。
 * どちらでも外からの通信は security group で全部断る
 */
export class RunnerNetwork extends Construct {
  readonly vpc: ec2.IVpc;
  /** runner (と AMI を作る instance) を置く subnet */
  readonly subnets: readonly ec2.ISubnet[];
  /** runner に public IP を付けるか。public subnet に置くときだけ付ける */
  readonly assignPublicIp: boolean;
  /**
   * ec2 の launch template に書く、public IP を付けるかどうか。
   * 作った VPC の public subnet は起動した instance に public IP を付ける設定なので書かない (undefined。launch template を変えない)。
   * 既存の VPC では subnet の設定に任せず、assignPublicIp をそのまま書く
   */
  readonly associatePublicIpAddress?: boolean;
  readonly securityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: RunnerNetworkProps) {
    super(scope, id);
    tagRunnerProvider(this, props.runnerProviderTag);

    if (props.vpc) {
      this.vpc = typeof props.vpc === 'function' ? props.vpc(this) : props.vpc;
      const selected = selectRunnerSubnets(this, this.vpc, props.vpcSubnets);
      this.subnets = selected.subnets;
      this.assignPublicIp = selected.assignPublicIp;
      this.associatePublicIpAddress = selected.assignPublicIp;
    } else {
      if (props.vpcSubnets) {
        throw new Error('vpcSubnets requires vpc (the subnets to place the runners in are chosen from that VPC)');
      }
      const vpc = createVpc(this, props.availabilityZones);
      this.vpc = vpc;
      this.subnets = vpc.publicSubnets;
      this.assignPublicIp = true;
    }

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

/**
 * 既存の VPC から runner を置く subnet を選び、public IP を付けるかを決める。
 * subnet が外に出られるか (Internet Gateway や NAT への経路) は synth では確かめられないので、VPC に登録された subnet の種類で決める。
 * VPC の public subnet でないもの (private / isolated、vpcSubnets.subnets に Subnet.fromSubnetId で渡したものなど) は private として扱う。
 * isolated は種類・名前・subnet で明示して選んだときだけ置き、断らずに警告する
 * (Vpc.fromLookup は NAT instance などで外に出る subnet も isolated に分けるが、本当に外に出られない subnet もある)
 */
function selectRunnerSubnets(
  scope: Construct,
  vpc: ec2.IVpc,
  selection: ec2.SubnetSelection | undefined,
): { subnets: readonly ec2.ISubnet[]; assignPublicIp: boolean } {
  // 種類を書かない選び方に CDK の既定 (private、無ければ isolated、無ければ public) を当てさせず、ライブラリの既定 (private、無ければ public) を補う。
  // EC2 Fleet は同じ AZ の別の subnet を 1 つの依頼に入れられないので、vpcSubnets を省略したときは AZ ごとに 1 つ
  const defaultType = vpc.privateSubnets.length > 0 ? ec2.SubnetType.PRIVATE_WITH_EGRESS : ec2.SubnetType.PUBLIC;
  const explicit = selection && (selection.subnets ?? selection.subnetType ?? selection.subnetGroupName) !== undefined;
  const selected = vpc.selectSubnets(explicit ? selection : { ...(selection ?? { onePerAz: true }), subnetType: defaultType });
  // Vpc.fromLookup の結果が context にまだ無い (lookup の前の synth) ときは仮の VPC なので確かめない。
  // 仮の subnet に合わない選び方 (ID や名前) で 0 個になっても後ろが subnet を 1 つは使うので、仮の VPC の既定の subnet で埋める
  // (このテンプレートは使われず、CLI が lookup の後に synth し直す)
  if (selected.isPendingLookup) {
    return { subnets: selected.subnets.length > 0 ? selected.subnets : vpc.selectSubnets().subnets, assignPublicIp: selected.hasPublic };
  }
  // VPC が持つ subnet と、vpcSubnets.subnets に渡された同じ subnet が別のオブジェクトでも見分けられるよう、ID で比べる
  const vpcSubnets = [...vpc.publicSubnets, ...vpc.privateSubnets, ...vpc.isolatedSubnets];
  const publicIds = new Set(vpc.publicSubnets.map((s) => s.subnetId));
  const isolatedIds = new Set(vpc.isolatedSubnets.map((s) => s.subnetId));
  const errors: string[] = [];
  if (selected.subnets.length === 0) {
    errors.push(
      explicit
        ? 'vpcSubnets selects no subnets of the vpc'
        : `vpcSubnets selects no subnets of the vpc (without subnetType, subnetGroupName or subnets, it chooses from the ${defaultType} subnets; ` +
            'set subnetType or subnetGroupName to choose other subnets)',
    );
  }
  const publicCount = selected.subnets.filter((s) => publicIds.has(s.subnetId)).length;
  if (publicCount > 0 && publicCount < selected.subnets.length) {
    errors.push('vpcSubnets must select either only public subnets or only private subnets (the runners get a public IP only in public subnets)');
  }
  // AZ を書かずに import した subnet は、VPC が持つ同じ ID の subnet の AZ を使う。
  // deploy まで決まらない AZ (token) は解決した形 (Fn::Select など) で比べ、同じ AZ を別々に書いた token も同じと見る (azKey)
  const stack = Stack.of(scope);
  const azOf = (subnet: ec2.ISubnet) =>
    availabilityZoneOf(subnet) ?? vpcSubnets.filter((s) => s.subnetId === subnet.subnetId).map(availabilityZoneOf).find((az) => az !== undefined);
  const byAz = new Map<string, { az: string; subnets: ec2.ISubnet[] }>();
  const unknownAz: ec2.ISubnet[] = [];
  for (const subnet of selected.subnets) {
    const az = azOf(subnet);
    if (az === undefined) {
      unknownAz.push(subnet);
      continue;
    }
    const key = azKey(stack, az);
    const known = byAz.get(key);
    // エラーに出す AZ の名前は、リテラルで書いたものがあればそれ (token とリテラルが同じキーになったときに順番で消えないように)
    byAz.set(key, { az: known && !Token.isUnresolved(known.az) ? known.az : az, subnets: [...(known?.subnets ?? []), subnet] });
  }
  const shared = [...byAz.values()].filter(({ subnets }) => subnets.length > 1);
  if (shared.length > 0) {
    const list = shared.map(({ az, subnets }) => `${Token.isUnresolved(az) ? '' : `${az}: `}${subnets.map(describeSubnet).join(' and ')}`);
    errors.push(
      `vpcSubnets selects more than one subnet in the same AZ (${list.join('; ')}). ` +
        'Select at most one subnet per AZ (e.g. onePerAz: true): the ec2 runners use EC2 Fleet, which cannot launch across subnets in the same AZ',
    );
  }
  // AZ が分からない subnet が混じると同じ AZ かを確かめられない (1 つだけなら重ならない)。
  // vpc の availabilityZones を list token で書くと、CDK は全 subnet に同じ AZ を入れるので、vpcSubnets を省略したとき (onePerAz) は subnet が 1 つに減る (CDK の動き)
  if (unknownAz.length > 0 && selected.subnets.length > 1) {
    errors.push(
      `vpcSubnets has subnets whose AZ is unknown (${unknownAz.map(describeSubnet).join(', ')}). ` +
        'Import them with Subnet.fromSubnetAttributes and availabilityZone, or list them in the vpc with one AZ per element (not a list token such as Fn.getAzs()), ' +
        'so that subnets in the same AZ can be detected',
    );
  }
  if (errors.length > 0) {
    throw new Error(`Invalid vpcSubnets:\n- ${errors.join('\n- ')}`);
  }
  if (selected.subnets.some((s) => isolatedIds.has(s.subnetId))) {
    Annotations.of(scope).addWarningV2(
      'spot-runner:isolatedSubnets',
      'vpcSubnets selects isolated subnets. The runners (and the EC2 image build) need a route to GitHub and the AWS APIs, such as a NAT instance. ' +
        'Without it, the image build fails and the runners cannot connect to GitHub',
    );
  }
  return { subnets: selected.subnets, assignPublicIp: publicCount > 0 };
}

/**
 * subnet の AZ。AZ を書かずに import した subnet (読むと例外になる) と、
 * AZ の並びを list token で渡した VPC の subnet (どの subnet にも同じ list token の文字列が入る) は undefined
 */
function availabilityZoneOf(subnet: ec2.ISubnet): string | undefined {
  try {
    const az = subnet.availabilityZone;
    return Token.isUnresolved([az]) ? undefined : az;
  } catch {
    return undefined;
  }
}

/**
 * 同じ AZ かを比べるための AZ のキー。token は解決した形を、同じ意味の書き方 (Fn::GetAZs の ""・AWS::Region・スタックのリージョン、
 * 値の並びの Fn::Select) をそろえてから使う。どこまで同じと分かるかは書き方次第 (best-effort) で、分からなければ別の AZ として扱う。
 * 解決した形の Ref / Fn::GetAtt はスタックの中の名前なので、どの深さの参照にも参照先の construct のスタックを付ける
 * (別のスタックの同じ論理 ID を同じ AZ と読み違えない)。解決できない token は元の文字列のまま比べる
 */
function azKey(stack: Stack, az: string): string {
  if (!Token.isUnresolved(az)) return az;
  try {
    const resolved = canonicalAz(
      Tokenization.resolve(az, { scope: stack, resolver: new ReferenceOwnerResolver() }),
      Token.isUnresolved(stack.region) ? undefined : stack.region,
    );
    // 文字列に解決されれば、リテラルで書いた AZ と同じキーにする
    return typeof resolved === 'string' ? resolved : JSON.stringify(resolved);
  } catch {
    return az;
  }
}

/** 参照 (Ref / Fn::GetAtt。擬似パラメータは除く) を、参照先の construct のスタックの path と組にして解決する */
export class ReferenceOwnerResolver extends DefaultTokenResolver {
  constructor() {
    // 文字列の中の token は Fn::Join でつなぐ (どこが参照かを残す)。文字列どうしは 1 つにまとめ、分け方が違っても同じ形にする
    super({ join: joinFragments });
  }

  public override resolveToken(token: IResolvable, context: IResolveContext, postProcessor: IPostProcessor): unknown {
    const value: unknown = super.resolveToken(token, context, postProcessor);
    if (!Reference.isReference(token)) return value;
    const ref = typeof value === 'object' && value !== null ? (value as { Ref?: unknown }).Ref : undefined;
    if (typeof ref === 'string' && ref.startsWith('AWS::')) return value;
    // 解決しているスタック自身の参照は包まない (同じ論理 ID の Fn.ref と同じ形にする)
    const owner = Stack.of(token.target);
    return owner === Stack.of(context.scope) ? value : { stack: owner.node.path, reference: value };
  }
}

/** 文字列の断片をつなぐ。区切りの無い Fn::Join は開いて並べ、隣り合う文字列はまとめる */
function joinFragments(left: unknown, right: unknown): unknown {
  if (left === undefined) return right;
  if (right === undefined) return left;
  const parts = [left, right].flatMap((part) => {
    const join = typeof part === 'object' && part !== null ? (part as { 'Fn::Join'?: unknown })['Fn::Join'] : undefined;
    return Array.isArray(join) && join[0] === '' && Array.isArray(join[1]) ? (join[1] as unknown[]) : [part];
  });
  const merged = parts.reduce<unknown[]>((acc, part) => {
    const last = acc[acc.length - 1];
    const isText = (v: unknown) => typeof v === 'string' || typeof v === 'number';
    return acc.length > 0 && isText(last) && isText(part) ? [...acc.slice(0, -1), `${last}${part}`] : [...acc, part];
  }, []);
  return merged.length === 1 ? merged[0] : { 'Fn::Join': ['', merged] };
}

/** 解決した AZ の、同じ意味の書き方をそろえる。region はスタックのリージョン (deploy まで決まらなければ undefined) */
function canonicalAz(value: unknown, region: string | undefined): unknown {
  if (Array.isArray(value)) return value.map((v) => canonicalAz(v, region));
  if (typeof value !== 'object' || value === null) return value;
  const entries = Object.entries(value);
  if (entries.length === 1) {
    const [[fn, arg]] = entries;
    // リージョンを書かない Fn::GetAZs はスタックのリージョンの AZ
    if (fn === 'Fn::GetAZs' && (JSON.stringify(arg) === '{"Ref":"AWS::Region"}' || (region !== undefined && arg === region))) return { 'Fn::GetAZs': '' };
    if (fn === 'Fn::Select' && Array.isArray(arg) && arg.length === 2) {
      const index = canonicalAz(arg[0], region);
      const list = canonicalAz(arg[1], region);
      if (Number.isInteger(index) && Array.isArray(list) && (index as number) >= 0 && (index as number) < list.length) return list[index as number];
      return { 'Fn::Select': [index, list] };
    }
  }
  return Object.fromEntries(entries.map(([key, v]) => [key, canonicalAz(v, region)]));
}

/** エラーに出す subnet。deploy まで決まらない ID (token) は読めないので construct の path を出す */
function describeSubnet(subnet: ec2.ISubnet): string {
  return Token.isUnresolved(subnet.subnetId) ? subnet.node.path : subnet.subnetId;
}
