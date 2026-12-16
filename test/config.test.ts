import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  MAX_GITHUB_REPOS,
  resolveEc2Images,
  resolveProjectName,
  resolveSizes,
  runnerTypeSpec,
  validateConfig,
  type Architecture,
  type Ec2ImageEntry,
  type RunnerConfig,
  type RunnerSize,
  type StackContext,
} from '../lib/config';

const NOT_REGION_AZ = /not AZs of the region \(us-west-2\)/;
/** us-west-2 に置いた Test という名前のスタック */
const STACK: StackContext = { stackName: 'Test', region: 'us-west-2' };

function configWith(overrides: Partial<RunnerConfig>): RunnerConfig {
  return { github: { owner: 'my-org', repo: 'my-repo' }, ...overrides };
}

function validate(overrides: Partial<RunnerConfig>, stack: StackContext = STACK): RunnerConfig {
  return validateConfig(configWith(overrides), stack);
}

describe('validateConfig', () => {
  test('最小の config (github だけ) は有効', () => {
    expect(() => validate({})).not.toThrow();
  });

  test.each<[string, string[]]>([
    ['ec2 だけ', ['ec2']],
    ['空', []],
  ])('廃止した providers を書くとエラー: %s', (_, providers) => {
    expect(() => validate({ providers })).toThrow('config.providers was removed. The runners are always ec2');
  });

  test('github.owner / repo が不正ならエラー', () => {
    expect(() => validate({ github: { owner: '', repo: 'a/b' } })).toThrow(/github\.owner[\s\S]*github\.repo/);
  });

  test.each([['-owner'], ['owner-'], ['a--b'], ['a_b'], ['a'.repeat(40)]])('GitHub が受け付けない owner "%s" はエラー', (owner) => {
    expect(() => validate({ github: { owner, repo: 'r' } })).toThrow(/github\.owner/);
  });

  test.each([['.'], ['..']])('repo "%s" はエラー', (repo) => {
    expect(() => validate({ github: { owner: 'o', repo } })).toThrow(/github\.repo/);
  });

  test('repo の無い github (organization) は、まだ対応していないというエラーにする', () => {
    const organization = { github: { owner: 'my-org' } } as unknown as RunnerConfig;
    expect(() => validateConfig(organization, STACK)).toThrow(/organization runners, which are not supported yet/);
    expect(() => validateConfig(organization, STACK)).not.toThrow(/github\.repo is invalid/);
  });

  test('repo の無い github でも owner が不正ならそれも報告する', () => {
    const organization = { github: { owner: '-org' } } as unknown as RunnerConfig;
    expect(() => validateConfig(organization, STACK)).toThrow(/github\.owner is invalid[\s\S]*not supported yet/);
  });

  describe('github.repos (同じ owner の複数の repository)', () => {
    test('repository の名前を並べると有効', () => {
      expect(() => validate({ github: { owner: 'my-user', repos: ['repo-a', 'repo-b'] } })).not.toThrow();
      expect(() => validate({ github: { owner: 'my-user', repos: ['only-one'] } })).not.toThrow();
    });

    test('repo と repos は一緒に書けない (型では受け付け、synth の英語のエラーにする)', () => {
      expect(() => validate({ github: { owner: 'my-user', repo: 'repo-a', repos: ['repo-b'] } })).toThrow(
        'github.repo and github.repos cannot be set together. Set one of them',
      );
    });

    test.each([[[]], ['repo-a'], [undefined]])('空や配列でない repos はエラー: %j', (repos) => {
      // undefined は「repos を書いていない」ので organization のエラーになる
      const config = { github: { owner: 'my-user', repos } } as unknown as RunnerConfig;
      expect(() => validateConfig(config, STACK)).toThrow(repos === undefined ? /organization runners/ : /github\.repos must be a non-empty array/);
    });

    test('repos の各要素は repo と同じ規則で確かめ、どれが不正かを示す', () => {
      const config = { github: { owner: 'my-user', repos: ['ok', '..', 'a/b', 1] } } as unknown as RunnerConfig;
      expect(() => validateConfig(config, STACK)).toThrow(/github\.repos\[1\] is invalid: "\.\."[\s\S]*github\.repos\[2\][\s\S]*github\.repos\[3\] is invalid: 1/);
    });

    test('大文字と小文字だけが違う repository は重なりとしてエラー', () => {
      expect(() => validate({ github: { owner: 'my-user', repos: ['Repo-A', 'repo-b', 'repo-a'] } })).toThrow(
        'github.repos has duplicates (names are case-insensitive): repo-a',
      );
    });

    test(`repos は ${MAX_GITHUB_REPOS} 個まで`, () => {
      const repos = (n: number) => Array.from({ length: n }, (_, i) => `repo-${i}`);
      expect(() => validate({ github: { owner: 'my-user', repos: repos(MAX_GITHUB_REPOS) } })).not.toThrow();
      expect(() => validate({ github: { owner: 'my-user', repos: repos(MAX_GITHUB_REPOS + 1) } })).toThrow(
        `github.repos can have at most ${MAX_GITHUB_REPOS} repositories (${MAX_GITHUB_REPOS + 1}). Split them into stacks`,
      );
    });

    test('owner が不正ならそれも報告する', () => {
      expect(() => validate({ github: { owner: '-user', repos: ['repo-a'] } })).toThrow(/github\.owner is invalid/);
    });
  });

  test('型を経由しない欠落値も分かりやすいエラーにする', () => {
    const broken = { github: { repo: 'r' }, ec2Images: undefined } as unknown as RunnerConfig;
    expect(() => validateConfig(broken, STACK)).toThrow(/github\.owner is invalid: undefined/);
  });

  test('複数のエラーをまとめて報告する', () => {
    expect(() => validate({ sizes: ['large', 'large'], projectName: '1runner' })).toThrow(/projectName is invalid[\s\S]*sizes has duplicates/);
  });

  test.each(['TestRunner', 'a', 'team-a-ci', 'A'.repeat(32)])('projectName に %s を指定できる', (projectName) => {
    expect(() => validate({ projectName })).not.toThrow();
  });

  test.each([
    ['空文字', ''],
    ['数字で始まる', '1runner'],
    ['ハイフンで終わる', 'runner-'],
    ['使えない文字', 'runner_test'],
    ['空白', 'runner test'],
    ['32 文字超', 'A'.repeat(33)],
    ['文字列でない', 1],
  ])('projectName が不正ならエラー: %s', (_, projectName) => {
    expect(() => validate({ projectName: projectName as string })).toThrow(/projectName is invalid/);
  });

  test.each<Architecture>(['x86_64', 'arm64'])('architecture に %s を指定できる', (architecture) => {
    expect(() => validate({ architecture })).not.toThrow();
  });

  test.each(['aarch64', 'amd64', ''])('architecture が不正ならエラー: "%s"', (architecture) => {
    expect(() => validate({ architecture: architecture as Architecture })).toThrow(/architecture is invalid/);
  });

  test.each<[string, Partial<RunnerConfig>, string]>([
    ['ec2InstanceFamilies', { ec2InstanceFamilies: ['c7i'] }, 'ec2InstanceFamilies'],
    ['ami', { ec2Images: ['ubuntu', { name: 'mine', os: 'ubuntu', ami: 'ami-0123456789abcdef0' }] }, 'ec2Images[1].ami'],
    ['parentImage', { ec2Images: [{ name: 'x', os: 'ubuntu', parentImage: 'ami-0123456789abcdef0' }] }, 'ec2Images[0].parentImage'],
  ])('%s を書くなら architecture も書く (既定の arm64 に黙って合わせない。ADR 0015)', (_, overrides, key) => {
    expect(() => validate(overrides)).toThrow(`architecture must be set together with ${key} (`);
    for (const architecture of ['arm64', 'x86_64'] as const) {
      expect(() => validate({ ...overrides, architecture })).not.toThrow();
    }
  });

  test('architecture に左右されない項目だけなら、architecture を省略できる', () => {
    expect(() => validate({ sizes: ['large', 'xlarge'], ec2Images: ['ubuntu', 'al2023', { name: 'ubuntu-php85', os: 'ubuntu', php: '8.5' }] })).not.toThrow();
  });

  test.each<[RunnerSize[]]>([[['large']], [['large', 'xlarge']], [['2xlarge', 'large']]])('sizes に %j を指定できる', (sizes) => {
    expect(() => validate({ sizes })).not.toThrow();
  });

  test.each([
    ['large が無い', ['xlarge'], /must include large/],
    ['空', [], /must include large/],
    ['未知のサイズ', ['large', '4xlarge'], /sizes is invalid/],
    ['配列でない', 'large', /sizes is invalid/],
    ['重複', ['large', 'large'], /sizes has duplicates/],
  ])('sizes が不正ならエラー: %s', (_, sizes, message) => {
    expect(() => validate({ sizes: sizes as RunnerSize[] })).toThrow(message);
  });

  test('sizes を省略すると large だけ', () => {
    expect(resolveSizes(configWith({}))).toEqual(['large']);
  });

  test('availabilityZones にスタックのリージョンの AZ を 2 つ指定できる', () => {
    expect(() => validate({ availabilityZones: ['us-west-2a', 'us-west-2d'] })).not.toThrow();
  });

  test.each([
    ['1 つ', ['us-west-2a'], /availabilityZones is invalid/],
    ['3 つ', ['us-west-2a', 'us-west-2b', 'us-west-2c'], /availabilityZones is invalid/],
    ['配列でない', 'us-west-2a', /availabilityZones is invalid/],
    ['文字列でない', ['us-west-2a', 1], /availabilityZones is invalid/],
    ['別のリージョン', ['us-west-2a', 'us-east-1a'], NOT_REGION_AZ],
    ['AZ の文字が無い', ['us-west-2a', 'us-west-2'], NOT_REGION_AZ],
    ['AZ ID', ['us-west-2a', 'usw2-az4'], NOT_REGION_AZ],
    ['大文字', ['us-west-2a', 'us-west-2D'], NOT_REGION_AZ],
    ['重複', ['us-west-2a', 'us-west-2a'], /availabilityZones has duplicates/],
  ])('availabilityZones が不正ならエラー: %s', (_, availabilityZones, message) => {
    expect(() => validate({ availabilityZones: availabilityZones as string[] })).toThrow(message);
  });

  test('availabilityZones を書いてスタックのリージョンが決まっていない (env の無い) ならエラー', () => {
    expect(() => validate({ availabilityZones: ['us-west-2a', 'us-west-2d'] }, { stackName: 'Test' })).toThrow(/requires the stack to have env\.region/);
  });

  test('前の版の config の region はエラー (黙って無視すると別のリージョンに deploy する)', () => {
    expect(() => validate({ region: 'us-west-2' } as Partial<RunnerConfig>)).toThrow(/config\.region was removed/);
  });

  test('projectName を省略するとスタックの名前を使う', () => {
    expect(resolveProjectName(configWith({}), 'MyRunner')).toBe('MyRunner');
    expect(resolveProjectName(configWith({ projectName: 'Other' }), 'MyRunner')).toBe('Other');
  });

  test.each([
    ['32 文字超', 'A'.repeat(33)],
    ['数字で始まる', '1runner'],
    ['ハイフンで終わる', 'runner-'],
  ])('projectName を省略していて、スタックの名前が projectName に使えないならエラー: %s', (_, stackName) => {
    expect(() => validate({}, { stackName })).toThrow(/projectName is omitted, so the stack name .* is used as projectName/);
  });

  test('projectName を書けば、projectName に使えないスタックの名前でもよい', () => {
    expect(() => validate({ projectName: 'MyRunner' }, { stackName: 'A'.repeat(40) })).not.toThrow();
  });
});

describe('ec2Images', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec2-images-'));
  const script = path.join(dir, 'install.sh');
  fs.writeFileSync(script, 'echo hello\n');
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('省略すると ubuntu だけ (ADR 0004)', () => {
    expect(resolveEc2Images(configWith({}))).toEqual([{ name: 'ubuntu', os: 'ubuntu' }]);
  });

  test('OS の名前だけの形と、細かく書く形を並べられる', () => {
    const ec2Images: Ec2ImageEntry[] = [
      'ubuntu',
      'al2023',
      { name: 'ubuntu-php85', os: 'ubuntu', php: '8.5' },
      { name: 'tools', os: 'al2023', installScript: script, testScript: script, parentImage: 'ami-0123456789abcdef0' },
    ];
    expect(() => validate({ architecture: 'arm64', ec2Images })).not.toThrow();
    expect(resolveEc2Images(configWith({ ec2Images })).map((i) => [i.name, i.os])).toEqual([
      ['ubuntu', 'ubuntu'],
      ['al2023', 'al2023'],
      ['ubuntu-php85', 'ubuntu'],
      ['tools', 'al2023'],
    ]);
  });

  test.each([
    'ssm:/imagebuilder/my/base-image',
    'ssm:/aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id',
    'ssm:arn:aws:ssm:us-west-2:111122223333:parameter/imagebuilder/base',
    'arn:aws:imagebuilder:us-west-2:111122223333:image/my-base/x.x.x',
  ])('parentImage に Image Builder が読めるものを書ける: %s', (parentImage) => {
    expect(() => validate({ architecture: 'arm64', ec2Images: [{ name: 'x', os: 'ubuntu', parentImage }] })).not.toThrow();
  });

  test.each(['ami-0123456789abcdef0', 'ami-01234567', 'ssm:/my-team/runner-ami', 'ssm:runner-ami'])('ami に AMI の ID か SSM パラメータを書ける: %s', (ami) => {
    expect(() => validate({ architecture: 'arm64', ec2Images: [{ name: 'mine', os: 'ubuntu', ami }] })).not.toThrow();
  });

  test.each<[string, unknown, RegExp]>([
    ['空', [], /ec2Images must not be empty/],
    ['配列でない', 'ubuntu', /ec2Images is invalid/],
    ['未知の OS の名前', ['debian'], /ec2Images\[0\] is invalid: "debian"/],
    ['オブジェクトでも文字列でもない', [1], /ec2Images\[0\] is invalid: 1/],
    ['名前に . を含む', [{ name: 'ubuntu-php8.5', os: 'ubuntu' }], /ec2Images\[0\]\.name is invalid/],
    ['名前に大文字を含む', [{ name: 'Ubuntu', os: 'ubuntu' }], /ec2Images\[0\]\.name is invalid/],
    ['名前が連続したハイフンを含む', [{ name: 'a--b', os: 'ubuntu' }], /ec2Images\[0\]\.name is invalid/],
    ['名前がハイフンで終わる', [{ name: 'a-', os: 'ubuntu' }], /ec2Images\[0\]\.name is invalid/],
    ['名前が 32 文字超', [{ name: 'a'.repeat(33), os: 'ubuntu' }], /ec2Images\[0\]\.name is invalid/],
    ['名前が無い', [{ os: 'ubuntu' }], /ec2Images\[0\]\.name is invalid: undefined/],
    ['名前の重複', ['ubuntu', { name: 'ubuntu', os: 'ubuntu', php: '8.5' }], /ec2Images has duplicate names: ubuntu/],
    ['数字の前のハイフンだけが違う名前', [{ name: 'ubuntu-24', os: 'ubuntu' }, { name: 'ubuntu24', os: 'ubuntu' }], /differ only in a hyphen before a digit: ubuntu-24, ubuntu24/],
    ['名前に ec2 の区切り', [{ name: 'arm-ec2-ubuntu', os: 'ubuntu' }], /ec2Images\[0\]\.name must not contain "ec2" between hyphens/],
    ['名前が ec2', [{ name: 'ec2', os: 'ubuntu' }], /ec2Images\[0\]\.name must not contain "ec2" between hyphens/],
    // 前の版のスタックの fargate の runner (<projectName>-fargate...) と読み違えない
    ['名前が fargate', [{ name: 'fargate', os: 'ubuntu' }], /ec2Images\[0\]\.name must not contain "fargate" between hyphens/],
    ['名前の末尾が fargate', [{ name: 'x-fargate', os: 'ubuntu' }], /must not contain "fargate" between hyphens/],
    ['名前の末尾がサイズ', [{ name: 'ubuntu-xlarge', os: 'ubuntu' }], /ec2Images\[0\]\.name must not end with a size \(xlarge\)/],
    ['名前の末尾が 2xlarge', [{ name: 'big-2xlarge', os: 'ubuntu' }], /must not end with a size \(2xlarge\)/],
    ['名前がサイズそのもの', [{ name: 'large', os: 'ubuntu' }], /must not end with a size \(large\)/],
    ['未知の os', [{ name: 'x', os: 'debian' }], /ec2Images\[0\]\.os is invalid: "debian"/],
    ['PHP を Ubuntu 以外に指定', [{ name: 'x', os: 'al2023', php: '8.5' }], /ec2Images\[0\]\.php is supported only on ubuntu/],
    ['PHP の版の形が不正 (シェルに入る)', [{ name: 'x', os: 'ubuntu', php: "8.5'; rm -rf /; '" }], /ec2Images\[0\]\.php is invalid/],
    ['installScript のファイルが無い', [{ name: 'x', os: 'ubuntu', installScript: 'no-such-file.sh' }], /ec2Images\[0\]\.installScript is not a file: "no-such-file\.sh"/],
    ['testScript がディレクトリ', [{ name: 'x', os: 'ubuntu', testScript: os.tmpdir() }], /ec2Images\[0\]\.testScript is not a file/],
    ['parentImage が空', [{ name: 'x', os: 'ubuntu', parentImage: '' }], /ec2Images\[0\]\.parentImage is invalid/],
    ['Image Builder が読めない SSM パラメータ', [{ name: 'x', os: 'ubuntu', parentImage: 'ssm:/my/base-image' }], /parentImage must be an SSM parameter under \/imagebuilder\/ or \/aws\/service\//],
    ['ami が空', [{ name: 'x', os: 'ubuntu', ami: '' }], /ec2Images\[0\]\.ami is invalid: ""/],
    ['ami が AMI の ID の形でない', [{ name: 'x', os: 'ubuntu', ami: 'ami-xyz' }], /ec2Images\[0\]\.ami is invalid/],
    ['ami が Image Builder のイメージの ARN', [{ name: 'x', os: 'ubuntu', ami: 'arn:aws:imagebuilder:us-west-2:111122223333:image/my-base/x.x.x' }], /ec2Images\[0\]\.ami is invalid/],
    ['ami が SSM パラメータの ARN', [{ name: 'x', os: 'ubuntu', ami: 'ssm:arn:aws:ssm:us-west-2:111122223333:parameter/runner-ami' }], /ec2Images\[0\]\.ami is invalid/],
    ['ami の階層のある SSM パラメータが / で始まらない', [{ name: 'x', os: 'ubuntu', ami: 'ssm:my-team/runner-ami' }], /ec2Images\[0\]\.ami is invalid/],
    ['ami が公開の SSM パラメータ (/aws/)', [{ name: 'x', os: 'ubuntu', ami: 'ssm:/aws/service/my/ami-id' }], /ec2Images\[0\]\.ami is invalid/],
    ['ami の SSM パラメータが予約された ssm で始まる', [{ name: 'x', os: 'ubuntu', ami: 'ssm:SSM-runner-ami' }], /ec2Images\[0\]\.ami is invalid/],
    ['ami の ssm: が大文字', [{ name: 'x', os: 'ubuntu', ami: 'SSM:/my-team/runner-ami' }], /ec2Images\[0\]\.ami is invalid/],
    ['ami の SSM パラメータが / で終わる', [{ name: 'x', os: 'ubuntu', ami: 'ssm:/my-team/' }], /ec2Images\[0\]\.ami is invalid/],
    ['ami が文字列でない', [{ name: 'x', os: 'ubuntu', ami: 1 }], /ec2Images\[0\]\.ami is invalid: 1/],
    ['ami と作るときの項目を一緒に書く', [{ name: 'x', os: 'ubuntu', ami: 'ami-0123456789abcdef0', php: '8.5', parentImage: 'ami-0123456789abcdef0' }], /ec2Images\[0\]\.php \/ parentImage cannot be set together with ami/],
    ['ami を書いても os は要る', [{ name: 'x', ami: 'ami-0123456789abcdef0' }], /ec2Images\[0\]\.os is invalid: undefined/],
    ['ami を書いても名前の規則は同じ', [{ name: 'my-ec2', os: 'ubuntu', ami: 'ami-0123456789abcdef0' }], /must not contain "ec2" between hyphens/],
  ])('不正ならエラー: %s', (_, ec2Images, message) => {
    expect(() => validate({ ec2Images: ec2Images as Ec2ImageEntry[] })).toThrow(message);
  });

  test('runner の種類 (AMI ごとに ec2-<AMI の名前>) から AMI の名前を取り出す', () => {
    expect(runnerTypeSpec('ec2-ubuntu-php85')).toEqual({ provider: 'ec2', os: 'ubuntu-php85' });
    expect(runnerTypeSpec('ec2-')).toBeUndefined();
    expect(runnerTypeSpec('ec2')).toBeUndefined();
    expect(runnerTypeSpec('codebuild')).toBeUndefined();
  });
});

describe('ec2InstanceFamilies', () => {
  test.each<[string[]]>([[['c7g']], [['c7i', 'm7i-flex', 'c6in']], [['c8gd', 'm8g']]])('%j を指定できる', (families) => {
    expect(() => validate({ architecture: 'arm64', ec2InstanceFamilies: families })).not.toThrow();
  });

  test.each<[string, unknown, RegExp]>([
    ['空の配列', [], /ec2InstanceFamilies must be a non-empty array/],
    ['配列でない', 'c7g', /ec2InstanceFamilies must be a non-empty array/],
    ['サイズを付けた名前', ['c7g.large'], /ec2InstanceFamilies\[0\] is invalid: "c7g.large"/],
    ['世代の数字が無い', ['c7g', 'mac'], /ec2InstanceFamilies\[1\] is invalid: "mac"/],
    ['大文字', ['C7G'], /ec2InstanceFamilies\[0\] is invalid: "C7G"/],
    ['末尾のハイフン', ['m7i-'], /ec2InstanceFamilies\[0\] is invalid: "m7i-"/],
    ['空文字', [''], /ec2InstanceFamilies\[0\] is invalid: ""/],
    ['文字列でない', [7], /ec2InstanceFamilies\[0\] is invalid: 7/],
    ['重複', ['c7g', 'm7g', 'c7g'], /ec2InstanceFamilies has duplicates: c7g/],
    ['穴あき配列', new Array(2), /ec2InstanceFamilies\[0\] is invalid: undefined/],
  ])('%s はエラー', (_, families, message) => {
    expect(() => validate({ ec2InstanceFamilies: families as string[] })).toThrow(message);
  });
});

describe('spot', () => {
  test.each([true, false])('%s を指定できる', (spot) => {
    expect(() => validate({ spot })).not.toThrow();
  });

  test.each(['false', 0, null])('真偽値でなければエラー: %j', (spot) => {
    expect(() => validate({ spot: spot as unknown as boolean })).toThrow(/spot is invalid/);
  });
});
