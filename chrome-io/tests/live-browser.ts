import assert from 'node:assert/strict';
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { startFixture } from './fixtures/browser.js';

test('Chrome IO', async t => {
  const profile = process.env.CHROME_IO_TEST_PROFILE;
  assert.ok(profile && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(profile),
    'CHROME_IO_TEST_PROFILE에 테스트할 Chrome 프로필 UUID를 지정하세요.');
  // tsx가 브라우저로 전송할 함수에 Node 전용 보조 코드를 삽입하므로 실제 빌드 결과 사용
  const entry = new URL('../dist/session.js', import.meta.url);
  const { createSession }: typeof import('../src/session.js') = await import(entry.href);
  const { server, url, stylesheet, filename } = await startFixture();
  const session = createSession({ write() {}, emitAudio() {}, emitImage() {} });
  t.after(async () => {
    try { await session.close(); }
    finally {
      const closed = server[Symbol.asyncDispose]();
      server.closeAllConnections();
      await closed;
    }
  });
  const tab = await session.cua.createBrowserTab(profile, 'about:blank', { sessionName: 'Chrome IO 검사' });
  const pw = tab.playwright;
  const timeout = 8000;
  const button = pw.getByTestId('counter');
  const memo = pw.getByLabel('메모');
  const point = { x: 25, y: 25 };
  t.beforeEach(async () => { await tab.goto(url); });

  try {
    await t.test('로케이터 조합과 입력', async () => {
      const target = pw.getByRole('button', { name: '누르기' }).and(button);
      assert.equal(await target.count(), 1);
      await target.click({ timeout });
      assert.equal(await button.textContent({ timeout }), '눌림');
      await memo.fill('가나다', { timeout });
      assert.equal(await memo.evaluate(el => (el as HTMLInputElement).value), '가나다');
    });

    await t.test('프레임 내용과 동작', async () => {
      assert.match(await pw.domSnapshot(), /프레임 버튼/);
      const frame = pw.frameLocator('iframe');
      await frame.getByRole('button', { name: '프레임 버튼' }).click({ timeout });
      assert.equal(await frame.locator('button').textContent({ timeout }), '완료');
    });

    await t.test('접근성 요소 번호로 클릭한 뒤 변경분만 조회', async () => {
      const state = await tab.getAXState({ emit: false, disableDiffing: true });
      const match = state.match(/\[(\d+)\] button "누르기"/);
      assert.ok(match, state);
      assert.match(state, /메모/);
      await tab.click(Number(match[1]));
      assert.equal(await button.textContent({ timeout }), '눌림');
      const changes = await tab.ax.get('state');
      assert.match(changes, /^[+~] .*button "눌림"/m);
      assert.doesNotMatch(changes, /메모/);
      assert.match(await tab.ax.get('state'), /No accessibility tree changes/);
    });

    await t.test('보이는 DOM에서 입력란 선택과 키 입력', async () => {
      const nodes = await tab.dom_cua.get_visible_dom();
      assert.ok(Array.isArray(nodes));
      const input = nodes.find(node => node.tag === 'input' && node.text === '메모');
      assert.ok(input);
      await tab.dom_cua.click({ node_id: input.node_id });
      await tab.dom_cua.type({ text: '한글!' });
      await tab.dom_cua.keypress({ keys: ['BACKSPACE'] });
      assert.equal(await memo.evaluate(el => (el as HTMLInputElement).value), '한글');
    });

    await t.test('화면 좌표 클릭', async () => {
      await tab.cua.click(point);
      assert.equal(await button.textContent({ timeout }), '눌림');
    });

    await t.test('페이지와 요소의 JavaScript 변경 및 재조회', async () => {
      await pw.evaluate(value => { document.title = value; }, '변경한 제목');
      assert.equal(await tab.title(), '변경한 제목');
      await button.evaluate((el, value) => { el.textContent = value; }, '변경한 버튼');
      assert.equal(await pw.evaluate(() => document.querySelector('button')?.textContent), '변경한 버튼');
    });

    await t.test('브라우저 뷰포트 지정과 복원', async () => {
      const browser = await session.cua.getBrowser({ id: profile });
      const viewport = await browser.capabilities.get('viewport');
      const size = () => pw.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      const initial = await size();
      const requested = { width: 713, height: 419 };
      try {
        await viewport.set(requested);
        assert.deepEqual(await size(), requested);
      } finally {
        await viewport.reset();
      }
      assert.deepEqual(await size(), initial);
    });

    await t.test('JPEG 스크린샷과 좌표 주석', async () => {
      assert.equal((await sharp(await tab.screenshot({})).metadata()).format, 'jpeg');
      const hits = await pw.elementInfo(point);
      assert.equal(hits[0].testId, 'counter');
      const annotated = await pw.elementScreenshot(point);
      const pixels = await sharp(annotated)
        .extract({ left: point.x - 10, top: point.y - 10, width: 20, height: 20 })
        .removeAlpha().raw().toBuffer();
      let marked = 0;
      for (let i = 0; i < pixels.length; i += 3) {
        if (pixels[i] > pixels[i + 1] + 60 && pixels[i] > pixels[i + 2] + 60) marked++;
      }
      assert.ok(marked > 0, '지정한 좌표에 빨간 표시가 없습니다.');
    });

    await t.test('CDP 이벤트 페이지 구분과 콘솔 로그', async () => {
      const cdp = await tab.capabilities.get('cdp');
      const { cursor } = await cdp.readEvents();
      await cdp.send('Runtime.evaluate', { expression: 'console.info("io-first"); console.warn("io-second")' });
      const options = { methods: ['Runtime.consoleAPICalled'], limit: 1, timeoutMs: timeout };
      const first = await cdp.readEvents({ ...options, afterSequence: cursor });
      assert.equal(first.hasMore, true);
      assert.equal(first.events.length, 1);
      assert.equal(first.events[0].params?.type, 'info');
      const second = await cdp.readEvents({ ...options, afterSequence: first.cursor });
      assert.equal(second.events.length, 1);
      assert.equal(second.events[0].params?.type, 'warning');
      assert.ok(second.events[0].sequence > first.events[0].sequence);
      assert.equal(second.hasMore, false);
      const logs = await tab.dev.logs({ filter: 'io-' });
      assert.deepEqual(logs.map(log => [log.level, log.message]), [['info', 'io-first'], ['warn', 'io-second']]);
    });

    await t.test('페이지 자산 목록과 스타일시트 내보내기', async () => {
      const assets = await tab.capabilities.get('pageAssets');
      const inventory = await assets.list();
      const css = inventory.assets.find(asset => asset.url === url + 'style.css');
      assert.ok(css);
      assert.equal(css.kind, 'stylesheet');
      const bundle = await assets.bundle({ inventoryId: inventory.id, assetIds: [css.id] });
      try {
        assert.deepEqual(bundle.failures, []);
        assert.equal(bundle.assets.length, 1);
        assert.equal(await readFile(bundle.assets[0].path, 'utf8'), stylesheet);
        assert.equal(JSON.parse(await readFile(bundle.manifestPath, 'utf8')).inventoryId, inventory.id);
      } finally {
        for (const asset of bundle.assets) await unlink(asset.path);
        await unlink(bundle.manifestPath);
        await rmdir(bundle.directoryPath);
      }
    });

    await t.test('파일 선택기로 업로드한 내용 확인', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'chrome-io-test-'));
      const file = join(directory, 'upload.txt');
      const input = pw.locator('input[type=file]');
      try {
        await writeFile(file, '업로드 확인');
        const [chooser] = await Promise.all([
          pw.waitForEvent('filechooser', { timeout }),
          input.click({ timeout }),
        ]);
        assert.equal(chooser.isMultiple(), true);
        await chooser.setFiles(file, { timeout });
        assert.equal(await input.evaluate(el => (el as HTMLInputElement).files![0].text()), '업로드 확인');
      } finally {
        await unlink(file);
        await rmdir(directory);
      }
    });

    await t.test('다운로드 완료 이벤트와 저장 내용', async () => {
      const [download] = await Promise.all([
        pw.waitForEvent('download', { timeout }),
        pw.getByRole('link', { name: '저장' }).click({ timeout }),
      ]);
      const file = await download.path();
      assert.ok(file);
      assert.equal(basename(file), filename);
      try { assert.equal(await readFile(file, 'utf8'), filename); }
      finally { await unlink(file); }
    });

    await t.test('링크 탐색과 방문 기록 이동', async () => {
      const next = url + 'next';
      await pw.expectNavigation(() => pw.getByText('다음').click({ timeout }), { url: next, timeout });
      assert.equal(await tab.title(), '다음 문서');
      await tab.back();
      assert.equal(await tab.url(), url);
      assert.equal(await tab.title(), '브라우저 검사');
      const restored = pw.frameLocator('iframe').getByRole('button', { name: '프레임 버튼' });
      assert.equal(await restored.innerText({ timeout }), '프레임 버튼');
      await tab.forward();
      assert.equal(await tab.url(), next);
      assert.equal(await tab.title(), '다음 문서');
      await tab.reload();
      assert.equal(await tab.url(), next);
      assert.equal(await tab.title(), '다음 문서');
    });

    await t.test('탐색 중 열린 입력 대화상자', async () => {
      await tab.goto(url + 'dialog');
      const dialog = await tab.getJsDialog();
      assert.ok(dialog && dialog.type === 'prompt');
      await dialog.accept('응답 확인');
      await pw.waitForLoadState({ state: 'load', timeout });
      assert.equal(await tab.title(), '응답 확인');
      assert.equal(await tab.getJsDialog(), undefined);
    });
  } finally {
    await tab.close();
  }
});
