import { DeleteSnapshotCommand, DeregisterImageCommand } from '@aws-sdk/client-ec2';
import { createImageCleanup, deregisterImage, KEEP_IMAGES, type RunnerImage } from '../lambda/image-cleanup';

function setup(current: Record<string, string | undefined>, images: Record<string, RunnerImage[]>) {
  const deps = {
    currentImageId: jest.fn(async (os: string) => current[os]),
    listImages: jest.fn(async (os: string) => images[os] ?? []),
    deregisterImage: jest.fn(async () => undefined),
  };
  return { deps, cleanUp: createImageCleanup(['ubuntu', 'al2023'], deps) };
}

const image = (id: string, day: number): RunnerImage => ({ id, createdAt: `2026-10-${String(day).padStart(2, '0')}T00:00:00.000Z` });

describe('image-cleanup', () => {
  test(`AMI の名前ごとに新しい ${KEEP_IMAGES} 個を残して、古い AMI を消す`, async () => {
    const { deps, cleanUp } = setup(
      { ubuntu: 'ami-u4', al2023: 'ami-a1' },
      {
        ubuntu: [image('ami-u1', 1), image('ami-u3', 15), image('ami-u4', 22), image('ami-u2', 8)],
        al2023: [image('ami-a1', 22)],
      },
    );
    await expect(cleanUp()).resolves.toEqual({ deregistered: ['ami-u2', 'ami-u1'] });
    expect(deps.deregisterImage).toHaveBeenCalledTimes(2);
  });

  test('パラメータの AMI (launch template が使うもの) は古くても消さない', async () => {
    const { cleanUp } = setup({ ubuntu: 'ami-old' }, { ubuntu: [image('ami-old', 1), image('ami-2', 8), image('ami-3', 15), image('ami-4', 22)] });
    await expect(cleanUp()).resolves.toEqual({ deregistered: ['ami-2'] });
  });

  test('パラメータがまだ無くても、新しい AMI は残す', async () => {
    const { cleanUp } = setup({}, { al2023: [image('ami-1', 1), image('ami-2', 8)] });
    await expect(cleanUp()).resolves.toEqual({ deregistered: [] });
  });

  test('パラメータを読めなければ何も消さずに失敗する', async () => {
    const { deps, cleanUp } = setup({}, { ubuntu: [image('ami-1', 1), image('ami-2', 8), image('ami-3', 15)] });
    deps.currentImageId.mockRejectedValueOnce(new Error('throttled'));
    await expect(cleanUp()).rejects.toThrow('throttled');
    expect(deps.deregisterImage).not.toHaveBeenCalled();
  });
});

describe('deregisterImage', () => {
  const result = (...codes: string[]) => ({ Return: true, DeleteSnapshotResults: codes.map((c, i) => ({ SnapshotId: `snap-${i + 1}`, ReturnCode: c })) });
  const fail = (name: string) => Object.assign(new Error(name), { name });

  test('AMI とスナップショットを消す', async () => {
    const send = jest.fn<Promise<unknown>, [DeregisterImageCommand | DeleteSnapshotCommand]>(async () => result('success'));
    await deregisterImage(send, 'ami-1');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0].input).toEqual({ ImageId: 'ami-1', DeleteAssociatedSnapshots: true });
  });

  test('ほかの AMI も使っているスナップショット (skipped) は消さない', async () => {
    const send = jest.fn<Promise<unknown>, [DeregisterImageCommand | DeleteSnapshotCommand]>(async () => result('skipped'));
    await deregisterImage(send, 'ami-1');
    expect(send).toHaveBeenCalledTimes(1);
  });

  test('もう消えている AMI では失敗しない (2 回の呼び出しが同じ AMI を消し合う)', async () => {
    const send = jest.fn<Promise<unknown>, [DeregisterImageCommand | DeleteSnapshotCommand]>(async () => {
      throw fail('InvalidAMIID.Unavailable');
    });
    await expect(deregisterImage(send, 'ami-1')).resolves.toBeUndefined();
  });

  test('スナップショットを消せなかったら、その場で消し直す (AMI はもう一覧に出ないので次の回では消せない)', async () => {
    const send = jest.fn<Promise<unknown>, [DeregisterImageCommand | DeleteSnapshotCommand]>(async (command) =>
      command instanceof DeregisterImageCommand ? result('success', 'internal-error') : {},
    );
    await deregisterImage(send, 'ami-1');
    // 消せた snap-1 は消し直さない
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toBeInstanceOf(DeleteSnapshotCommand);
    expect(send.mock.calls[1]?.[0].input).toEqual({ SnapshotId: 'snap-2' });
  });

  test('消し直しても消せなければ、全部やり直してからまとめて失敗する (もう消えていれば成功)', async () => {
    const denied = jest.fn<Promise<unknown>, [DeregisterImageCommand | DeleteSnapshotCommand]>(async (command) => {
      if (command instanceof DeregisterImageCommand) return result('missing-permissions', 'internal-error');
      throw fail('UnauthorizedOperation');
    });
    await expect(deregisterImage(denied, 'ami-1')).rejects.toThrow(/snap-1 .*snap-2 /);
    expect(denied).toHaveBeenCalledTimes(3);
    const gone = jest.fn<Promise<unknown>, [DeregisterImageCommand | DeleteSnapshotCommand]>(async (command) => {
      if (command instanceof DeregisterImageCommand) return result('client-error');
      throw fail('InvalidSnapshot.NotFound');
    });
    await expect(deregisterImage(gone, 'ami-1')).resolves.toBeUndefined();
  });

  test('ほかのエラーはそのまま失敗する', async () => {
    const send = jest.fn<Promise<unknown>, [DeregisterImageCommand | DeleteSnapshotCommand]>(async () => {
      throw fail('UnauthorizedOperation');
    });
    await expect(deregisterImage(send, 'ami-1')).rejects.toThrow('UnauthorizedOperation');
  });
});
