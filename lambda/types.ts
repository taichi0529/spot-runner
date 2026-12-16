import type { Provider, RunnerSize } from '../lib/config';

/** webhook Lambda が Step Functions に渡す入力 */
export interface RunnerRequest {
  readonly provider: Provider;
  /**
   * ジョブの repository の名前 (owner を付けない。登録先の一覧の表記)。runner はここに登録する。
   * repository を運ぶ前の版の webhook が始めた実行には無い (オーケストレーターが 1 つ目の repository を入れる)
   */
  readonly repo?: string;
  /** runner の AMI の名前。項目の名前は AMI が OS ごとだったころの os のまま (互換のためではない) */
  readonly os: string;
  /** runner のサイズ。無ければ large (サイズを送らない前の webhook が起動した実行) */
  readonly size?: RunnerSize;
  readonly jobId: number;
  readonly runId: number;
  readonly runAttempt: number;
  /** runner を登録するラベル。ジョブの runs-on と同じ `[self-hosted, <projectName>-<runner の種類>[-<サイズ>]]` */
  readonly labels: readonly string[];
  /** job と attempt ごとに一意。失敗時は名前で登録を探して削除する */
  readonly runnerName: string;
}

/**
 * CreateJitConfig の結果。launcher には JIT config そのものではなく、それを置いた secret の ID を渡す。
 * ジョブがどの runner にも取られないまま終わっていれば (キャンセル)、runner を登録せず { skipped: <ジョブの状態> } を返す
 */
export interface JitConfigRef {
  readonly runnerId: number;
  readonly secretId: string;
  /** この時刻 (ISO 8601) までに runner が GitHub に接続しなければ、片付けて起動し直す */
  readonly deadline: string;
}

/** runner が期限までに GitHub に接続しなかったときに、オーケストレーターが後片付けへ渡すエラー名 */
export const RUNNER_NOT_CONNECTED = 'RunnerNotConnected';

/**
 * runner の instance と root volume に付ける、ジョブの repository (`<owner>/<repo>`) のタグのキー。コスト配分タグにすると repository ごとに費用を分けて見られ、
 * spot-rerun と reaper はこれで instance の repository を知る
 */
export const REPOSITORY_TAG = 'GitHubRepository';
