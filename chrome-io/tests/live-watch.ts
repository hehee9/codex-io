/** @description 실사용 Chrome의 비활성 테스트 탭에서 화면 감시와 입력 경계 검증 */

import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import type { NativeTab, Params } from '../src/contracts.js';
import { startFixture } from './fixtures/browser.js';

/** @description 감시에서 전달한 JPEG 원본 복원 */
function _jpeg(url: string): Buffer {
  return Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
}

/** @description JPEG 메타데이터 대신 실제 픽셀 비교 */
async function _pixels(image: Buffer): Promise<Buffer> {
  return sharp(image).removeAlpha().raw().toBuffer();
}

test('백그라운드 탭 감시와 스크린샷 정확도', { timeout: 35_000 }, async t => {
  const profile = process.env.CHROME_IO_TEST_PROFILE;
  assert.ok(profile, 'Set CHROME_IO_TEST_PROFILE to the UUID of the Chrome profile to test.');
  const { connect }: typeof import('../src/wire.js') = await import(new URL('../dist/wire.js', import.meta.url).href);
  const { openTab }: typeof import('../src/tab.js') = await import(new URL('../dist/tab.js', import.meta.url).href);
  const { createTabCapture }: typeof import('../src/watch-capture.js') =
    await import(new URL('../dist/watch-capture.js', import.meta.url).href);
  const { server, url } = await startFixture();
  const wire = await connect(profile);
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    try { await wire.call('tabs.end'); }
    finally {
      wire.close();
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
    }
  });
  const activeTabs = async () => (await wire.call<NativeTab[]>('tabs.list')).filter(tab => tab.active)
    .map(tab => tab.id).sort((a, b) => a - b);
  const activeBefore = await activeTabs();
  assert.ok(activeBefore.length, 'An existing Chrome window is required.');
  const native = await wire.call<NativeTab>('tabs.new', { visible: false, sessionName: '🔬 화면 감시 검사' });
  assert.equal(native.active, false);
  const calls: string[] = [];
  const recentCdp: string[] = [];
  const trace = (entry: string) => {
    recentCdp.push(entry);
    if (recentCdp.length > 20) recentCdp.shift();
  };
  const rawCall = wire.call;
  wire.call = <T>(method: string, params?: Params, timeoutMs?: number) => {
    if (method !== 'cdp.send' || params?.tabId !== native.id) return rawCall<T>(method, params, timeoutMs);
    calls.push(params.method);
    const command = params.method === 'Runtime.evaluate' && params.params?.awaitPromise
      ? 'Runtime.evaluate(awaitPromise)' : params.method;
    trace(`→ ${command}`);
    return rawCall<T>(method, params, timeoutMs).finally(() => { trace(`← ${command}`); });
  };
  const count = (method: string) => calls.filter(item => item === method).length;
  const { tab, page, dispose } = await openTab(wire, native, { write() {}, emitAudio() {}, emitImage() {} }, {
    async read() { return []; }, async readText() { return ''; }, async write() {}, async writeText() {},
  }, async () => {});
  let stage = 'Preparing the test document';
  try {
    await tab.goto(url);
    await page.evaluate(() => {
      document.body.innerHTML = '<canvas width="110" height="80" style="position:absolute;left:20px;top:30px"></canvas>' +
        '<input style="position:absolute;left:180px;top:30px">' +
        '<div style="position:absolute;left:20px;top:180px;width:110px;height:80px;background:#b020a0"></div>';
      document.body.style.height = '1500px';
      const canvas = document.querySelector('canvas')!;
      const context = canvas.getContext('2d')!;
      context.fillStyle = '#ff0000';
      context.fillRect(0, 0, canvas.width, canvas.height);
    });
    const paint = (color: string) => page.evaluate(colorValue => {
      const canvas = document.querySelector('canvas')!;
      const context = canvas.getContext('2d')!;
      context.fillStyle = colorValue;
      context.fillRect(0, 0, canvas.width, canvas.height);
    }, color);
    const clip = { x: 20, y: 30, width: 110, height: 80 };
    const deviceScale = await page.evaluate(() => devicePixelRatio);
    const colors = ['#0000ff', '#00ff00', '#ff0000', '#0000ff', '#00ff00'];
    stage = 'Legacy polling';
    const before: number[] = [];
    const expected = new Map<string, Buffer>();
    for (const color of colors) {
      const baseline = Buffer.from(await tab.screenshot({ clip }));
      const start = performance.now();
      const oldPoll = (async () => {
        for (;;) {
          await delay(150, undefined, { signal: t.signal });
          const shot = Buffer.from(await tab.screenshot({ clip }));
          if (!shot.equals(baseline)) return shot;
        }
      })();
      await paint(color);
      const shot = await oldPoll;
      before.push(Math.round(performance.now() - start));
      expected.set(color, await _pixels(shot));
    }

    const watch = createTabCapture(tab, clip);
    const starts = count('Page.startScreencast');
    const stops = count('Page.stopScreencast');
    const { signal } = controller;
    stage = 'Frame events';
    await watch.capture(signal);
    const after: number[] = [];
    for (const color of colors) {
      const changed = watch.waitForChange(signal);
      const start = performance.now();
      await paint(color);
      const image = await changed;
      after.push(Math.round(performance.now() - start));
      const imageBytes = _jpeg(image);
      const { width, height } = await sharp(imageBytes).metadata();
      assert.ok(Math.abs(width! - clip.width * deviceScale) < 2);
      assert.ok(Math.abs(height! - clip.height * deviceScale) < 2);
      assert.deepEqual(await _pixels(imageBytes), expected.get(color));
    }
    t.diagnostic(`Change-to-image latency: 150 ms polling ${before.join(', ')} ms; frame events ${after.join(', ')} ms`);
    assert.equal(count('Page.startScreencast'), starts + 1);
    assert.equal(count('Page.stopScreencast'), stops);
    assert.deepEqual(await _pixels(Buffer.from(await tab.screenshot({ clip }))), expected.get('#00ff00'));
    assert.equal(count('Page.startScreencast'), starts + 3);
    assert.equal(count('Page.stopScreencast'), stops + 2);

    stage = 'Static page and animation outside the clip';
    const pending = watch.waitForChange(signal);
    void pending.catch(() => {});
    // 앞선 실제 스크린샷이 만드는 렌더링 및 복원 통지까지 처리한 뒤 정지 상태 확인.
    await delay(400);
    const captures = count('Page.captureScreenshot');
    await delay(500);
    assert.equal(count('Page.captureScreenshot'), captures, 'A static page must not be captured repeatedly.');

    await page.evaluate(() => {
      const style = document.createElement('style');
      style.id = 'outside-animation';
      style.textContent = '@keyframes testOutsideMove { to { transform: translateX(30px) } }' +
        'input { animation: testOutsideMove 100ms linear infinite alternate }';
      document.head.append(style);
    });
    const outsideStart = count('Page.captureScreenshot');
    const outsideAckStart = count('Page.screencastFrameAck');
    await delay(250);
    const outsideCaptures = count('Page.captureScreenshot') - outsideStart;
    const outsideAcks = count('Page.screencastFrameAck') - outsideAckStart;
    t.diagnostic(`JPEG recaptures during 250 ms of animation outside the clip: ${outsideCaptures}`);
    assert.ok(outsideCaptures <= 9, 'Animation outside the clip must not trigger duplicate captures.');
    assert.ok(outsideAcks <= 7, 'Full-size frame delivery must be rate-limited.');
    await page.locator('#outside-animation').evaluate(style => style.remove());

    stage = 'Background input and a single-pixel change';
    await tab.cua.click({ x: 200, y: 38 });
    await tab.cua.type({ text: '백그라운드 입력' });
    assert.equal(await page.locator('input').inputValue(), '백그라운드 입력');
    assert.deepEqual(await activeTabs(), activeBefore);
    assert.equal(count('Page.bringToFront'), 0);

    await page.evaluate(() => {
      const context = document.querySelector('canvas')!.getContext('2d')!;
      context.fillStyle = '#0000ff';
      context.fillRect(10, 10, 1, 1);
    });
    const onePixel = _jpeg(await pending);
    assert.notDeepEqual(await _pixels(onePixel), expected.get('#00ff00'));

    stage = 'Scrolling';
    const scrolled = watch.waitForChange(signal);
    await page.evaluate(() => window.scrollTo(0, 150));
    assert.deepEqual(await _pixels(_jpeg(await scrolled)), await _pixels(Buffer.from(await tab.screenshot({ clip }))));
    const returned = watch.waitForChange(signal);
    await page.evaluate(() => window.scrollTo(0, 0));
    assert.deepEqual(_jpeg(await returned), onePixel);

    stage = 'Viewport resize';
    const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    const size = { width: viewport.width - 50, height: viewport.height - 25 };
    await page.addStyleTag({ content: `@media (max-width: ${size.width + 25}px) { canvas { opacity: 0.4 } }` });
    const resized = watch.waitForChange(signal);
    await page.setViewportSize(size);
    assert.equal(await page.locator('canvas').evaluate(canvas => getComputedStyle(canvas).opacity), '0.4');
    assert.deepEqual(await _pixels(_jpeg(await resized)), await _pixels(Buffer.from(await tab.screenshot({ clip }))));

    stage = 'Same-origin navigation';
    const navigated = watch.waitForChange(signal);
    await tab.goto(url + 'next');
    assert.deepEqual(await _pixels(_jpeg(await navigated)), await _pixels(Buffer.from(await tab.screenshot({ clip }))));
    assert.deepEqual(await activeTabs(), activeBefore);
    controller.abort();
  } catch (error) {
    t.diagnostic(`Recent CDP commands before ${stage} failed: ${recentCdp.join(', ')}`);
    throw error;
  } finally {
    controller.abort();
    await dispose();
  }
});
