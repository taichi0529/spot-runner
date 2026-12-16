import { DeleteSnapshotCommand, DeregisterImageCommand, EC2Client, paginateDescribeImages, type DeregisterImageCommandOutput } from '@aws-sdk/client-ec2';
import { GetParameterCommand, ParameterNotFound, SSMClient } from '@aws-sdk/client-ssm';

/** ec2 の runner の AMI */
export interface RunnerImage {
  readonly id: string;
  /** 作られた時刻 (ISO 8601) */
  readonly createdAt: string;
}

export interface ImageCleanupDeps {
  /** AMI の名前 (config の ec2Images) ごとの、launch template が今使う AMI (SSM パラメータの値)。パラメータが無ければ undefined */
  readonly currentImageId: (os: string) => Promise<string | undefined>;
  /** AMI の名前のタグが付いた、使える状態の AMI */
  readonly listImages: (os: string) => Promise<RunnerImage[]>;
  /** AMI とそのスナップショットを消す (deregisterImage) */
  readonly deregisterImage: (id: string) => Promise<void>;
}

/**
 * 新しい順にいくつ残すか。パラメータの AMI はこれと別に必ず残す (ふつうはパラメータの AMI が一番新しいので、1 つ前の AMI まで戻せる)。
 * 動いている instance の AMI を消しても instance には影響しない (AMI もスナップショットも)
 */
export const KEEP_IMAGES = 2;

/** AMI の名前ごとに、パラメータの AMI と新しい KEEP_IMAGES 個を残して、ほかの AMI を消す */
export function createImageCleanup(oses: readonly string[], deps: ImageCleanupDeps) {
  return async (): Promise<{ deregistered: string[] }> => {
    const deregistered: string[] = [];
    for (const os of oses) {
      // パラメータを読めなければ何も消さない (使っている AMI を消さないように)
      const current = await deps.currentImageId(os);
      const images = [...(await deps.listImages(os))].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const keep = new Set([...(current ? [current] : []), ...images.slice(0, KEEP_IMAGES).map((i) => i.id)]);
      for (const image of images.filter((i) => !keep.has(i.id))) {
        await deps.deregisterImage(image.id);
        deregistered.push(image.id);
      }
    }
    console.log(JSON.stringify({ action: 'cleanUpImages', deregistered }));
    return { deregistered };
  };
}

/** EC2 の client の send (テストで差し替える) */
export type Ec2Send = (command: DeregisterImageCommand | DeleteSnapshotCommand) => Promise<unknown>;

/**
 * AMI とそのスナップショットを消す。もう消えている AMI (複数の AMI がほぼ同時にできると、2 回の呼び出しが同じ AMI を消し合う) では何もしない。
 * スナップショットを消せなくても DeregisterImage は成功を返し、AMI はもう一覧に出ないので次の回では消せない。
 * その場でスナップショットを消し直し、それでも消せなければ失敗にする (アラームで気づけるように)
 */
export async function deregisterImage(send: Ec2Send, id: string): Promise<void> {
  let output: DeregisterImageCommandOutput;
  try {
    output = (await send(new DeregisterImageCommand({ ImageId: id, DeleteAssociatedSnapshots: true }))) as DeregisterImageCommandOutput;
  } catch (error) {
    if (/^InvalidAMIID\.(NotFound|Unavailable)$/.test((error as Error | undefined)?.name ?? '')) return;
    throw error;
  }
  // skipped はほかの AMI も使っているスナップショット (消さないのが正しい)
  const failed = (output.DeleteSnapshotResults ?? []).filter((r) => r.ReturnCode !== 'success' && r.ReturnCode !== 'skipped');
  // AMI はもう消えているので、全部消し直してから、消せなかったものをまとめて失敗にする (ID はログに残す)
  const errors: string[] = [];
  for (const { SnapshotId, ReturnCode } of failed) {
    try {
      await send(new DeleteSnapshotCommand({ SnapshotId }));
    } catch (error) {
      if ((error as Error | undefined)?.name === 'InvalidSnapshot.NotFound') continue;
      errors.push(`${SnapshotId} (${ReturnCode}): ${(error as Error).message}`);
    }
  }
  if (errors.length > 0) {
    throw new Error(`Could not delete the snapshots of AMI ${id}: ${errors.join(', ')}`);
  }
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Environment variable ${name} is not set`);
  }
  return value;
}

const ec2 = new EC2Client({});
const ssm = new SSMClient({});

function createDefaultCleanup() {
  const tagKey = requiredEnv('IMAGE_TAG_KEY');
  const parameters = JSON.parse(requiredEnv('IMAGE_PARAMETERS')) as Record<string, string>;
  return createImageCleanup(Object.keys(parameters), {
    currentImageId: async (os) => {
      try {
        const { Parameter } = await ssm.send(new GetParameterCommand({ Name: parameters[os] }));
        return Parameter?.Value;
      } catch (error) {
        // まだ一度も AMI ができていない
        if (error instanceof ParameterNotFound || (error as Error | undefined)?.name === 'ParameterNotFound') {
          return undefined;
        }
        throw error;
      }
    },
    listImages: async (os) => {
      const images: RunnerImage[] = [];
      const pages = paginateDescribeImages(
        { client: ec2 },
        {
          Owners: ['self'],
          Filters: [
            { Name: `tag:${tagKey}`, Values: [os] },
            { Name: 'state', Values: ['available'] },
          ],
        },
      );
      for await (const { Images = [] } of pages) {
        images.push(...Images.flatMap((i) => (i.ImageId && i.CreationDate ? [{ id: i.ImageId, createdAt: i.CreationDate }] : [])));
      }
      return images;
    },
    // send の型は command ごとの overload なので、union のままでは渡せない
    deregisterImage: (id) => deregisterImage((command) => (command instanceof DeregisterImageCommand ? ec2.send(command) : ec2.send(command)), id),
  });
}

// 環境変数の確認は最初の呼び出しまで遅らせる (テストでこのモジュールを読み込めるように)
let defaultCleanup: ReturnType<typeof createImageCleanup> | undefined;
export const handler = (event: { resources?: string[]; detail?: unknown }) => {
  // AMI ができたとき (AVAILABLE) と、作るのに失敗したとき (FAILED) に呼ばれる。失敗したときも片付けは害が無いので同じことをする
  console.log(JSON.stringify({ action: 'imageStateChange', resources: event.resources, detail: event.detail }));
  return (defaultCleanup ??= createDefaultCleanup())();
};
