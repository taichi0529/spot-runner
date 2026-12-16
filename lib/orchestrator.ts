import { Aws, CfnOutput, Duration, RemovalPolicy, SecretValue } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import { Construct } from 'constructs';
import { githubTargetEnvironment } from '../lambda/github-target';
import { RUNNER_NOT_CONNECTED } from '../lambda/types';
import { resolveGitHubTargets, type GitHubConfig, type RunnerSize, type RunnerType } from './config';
import { createNodeFunction } from './lambda-function';
import { tagRunnerProvider, type CostTags, type RunnerProviderTag } from './tags';

export interface OrchestratorProps {
  readonly github: GitHubConfig;
  readonly projectName: string;
  /** 有効な runner の種類 (AMI ごと)。種類ごとに runs-on のラベル (`<projectName>-<種類>`) を作る */
  readonly runnerTypes: readonly RunnerType[];
  /** runs-on のラベルで選べる runner のサイズ */
  readonly sizes: readonly RunnerSize[];
  /**
   * runner の起動処理。入力は RunnerRequest に `jit` (`runnerId` / `secretId`) を足したもの。
   * JIT config は `secretId` の secret に入っている。runner は起動時にそれを読み、すぐ消す (grantJitConfigRead)。
   * 起動を頼めたら成功で終わればよい。runner が GitHub に接続するまではオーケストレーターが待つ。
   * 失敗すると登録済みの runner を削除して起動をやり直す。
   * 実行全体のタイムアウト (30 分) は Catch で受けられないため、待ち合わせる処理には state ごとのタイムアウトを付けること
   */
  readonly launcher: sfn.IChainable;
  readonly runnerProviderTag: RunnerProviderTag;
  /** 実行時に作る JIT config の secret に付けるコスト配分タグ */
  readonly costTags: CostTags;
}

/** JIT config を一時的に置く secret の名前の接頭辞 */
export function jitSecretPrefix(projectName: string): string {
  return `${projectName}/jit/`;
}

/** JIT config の secret の ARN (名前の後ろに Secrets Manager が付ける 6 文字も含めてワイルドカードにする) */
export function jitSecretArns(projectName: string): string {
  return `arn:${Aws.PARTITION}:secretsmanager:${Aws.REGION}:${Aws.ACCOUNT_ID}:secret:${jitSecretPrefix(projectName)}*`;
}

/**
 * runner (EC2 instance) に、JIT config を読んで消す権限を付ける。
 * secret の名前は実行ごとに変わるため接頭辞で許可する。この権限を付けた runner は互いの secret も読めるが、
 * 名前に 128 bit の乱数が入り、runner は一覧を取れない。secret も runner の接続後すぐに消える
 */
export function grantJitConfigRead(grantee: iam.IGrantable, projectName: string): void {
  iam.Grant.addToPrincipal({
    grantee,
    actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DeleteSecret'],
    resourceArns: [jitSecretArns(projectName)],
  });
}

/** runner が GitHub に接続するのを待つ間隔と期限。2 回目の起動と後片付けまで含めて実行全体のタイムアウト (30 分) に収める */
const RUNNER_POLL_INTERVAL = Duration.seconds(15);
const RUNNER_CONNECT_TIMEOUT = Duration.minutes(7);
/** 起動して接続を待つまでを何回試すか */
const LAUNCH_ATTEMPTS = 2;
/**
 * webhook Lambda のラベルと repository の一覧 (GITHUB_REPOS) の環境変数に使ってよい大きさ。Lambda の環境変数の上限 (合計 4 KB) から、
 * ほかの変数 (secret と state machine の ARN、GitHub の owner と 1 つ目の repository など。deploy まで長さが決まらない) の分を 1 KB 残す
 */
const WEBHOOK_LABELS_MAX_BYTES = 4096 - 1024;
/** 片付けたあと起動し直しても無駄な失敗 (ジョブの AMI かサイズの起動処理が無い) */
const PERMANENT_ERROR = 'UnknownProvider';

/**
 * runner を起動する API (CreateFleet) の ClientToken。応答が届かずに SDK が再試行しても二重に起動しない。
 * token はアカウントとリージョンで共通で、runner ID は repository ごとに振られる (別のスタックや、付け替えた repository の runner ID と重なる) ので、
 * 実行の ID (state machine の ARN を含む) と runner ID から作る。redrive では同じ token になる。
 * ハッシュで 40 文字にし、64 文字の上限に収める
 */
export function launchClientToken(suffix: string): string {
  const execution = sfn.JsonPath.format('{}/{}', sfn.JsonPath.executionId, sfn.JsonPath.stringAt('$.jit.runnerId'));
  return sfn.JsonPath.format(`{}-${suffix}`, sfn.JsonPath.hash(execution, 'SHA-1'));
}

/**
 * 入力に repository ($.repo) が無ければ 1 つ目の repository を入れてから next に進む state machine の入り口。
 * repository を運ぶ前の版が始めた実行 (deploy の途中) には無い。そのころの登録先は 1 つ目と同じ
 */
export function withFirstRepository(scope: Construct, firstRepo: string, next: sfn.IChainable): sfn.Choice {
  return new sfn.Choice(scope, 'HasRepository')
    .when(
      sfn.Condition.isNotPresent('$.repo'),
      new sfn.Pass(scope, 'UseFirstRepository', { result: sfn.Result.fromString(firstRepo), resultPath: '$.repo' }).next(next),
    )
    .otherwise(next);
}

/** runs-on に書くラベル。`[self-hosted, <projectName>-<runner の種類>[-<サイズ>]]` で振り分ける */
export function runnerLabel(projectName: string, type: RunnerType, size?: RunnerSize): string {
  return size === undefined ? `${projectName}-${type}` : `${projectName}-${type}-${size}`;
}

/**
 * runner の自前オーケストレーター。
 * GitHub App の webhook (workflow_job queued) を Lambda で受け、Step Functions で JIT config を取得して runner を起動する。
 */
export class Orchestrator extends Construct {
  readonly appSecret: secretsmanager.Secret;
  readonly webhookSecret: secretsmanager.Secret;
  readonly stateMachine: sfn.StateMachine;
  readonly webhookUrl: lambda.FunctionUrl;
  readonly webhookFunction: lambda.IFunction;

  constructor(scope: Construct, id: string, props: OrchestratorProps) {
    super(scope, id);
    tagRunnerProvider(this, props.runnerProviderTag);

    const { github, projectName } = props;

    // 秘密鍵 (repository の Administration 権限を持つ) は runner Lambda だけが読む。
    // appId と privateKey は GitHub App を作ってから利用者が入れる。CloudFormation はこの初期値が変わらない限り値を書き換えない
    this.appSecret = new secretsmanager.Secret(this, 'GitHubApp', {
      secretName: `${projectName}-github-app`,
      description: `GitHub App for ${projectName} (appId / privateKey)`,
      secretStringValue: SecretValue.unsafePlainText(JSON.stringify({ appId: '', privateKey: '' })),
      removalPolicy: RemovalPolicy.DESTROY,
    });
    // webhook の署名の検証に使う値。誰でも呼べる webhook Lambda にはこちらだけ読ませる
    this.webhookSecret = new secretsmanager.Secret(this, 'WebhookSecret', {
      secretName: `${projectName}-github-webhook`,
      description: `Webhook secret of the GitHub App for ${projectName}`,
      generateSecretString: { excludePunctuation: true, passwordLength: 40 },
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const githubTargets = resolveGitHubTargets(github);
    const githubEnvironment = githubTargetEnvironment(githubTargets);

    const runnerFunction = createNodeFunction(this, 'RunnerFunction', {
      entry: 'runner',
      environment: {
        ...githubEnvironment,
        SECRET_ID: this.appSecret.secretArn,
        JIT_SECRET_PREFIX: jitSecretPrefix(projectName),
        JIT_SECRET_TAGS: JSON.stringify({ [props.costTags.project.key]: props.costTags.project.value }),
        // 値はジョブの provider (ec2)
        JIT_SECRET_PROVIDER_TAG_KEY: props.costTags.runnerProviderKey,
      },
      timeout: Duration.seconds(30),
    });
    this.appSecret.grantRead(runnerFunction);
    // JIT config は実行履歴や CreateFleet の引数に残さないよう secret に置き、ID だけを渡す
    runnerFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['secretsmanager:CreateSecret', 'secretsmanager:DeleteSecret', 'secretsmanager:TagResource'],
        resources: [jitSecretArns(projectName)],
      }),
    );
    // ID が分からない secret (作った直後に Lambda が失敗したもの) を runner 名で探す。ListSecrets は resource を絞れない
    runnerFunction.addToRolePolicy(new iam.PolicyStatement({ actions: ['secretsmanager:ListSecrets'], resources: ['*'] }));

    // JIT config の secret と runner の登録を消す。JIT config の取得中に失敗した (ID が分からない) 場合も名前で探して消す
    const deleteRunner = new tasks.LambdaInvoke(this, 'DeleteRunner', {
      lambdaFunction: runnerFunction,
      payload: sfn.TaskInput.fromObject({ action: 'deleteRunner', request: sfn.JsonPath.entirePayload }),
      payloadResponseOnly: true,
      resultPath: '$.cleanup',
    }).addRetry({ maxAttempts: 3, interval: Duration.seconds(5) });
    // runner が接続したら、もう要らない JIT config の secret を消して終わる
    const runnerStarted = new tasks.LambdaInvoke(this, 'DeleteUsedJitSecret', {
      lambdaFunction: runnerFunction,
      payload: sfn.TaskInput.fromObject({ action: 'deleteJitSecret', secretId: sfn.JsonPath.stringAt('$.jit.secretId') }),
      payloadResponseOnly: true,
      resultPath: sfn.JsonPath.DISCARD,
    })
      .addRetry({ maxAttempts: 2, interval: Duration.seconds(5) })
      // 消せなくても runner は動いている。残った secret は名前で探す後片付けで消す
      .addCatch(new sfn.Succeed(this, 'RunnerStartedWithSecret'), { resultPath: sfn.JsonPath.DISCARD })
      .next(new sfn.Succeed(this, 'RunnerStarted'));
    const cleanUp = deleteRunner.next(
      new sfn.Choice(this, 'AfterCleanUp')
        // 片付けの直前に runner が接続していた (connected)、またはジョブを終えて登録が消えていた (gone)。起動し直さない
        .when(
          sfn.Condition.or(sfn.Condition.stringEquals('$.cleanup.status', 'connected'), sfn.Condition.stringEquals('$.cleanup.status', 'gone')),
          new sfn.Succeed(this, 'RunnerConnectedLate'),
        )
        // 起動し直しても無駄な失敗は、元のエラーのまま失敗させる (どちらの Fail にも Cause を付けてある)
        .when(
          sfn.Condition.stringEquals('$.error.Error', PERMANENT_ERROR),
          new sfn.Fail(this, 'NotLaunched', { errorPath: '$.error.Error', causePath: '$.error.Cause' }),
        )
        .otherwise(new sfn.Fail(this, 'AttemptFailed', { error: 'LaunchFailed' })),
    );

    // 再試行で同じ名前の runner が既に登録されていても、runner Lambda が消して作り直す
    const createJitConfig = new tasks.LambdaInvoke(this, 'CreateJitConfig', {
      lambdaFunction: runnerFunction,
      payload: sfn.TaskInput.fromObject({
        action: 'createJitConfig',
        request: sfn.JsonPath.entirePayload,
        connectTimeoutSeconds: RUNNER_CONNECT_TIMEOUT.toSeconds(),
      }),
      payloadResponseOnly: true,
      resultPath: '$.jit',
    })
      .addRetry({ maxAttempts: 2, interval: Duration.seconds(5) })
      .addCatch(cleanUp, { resultPath: '$.error' });
    // ジョブがどの runner にも取られないまま終わっている (キャンセルされた) なら、runner を起動しない
    const jobStillQueued = new sfn.Choice(this, 'JobStillQueued').when(
      sfn.Condition.isPresent('$.jit.skipped'),
      new sfn.Succeed(this, 'JobAlreadyTaken'),
    );

    // Parallel で包み、起動処理のどの失敗も 1 か所の Catch で受けて runner の登録を消す
    const launch = new sfn.Parallel(this, 'Launch', { resultPath: sfn.JsonPath.DISCARD })
      .branch(props.launcher)
      .addCatch(cleanUp, { resultPath: '$.error' });

    // 起動を頼めても、容量の回収・起動直後の異常終了で runner が来ないことがある。
    // runner が GitHub に接続する (ジョブを取って終わり、登録が消えた場合も含む) まで待ち、期限までに来なければ片付けてやり直す
    const waitForRunner = new sfn.Wait(this, 'WaitForRunner', { time: sfn.WaitTime.duration(RUNNER_POLL_INTERVAL) });
    const runnerConnected = new sfn.Choice(this, 'RunnerConnected')
      .when(
        sfn.Condition.and(sfn.Condition.isPresent('$.runner.status'), sfn.Condition.not(sfn.Condition.stringEquals('$.runner.status', 'offline'))),
        runnerStarted,
      )
      .when(
        sfn.Condition.timestampGreaterThanEqualsJsonPath('$$.State.EnteredTime', '$.jit.deadline'),
        new sfn.Pass(this, 'RunnerTimedOut', {
          parameters: { Error: RUNNER_NOT_CONNECTED, Cause: 'The runner did not connect to GitHub before the deadline' },
          resultPath: '$.error',
        }).next(cleanUp),
      )
      .otherwise(waitForRunner);
    const getRunnerStatus = new tasks.LambdaInvoke(this, 'GetRunnerStatus', {
      lambdaFunction: runnerFunction,
      // runner ID は repository ごとに振られるので、ジョブの repository も渡す
      payload: sfn.TaskInput.fromObject({
        action: 'runnerStatus',
        runnerId: sfn.JsonPath.numberAt('$.jit.runnerId'),
        request: { repo: sfn.JsonPath.stringAt('$.repo') },
      }),
      payloadResponseOnly: true,
      resultSelector: { 'status.$': '$.status' },
      resultPath: '$.runner',
      taskTimeout: sfn.Timeout.duration(Duration.seconds(20)),
    })
      .addRetry({ maxAttempts: 1, interval: Duration.seconds(2) })
      // 状態を確かめられないだけで runner は動いているかもしれない。片付けずに期限まで待ち続ける
      .addCatch(runnerConnected, { resultPath: '$.runner' });
    waitForRunner.next(getRunnerStatus).next(runnerConnected);

    const attempt = new sfn.Parallel(this, 'Attempt', { resultPath: sfn.JsonPath.DISCARD })
      .branch(createJitConfig.next(jobStillQueued.otherwise(launch.next(waitForRunner))))
      // 片付けを済ませてから失敗するので、そのままもう一度起動してよい (新しい runner 登録と secret で始め直す)
      .addRetry({ errors: ['LaunchFailed'], maxAttempts: LAUNCH_ATTEMPTS - 1, interval: Duration.seconds(5) })
      // UnknownProvider などは受けず、元のエラーのまま実行を失敗させる
      .addCatch(new sfn.Fail(this, 'LaunchFailed', { error: 'LaunchFailed' }), { errors: ['LaunchFailed'] });

    this.stateMachine = new sfn.StateMachine(this, 'StateMachine', {
      // ジョブの repository ($.repo) は、runner の登録先と instance のタグに使う。repository を運ぶ前の版の webhook が始めた実行には無い
      definitionBody: sfn.DefinitionBody.fromChainable(withFirstRepository(this, githubTargets.repos[0], attempt)),
      timeout: Duration.minutes(30),
    });

    const types = props.runnerTypes;
    // サイズを付けないラベル (large) は、サイズを足す前と同じ形のまま渡す。webhook の code と環境変数は別々に更新されるので、
    // 形を変えるとその間はどちらの組み合わせでもジョブを無視してしまう (GitHub は 200 を返した配信を再送しない)
    const labels = Object.fromEntries(types.map((t) => [runnerLabel(projectName, t).toLowerCase(), t]));
    const sizedLabels = Object.fromEntries(
      types.flatMap((type) => props.sizes.map((size) => [runnerLabel(projectName, type, size).toLowerCase(), { type, size }])),
    );
    const labelVariables = { RUNNER_LABELS: JSON.stringify(labels), RUNNER_SIZED_LABELS: JSON.stringify(sizedLabels) };
    // 登録先の repository の一覧 (2 つ以上のときだけある GITHUB_REPOS) も、長さが config で変わるので一緒に数える
    const { GITHUB_REPOS } = githubEnvironment;
    const sizedVariables = { ...labelVariables, ...(GITHUB_REPOS === undefined ? {} : { GITHUB_REPOS }) };
    const sizedBytes = Object.entries(sizedVariables).reduce((sum, [key, value]) => sum + key.length + Buffer.byteLength(value, 'utf8'), 0);
    // Lambda の環境変数は合計 4 KB まで。超えると deploy の途中 (AMI を作った後) で失敗するので synth で止める
    if (sizedBytes > WEBHOOK_LABELS_MAX_BYTES) {
      throw new Error(
        `The runs-on labels and github.repos are too many for the webhook Lambda (${sizedBytes} bytes of environment variables, at most ${WEBHOOK_LABELS_MAX_BYTES}). ` +
          'Use fewer ec2Images, sizes or github.repos, or shorter names',
      );
    }
    const webhookFunction = createNodeFunction(this, 'WebhookFunction', {
      entry: 'webhook',
      environment: {
        ...githubEnvironment,
        WEBHOOK_SECRET_ID: this.webhookSecret.secretArn,
        STATE_MACHINE_ARN: this.stateMachine.stateMachineArn,
        RUNNER_NAME_PREFIX: projectName,
        ...labelVariables,
      },
      // GitHub は 10 秒で webhook の配信を打ち切る
      timeout: Duration.seconds(10),
    });
    this.webhookFunction = webhookFunction;
    this.webhookSecret.grantRead(webhookFunction);
    this.stateMachine.grantStartExecution(webhookFunction);
    // 終わった実行の状態を見て、失敗していれば起動し直す。実行履歴 (secret の ID や runner 名を含む) は要らないので grantRead は使わない
    this.stateMachine.grantExecution(webhookFunction, 'states:DescribeExecution');

    // GitHub から呼ぶため IAM 認証は付けられない。代わりに handler で X-Hub-Signature-256 を検証する
    this.webhookUrl = webhookFunction.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });

    new CfnOutput(this, 'WebhookUrl', { value: this.webhookUrl.url, description: 'Webhook URL for the GitHub App' });
    new CfnOutput(this, 'SecretName', { value: this.appSecret.secretName, description: 'Secret to store the App ID and private key of the GitHub App in' });
    new CfnOutput(this, 'WebhookSecretName', { value: this.webhookSecret.secretName, description: 'Webhook secret of the GitHub App' });
  }

}
