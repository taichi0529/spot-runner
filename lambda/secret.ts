import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

/** Lambda の中で共有する client */
export const secretsManager = new SecretsManagerClient({});
// 呼び出しごとに Secrets Manager を叩かないよう、実行環境の中で短時間だけ使い回す。
// secret を更新したときは最長でこの時間だけ古い値が使われる
const TTL_MS = 5 * 60 * 1000;
const cache = new Map<string, { value: string; expiresAt: number }>();

export async function getSecretString(secretId: string): Promise<string> {
  const cached = cache.get(secretId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  const { SecretString } = await secretsManager.send(new GetSecretValueCommand({ SecretId: secretId }));
  const value = SecretString ?? '';
  cache.set(secretId, { value, expiresAt: Date.now() + TTL_MS });
  return value;
}
