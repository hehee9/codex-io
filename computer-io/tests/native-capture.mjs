/** @description 포커스를 바꾸지 않는 테스트 창으로 네이티브 화면 캡처 확인 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const baseline = process.argv.includes('--baseline');
const region = { x: 180, y: 40, width: 260, height: 140 };
const points = [{ x: 200, y: 60 }, { x: 950, y: 500 }];
const windowsHide = true;
const stdio = ['pipe', 'pipe', 'inherit'];

/** @description 테스트 전용 프로세스의 줄 단위 요청 및 응답 */
function _start(t, file, args = []) {
  const child = spawn(file, args, { windowsHide, stdio });
  const output = createInterface({ input: child.stdout });
  const lines = on(output, 'line', { close: ['close'], signal: t.signal });
  const closed = once(child, 'close');
  t.after(async () => {
    child.stdin.end();
    if (t.signal.aborted) child.kill();
    await closed;
  });
  return {
    write: line => child.stdin.write(line + '\n'),
    async read() {
      const line = await lines.next();
      if (line.done) {
        const [code, signal] = await closed;
        assert.fail(`응답 전에 테스트 프로세스가 종료되었습니다: ${file} (${code ?? signal})`);
      }
      return line.value[0];
    },
    async close() {
      child.stdin.end();
      assert.deepEqual(await closed, [0, null]);
    },
  };
}

/** @description 네이티브 작업의 통신 형태와 결과를 검증하고 왕복 시간 기록 */
function _native(t) {
  const child = _start(t, fileURLToPath(new URL('../dist/computer-io.exe', import.meta.url)));
  return {
    close: child.close,
    activity: active => child.write(JSON.stringify({ activity: active })),
    async request(op, args, expectedError) {
      child.write(JSON.stringify({ op, args }));
      const reply = JSON.parse(await child.read());
      if (expectedError) {
        assert.equal(reply.ok, false, op);
        assert.equal(reply.error.code, expectedError, reply.error.message);
        return;
      }
      assert.equal(reply.ok, true, JSON.stringify(reply.error));
      return reply.value;
    },
  };
}

function _assertPng(url, width, height) {
  assert.ok(url.startsWith('data:image/png;base64,'));
  const image = Buffer.from(url.slice('data:image/png;base64,'.length), 'base64');
  assert.equal(image.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(image.readUInt32BE(16), width);
  assert.equal(image.readUInt32BE(20), height);
}

test('네이티브 캡처 지연, 최신 프레임과 영역 기준', { timeout: 20000 }, async t => {
  const fixture = join(tmpdir(), `computer-io-native-${randomUUID()}.exe`);
  const csc = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  execFileSync(csc, ['/nologo', '/target:exe', '/codepage:65001', `/out:${fixture}`,
    fileURLToPath(new URL('./watch-fixture.cs', import.meta.url))], { windowsHide });
  const app = _start(t, fixture, ['--capture-test']);
  t.after(() => rmSync(fixture, { force: true }));
  const id = Number(await app.read());
  assert.ok(id > 0);
  const native = _native(t);
  const window = await native.request('get_window', { id });
  const screenshot = async (selectedRegion = undefined) => (
    await native.request('get_window_state', {
      window, include_text: false, include_screenshot: true, region: selectedRegion,
    })
  ).screenshots[0];
  const pixel = args => native.request('read_pixels', { window, points, ...args });
  const wait = (after, timeout_ms, expectedError) => native.request('wait_for_change',
    { window, after_id: after.id, timeout_ms, region }, expectedError);
  const paint = async color => {
    app.write(color);
    assert.equal(await app.read(), 'painted');
  };

  native.activity(true);
  const original = await pixel();
  assert.equal(original[0], 0x4682b4);
  if (!process.argv.includes('--verify-only')) {
    let warm = await screenshot();
    _assertPng(warm.url, 1200, 700);
    const scenarios = [
      ['정지한 창의 두 픽셀', pixel],
      ['전체 PNG', async () => { warm = await screenshot(); }],
      ['지정 영역 PNG', async () => { warm = await screenshot(region); }],
      ['지정 영역 변화 없음 (0ms)', () => wait(warm, 0, 'TIMEOUT')],
    ];
    for (const [name, action] of scenarios) {
      const times = [];
      for (let i = 0; i < 10; i++) {
        const start = performance.now();
        await action();
        times.push(performance.now() - start);
      }
      times.sort((a, b) => a - b);
      t.diagnostic(`${name}: 중앙값 ${((times[4] + times[5]) / 2).toFixed(2)} ms, ` +
        `범위 ${times[0].toFixed(2)}-${times.at(-1).toFixed(2)} ms (10회)`);
    }
  }
  if (baseline) return;

  const first = await screenshot(region);
  await paint('226622');
  await delay(75);
  await paint('outside');
  await paint('44aa44');
  await delay(75);
  assert.deepEqual(await pixel(), [0x44aa44, 0xff7f50]);
  assert.deepEqual(await pixel({ screenshotId: first.id }), original);
  const changed = await wait(first, 0);
  assert.deepEqual([changed.originX, changed.originY, changed.width, changed.height],
    [region.x, region.y, region.width, region.height]);
  assert.deepEqual(await pixel({ screenshotId: changed.id }), [0x44aa44, 0xff7f50]);

  const sleeping = pixel({ wait_ms: 150 });
  const noFrame = Symbol();
  assert.equal(await Promise.race([sleeping, delay(30, noFrame)]), noFrame);
  await paint('557755');
  assert.deepEqual(await sleeping, [0x557755, 0xff7f50]);
  assert.deepEqual(await pixel({ wait_ms: 35 }), [0x557755, 0xff7f50]);

  const beforeClick = await screenshot();
  await native.request('click', { window, target: { name: 'Run', role: 'button' } });
  // UI 자동화 Invoke만 호출한다. Run은 400ms가 지나기 전에는 화면을 다시 그리지 않는다.
  assert.deepEqual(await pixel(), [0x557755, 0xff7f50]);
  const afterClick = await wait(beforeClick, 1200);
  assert.deepEqual(await pixel({ screenshotId: afterClick.id }), [0x228b22, 0xff7f50]);

  const watcher = _native(t);
  watcher.activity(true);
  const watch = () => watcher.request('watch_frame', { window, region });
  const initial = await watch();
  _assertPng(initial, region.width, region.height);
  const otherBaseline = await screenshot(region);
  const next = watch();
  await paint('outside');
  assert.equal(await Promise.race([next, delay(60, noFrame)]), noFrame);
  const changedAt = performance.now();
  await paint('996633');
  const updated = await next;
  t.diagnostic(`관찰 영역 변경 명령부터 PNG 수신: ${(performance.now() - changedAt).toFixed(2)} ms (1회)`);
  _assertPng(updated, region.width, region.height);
  assert.notEqual(updated, initial);
  app.write('png ' + updated.slice('data:image/png;base64,'.length));
  assert.equal(await app.read(), '996633');
  const converged = await wait(otherBaseline, 750);
  assert.deepEqual(await pixel({ screenshotId: converged.id }), [0x996633, 0xfff8dc]);

  const previous = await screenshot();
  const resized = wait(previous, 1000);
  await paint('resize');
  const grown = await resized;
  _assertPng(grown.url, 1120, 650);
  assert.deepEqual([grown.originX, grown.originY], [0, 0]);
  _assertPng(await watch(), region.width, region.height);
  await paint('restore');
  const restored = await screenshot();
  _assertPng(restored.url, 1200, 700);
  _assertPng(await watch(), region.width, region.height);
  native.activity(false);
  assert.deepEqual(await pixel({ screenshotId: restored.id }), [0x996633, 0xfff8dc]);
  native.activity(true);
  assert.deepEqual(await pixel(), [0x996633, 0xfff8dc]);

  const closing = watcher.request('watch_frame', { window, region }, 'NO_WINDOW');
  await app.close();
  await closing;
  await watcher.close();
  await native.close();
});
