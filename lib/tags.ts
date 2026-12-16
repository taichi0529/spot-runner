import { Tags } from 'aws-cdk-lib';
import type { IConstruct } from 'constructs';
import type { Provider } from './config';

/** provider 固有ではない共通リソース (webhook / Step Functions など) */
export type RunnerProviderTagValue = Provider | 'shared';

/**
 * コスト配分タグ。実行時に起動するリソース (EC2 instance / EBS) にも
 * 同じキーと値を付けるため、文字列は必ず costTagsFor の結果から参照する。
 */
export interface CostTags {
  readonly project: { readonly key: string; readonly value: string };
  readonly runnerProviderKey: string;
}

/** `Project=<projectName>` と、provider ごとの `<projectName>-RunnerProvider` */
export function costTagsFor(projectName: string): CostTags {
  return {
    project: { key: 'Project', value: projectName },
    runnerProviderKey: `${projectName}-RunnerProvider`,
  };
}

/** 1 つの provider に付けるタグ。CDK のリソースにも実行時に起動するリソースにも同じものを付ける */
export interface RunnerProviderTag {
  readonly key: string;
  readonly value: RunnerProviderTagValue;
}

export function runnerProviderTag(costTags: CostTags, value: RunnerProviderTagValue): RunnerProviderTag {
  return { key: costTags.runnerProviderKey, value };
}

export function tagProject(scope: IConstruct, costTags: CostTags): void {
  Tags.of(scope).add(costTags.project.key, costTags.project.value);
}

export function tagRunnerProvider(scope: IConstruct, tag: RunnerProviderTag): void {
  Tags.of(scope).add(tag.key, tag.value);
}
