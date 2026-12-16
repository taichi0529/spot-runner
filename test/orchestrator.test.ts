import { App, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import type { GitHubConfig } from '../lib/config';
import { Orchestrator, runnerLabel } from '../lib/orchestrator';
import { costTagsFor, runnerProviderTag } from '../lib/tags';

function synth(github: GitHubConfig = { owner: 'my-org', repo: 'my-repo' }) {
  const stack = new Stack(new App(), 'Test');
  new Orchestrator(stack, 'Orchestrator', {
    github,
    projectName: 'TestRunner',
    runnerTypes: ['ec2-ubuntu', 'ec2-al2023', 'ec2-ubuntu-php85'],
    sizes: ['large', 'xlarge'],
    launcher: new sfn.Pass(stack, 'StartRunner'),
    runnerProviderTag: runnerProviderTag(costTagsFor('TestRunner'), 'shared'),
    costTags: costTagsFor('TestRunner'),
  });
  return Template.fromStack(stack);
}

/** Fn::Join の DefinitionString から、ARN などの参照を除いた state machine の定義を取り出す */
function definitionOf(template: Template) {
  const [machine] = Object.values(template.findResources('AWS::StepFunctions::StateMachine'));
  const [, parts] = machine.Properties.DefinitionString['Fn::Join'];
  return JSON.parse(parts.map((p: unknown) => (typeof p === 'string' ? p : 'REF')).join(''));
}

/** 1 回の起動 (JIT config の取得から runner の接続まで) の state */
function attemptStates(template: Template) {
  return definitionOf(template).States.Attempt.Branches[0].States;
}

describe('Orchestrator', () => {
  test('runs-on のラベルは <projectName>-<runner の種類>', () => {
    expect(runnerLabel('TestRunner', 'ec2-ubuntu')).toBe('TestRunner-ec2-ubuntu');
    expect(runnerLabel('TestRunner', 'ec2-al2023')).toBe('TestRunner-ec2-al2023');
  });

  test('サイズはラベルの末尾に付ける', () => {
    expect(runnerLabel('TestRunner', 'ec2-ubuntu', 'xlarge')).toBe('TestRunner-ec2-ubuntu-xlarge');
  });

  test('ラベルの環境変数が webhook Lambda の上限を超えるなら synth でエラー', () => {
    const stack = new Stack(new App(), 'Test');
    const runnerTypes = Array.from({ length: 12 }, (_, i) => `ec2-image-with-a-rather-long-name-${i}` as const);
    expect(
      () =>
        new Orchestrator(stack, 'Orchestrator', {
          github: { owner: 'my-org', repo: 'my-repo' },
          projectName: 'TestRunner',
          runnerTypes,
          sizes: ['large', 'xlarge', '2xlarge'],
          launcher: new sfn.Pass(stack, 'StartRunner'),
          runnerProviderTag: runnerProviderTag(costTagsFor('TestRunner'), 'shared'),
          costTags: costTagsFor('TestRunner'),
        }),
    ).toThrow(/The runs-on labels and github.repos are too many for the webhook Lambda \(\d+ bytes of environment variables, at most 3072\)/);
  });

  test('github.repos の一覧もラベルと一緒に数え、webhook Lambda の上限を超えるなら synth でエラー', () => {
    const repos = Array.from({ length: 30 }, (_, i) => `${'r'.repeat(97)}-${i}`);
    expect(() => synth({ owner: 'my-user', repos })).toThrow(/The runs-on labels and github.repos are too many for the webhook Lambda/);
  });

  test('repository が 1 つなら GITHUB_REPOS を渡さず、2 つ以上なら Lambda に一覧を渡す', () => {
    const variables = (template: Template) =>
      Object.values(template.findResources('AWS::Lambda::Function')).map((f) => f.Properties.Environment?.Variables ?? {});
    expect(variables(synth()).filter((v) => 'GITHUB_REPOS' in v)).toEqual([]);
    const multiple = variables(synth({ owner: 'my-user', repos: ['repo-a', 'repo-b'] })).filter((v) => 'GITHUB_OWNER' in v);
    // webhook と runner の Lambda
    expect(multiple).toHaveLength(2);
    for (const v of multiple) {
      expect(v).toMatchObject({ GITHUB_OWNER: 'my-user', GITHUB_REPO: 'repo-a', GITHUB_REPOS: '["repo-a","repo-b"]' });
    }
  });

  test('ジョブの repository ($.repo) の無い実行 (前の版の webhook が始めたもの) には、1 つ目の repository を入れてから始める', () => {
    const { StartAt, States } = definitionOf(synth({ owner: 'my-user', repos: ['repo-a', 'repo-b'] }));
    expect(StartAt).toBe('HasRepository');
    expect(States.HasRepository).toEqual({
      Type: 'Choice',
      Choices: [{ Variable: '$.repo', IsPresent: false, Next: 'UseFirstRepository' }],
      Default: 'Attempt',
    });
    expect(States.UseFirstRepository).toEqual({ Type: 'Pass', Result: 'repo-a', ResultPath: '$.repo', Next: 'Attempt' });
  });

  test('webhook は認証なしの Function URL で受け、署名検証用の設定を渡す', () => {
    const template = synth();
    template.hasResourceProperties('AWS::Lambda::Url', { AuthType: 'NONE' });
    template.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs24.x',
      Architectures: ['arm64'],
      Timeout: 10,
      Environment: {
        Variables: Match.objectLike({
          GITHUB_OWNER: 'my-org',
          GITHUB_REPO: 'my-repo',
          RUNNER_NAME_PREFIX: 'TestRunner',
          // サイズを足す前と同じ形 (deploy の途中で新旧の code と環境変数が混ざってもジョブを無視しない)
          RUNNER_LABELS: JSON.stringify({
            'testrunner-ec2-ubuntu': 'ec2-ubuntu',
            'testrunner-ec2-al2023': 'ec2-al2023',
            'testrunner-ec2-ubuntu-php85': 'ec2-ubuntu-php85',
          }),
          RUNNER_SIZED_LABELS: JSON.stringify({
            'testrunner-ec2-ubuntu-large': { type: 'ec2-ubuntu', size: 'large' },
            'testrunner-ec2-ubuntu-xlarge': { type: 'ec2-ubuntu', size: 'xlarge' },
            'testrunner-ec2-al2023-large': { type: 'ec2-al2023', size: 'large' },
            'testrunner-ec2-al2023-xlarge': { type: 'ec2-al2023', size: 'xlarge' },
            'testrunner-ec2-ubuntu-php85-large': { type: 'ec2-ubuntu-php85', size: 'large' },
            'testrunner-ec2-ubuntu-php85-xlarge': { type: 'ec2-ubuntu-php85', size: 'xlarge' },
          }),
        }),
      },
    });
  });

  test('webhook は実行の開始と状態の確認だけでき、実行履歴は読めない', () => {
    const template = synth();
    const [webhookRole] = Object.keys(template.findResources('AWS::IAM::Role')).filter((id) => id.includes('WebhookFunction'));
    const [policy] = Object.values(
      template.findResources('AWS::IAM::Policy', { Properties: { Roles: [{ Ref: webhookRole }] } }),
    );
    const actions = policy.Properties.PolicyDocument.Statement.flatMap((s: { Action: string | string[] }) => s.Action);
    expect(actions).toEqual(expect.arrayContaining(['states:StartExecution', 'states:DescribeExecution']));
    expect(actions).not.toContain('states:GetExecutionHistory');
  });

  test('GitHub App の secret は appId / privateKey を空で作り、webhook secret は別の secret に生成する', () => {
    const template = synth();
    // この初期値を変えると、次の deploy で CloudFormation が secret を書き換え、入れた秘密鍵が消える
    template.hasResourceProperties('AWS::SecretsManager::Secret', {
      Name: 'TestRunner-github-app',
      SecretString: JSON.stringify({ appId: '', privateKey: '' }),
    });
    template.hasResourceProperties('AWS::SecretsManager::Secret', {
      Name: 'TestRunner-github-webhook',
      GenerateSecretString: { ExcludePunctuation: true, PasswordLength: 40 },
    });
  });

  test('秘密鍵の secret は runner Lambda だけが読み、webhook Lambda は webhook secret だけ読む', () => {
    const template = synth();
    const secrets = template.findResources('AWS::SecretsManager::Secret');
    const secretId = (name: string) => Object.keys(secrets).find((id) => secrets[id].Properties.Name === name);
    const readers = (name: string) =>
      Object.values(template.findResources('AWS::IAM::Policy'))
        .filter((policy) =>
          policy.Properties.PolicyDocument.Statement.some(
            (s: { Action: string | string[]; Resource: unknown }) =>
              [s.Action].flat().includes('secretsmanager:GetSecretValue') && JSON.stringify(s.Resource) === JSON.stringify({ Ref: secretId(name) }),
          ),
        )
        .flatMap((policy) => policy.Properties.Roles.map((r: { Ref: string }) => r.Ref));
    expect(readers('TestRunner-github-app')).toEqual([expect.stringContaining('RunnerFunction')]);
    expect(readers('TestRunner-github-webhook')).toEqual([expect.stringContaining('WebhookFunction')]);
  });

  test('JIT config を取得してから runner を起動し、どこで失敗しても secret と runner の登録を消す', () => {
    const states = attemptStates(synth());
    expect(states.CreateJitConfig).toMatchObject({
      Next: 'JobStillQueued',
      ResultPath: '$.jit',
      Parameters: { action: 'createJitConfig', 'request.$': '$', connectTimeoutSeconds: 420 },
    });

    const cleanUp = [{ ErrorEquals: ['States.ALL'], ResultPath: '$.error', Next: 'DeleteRunner' }];
    expect(states.Launch.Catch).toEqual(cleanUp);
    // JIT config の取得中に失敗しても、登録が残っていれば名前で消す
    expect(states.CreateJitConfig.Catch).toEqual(cleanUp);
    // secret の ID (あれば) と runner 名を Lambda が読めるよう、実行の状態をそのまま渡す
    expect(states.DeleteRunner).toMatchObject({ Next: 'AfterCleanUp', ResultPath: '$.cleanup', Parameters: { action: 'deleteRunner', 'request.$': '$' } });

    // 渡した起動処理をそのまま動かす
    expect(states.Launch.Branches[0].StartAt).toBe('StartRunner');
  });

  test('ジョブがどの runner にも取られずに終わっていれば runner を起動しない', () => {
    const states = attemptStates(synth());
    expect(states.JobStillQueued).toEqual({
      Type: 'Choice',
      Choices: [{ Variable: '$.jit.skipped', IsPresent: true, Next: 'JobAlreadyTaken' }],
      Default: 'Launch',
    });
    expect(states.JobAlreadyTaken.Type).toBe('Succeed');
  });

  test('片付けの直前に接続した (またはジョブを終えた) runner は起動できたとみなし、launch template の無い AMI は起動し直さない', () => {
    const states = attemptStates(synth());
    expect(states.AfterCleanUp).toEqual({
      Type: 'Choice',
      Choices: [
        {
          Or: [
            { Variable: '$.cleanup.status', StringEquals: 'connected' },
            { Variable: '$.cleanup.status', StringEquals: 'gone' },
          ],
          Next: 'RunnerConnectedLate',
        },
        { Variable: '$.error.Error', StringEquals: 'UnknownProvider', Next: 'NotLaunched' },
      ],
      Default: 'AttemptFailed',
    });
    expect(states.RunnerConnectedLate.Type).toBe('Succeed');
    // 元のエラーのまま失敗させる
    expect(states.NotLaunched).toEqual({ Type: 'Fail', ErrorPath: '$.error.Error', CausePath: '$.error.Cause' });
    expect(states.AttemptFailed).toEqual({ Type: 'Fail', Error: 'LaunchFailed' });
  });

  test('起動したら runner が GitHub に接続するまで待ち、期限までに来なければ片付ける', () => {
    const states = attemptStates(synth());
    expect(states.Launch.Next).toBe('WaitForRunner');
    expect(states.WaitForRunner).toMatchObject({ Seconds: 15, Next: 'GetRunnerStatus' });
    expect(states.GetRunnerStatus).toMatchObject({
      // runner ID は repository ごとに振られるので、ジョブの repository も渡す
      Parameters: { action: 'runnerStatus', 'runnerId.$': '$.jit.runnerId', request: { 'repo.$': '$.repo' } },
      TimeoutSeconds: 20,
      // 状態を確かめられなくても片付けず、期限まで待ち続ける
      Catch: [{ ErrorEquals: ['States.ALL'], ResultPath: '$.runner', Next: 'RunnerConnected' }],
      Next: 'RunnerConnected',
    });
    expect(states.RunnerConnected).toEqual({
      Type: 'Choice',
      Choices: [
        {
          And: [
            { Variable: '$.runner.status', IsPresent: true },
            { Not: { Variable: '$.runner.status', StringEquals: 'offline' } },
          ],
          Next: 'DeleteUsedJitSecret',
        },
        // 回数ではなく時刻で打ち切る (GitHub の応答が遅くても実行全体のタイムアウトを超えない)
        { Variable: '$$.State.EnteredTime', TimestampGreaterThanEqualsPath: '$.jit.deadline', Next: 'RunnerTimedOut' },
      ],
      Default: 'WaitForRunner',
    });
    expect(states.RunnerTimedOut).toMatchObject({ ResultPath: '$.error', Next: 'DeleteRunner' });
    expect(states.DeleteUsedJitSecret).toMatchObject({
      Parameters: { action: 'deleteJitSecret', 'secretId.$': '$.jit.secretId' },
      Next: 'RunnerStarted',
    });
  });

  test('片付けたあとは、新しい runner 登録で 1 回だけ起動し直す', () => {
    const { States } = definitionOf(synth());
    expect(States.Attempt).toMatchObject({
      Type: 'Parallel',
      Retry: [{ ErrorEquals: ['LaunchFailed'], MaxAttempts: 1, IntervalSeconds: 5 }],
      Catch: [{ ErrorEquals: ['LaunchFailed'], Next: 'LaunchFailed' }],
    });
    expect(States.Attempt.Branches[0].StartAt).toBe('CreateJitConfig');
  });

  test('共通部分には RunnerProvider=shared のタグを付ける', () => {
    synth().hasResourceProperties('AWS::StepFunctions::StateMachine', {
      Tags: [{ Key: 'TestRunner-RunnerProvider', Value: 'shared' }],
    });
  });
});
