import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import type { Construct } from 'constructs';
import { DEFAULT_RUNNER_SIZE, type RunnerSize } from '../config';

export interface SizeChoiceProps {
  /** state の名前に入れる provider の名前 (`Choose<name>Size` / `Use<name>Size<サイズ>` / `Unknown<name>Size`) */
  readonly name: string;
  /** runs-on のラベルで選べるサイズ */
  readonly sizes: readonly RunnerSize[];
  /** サイズごとに resultPath に入れる値 */
  readonly result: (size: RunnerSize) => sfn.Result;
  readonly resultPath: string;
  readonly next: sfn.IChainable;
}

/** ジョブのサイズ (`$.size`) で分け、サイズごとの値を resultPath に入れて next に進む */
export function sizeChoice(scope: Construct, props: SizeChoiceProps): sfn.Choice {
  const choice = new sfn.Choice(scope, `Choose${props.name}Size`);
  for (const size of props.sizes) {
    const selected = sfn.Condition.and(sfn.Condition.isPresent('$.size'), sfn.Condition.stringEquals('$.size', size));
    choice.when(
      // サイズを送らない前の webhook (deploy の途中やロールバック) のジョブは large で起動する
      size === DEFAULT_RUNNER_SIZE ? sfn.Condition.or(sfn.Condition.isNotPresent('$.size'), selected) : selected,
      new sfn.Pass(scope, `Use${props.name}Size${size.toUpperCase()}`, {
        result: props.result(size),
        resultPath: props.resultPath,
      }).next(props.next),
    );
  }
  return choice.otherwise(new sfn.Fail(scope, `Unknown${props.name}Size`, { error: 'UnknownProvider', cause: 'Unknown size' }));
}
