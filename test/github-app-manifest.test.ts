import { buildManifest, manifestFormHtml, newAppUrl, storedApp } from '../scripts/github-app-manifest';

describe('buildManifest', () => {
  const options = {
    owner: 'my-org',
    repo: 'my-repo',
    projectName: 'TestRunner',
    webhookUrl: 'https://example.lambda-url.ap-northeast-1.on.aws/',
    redirectUrl: 'http://127.0.0.1:5000/callback',
  };

  test('runner の登録・workflow_job の受信・失敗したジョブの再実行に要る権限だけを持つ private な App にする', () => {
    expect(buildManifest(options)).toEqual({
      name: 'TestRunner-my-repo',
      url: 'https://github.com/my-org/my-repo',
      hook_attributes: { url: options.webhookUrl, active: true },
      redirect_url: options.redirectUrl,
      public: false,
      default_permissions: { administration: 'write', actions: 'write', metadata: 'read' },
      default_events: ['workflow_job'],
    });
  });

  test('名前は 34 文字に切り、末尾のハイフンを落とす', () => {
    const { name } = buildManifest({ ...options, projectName: 'A'.repeat(33), repo: 'x' });
    expect(name).toBe('A'.repeat(33));
  });
});

describe('newAppUrl', () => {
  test('個人アカウントと organization で作成画面の URL を変える', () => {
    expect(newAppUrl('my-org', 'User', 's')).toBe('https://github.com/settings/apps/new?state=s');
    expect(newAppUrl('my-org', 'Organization', 's')).toBe('https://github.com/organizations/my-org/settings/apps/new?state=s');
  });
});

describe('manifestFormHtml', () => {
  test('manifest の JSON を属性値としてエスケープする', () => {
    const html = manifestFormHtml('https://github.com/settings/apps/new?state=s', { name: '"><script>' });
    expect(html).not.toContain('"><script>');
    const value = /name="manifest" value="([^"]*)"/.exec(html)?.[1] ?? '';
    const decoded = value.replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)));
    expect(JSON.parse(decoded)).toEqual({ name: '"><script>' });
  });
});

describe('storedApp', () => {
  test('CDK が作った空の値なら、まだ App が無い', () => {
    expect(storedApp('{"appId":"","privateKey":""}')).toBeUndefined();
  });

  test('App ID と秘密鍵が入っていれば、それを返す', () => {
    expect(storedApp('{"appId":"1","privateKey":"k"}')).toEqual({ appId: '1', privateKey: 'k' });
  });

  test.each([
    ['片方だけ入っている', '{"appId":"1","privateKey":""}'],
    ['JSON でない', 'not json'],
    ['キーが無い', '{}'],
  ])('%s なら App を作り直さずに止める', (_, value) => {
    expect(() => storedApp(value)).toThrow();
  });
});
