/** @description 실제 브라우저와 동반 파이프 없이 탭 감시 수명과 요청 경계 검증 */
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { Page } from 'playwright-core';
import { Runtime } from '../src/runtime.js';
import type { WatchRaster } from '../src/transport.js';
import { createTabCapture, registerTabCapture } from '../src/watch-capture.js';
import { connections, connectTurn, frames } from './fixtures/watch-bridge.js';

const identity = { threadId: 'thread', turnId: 'turn' };
const start = 'await nodeRepl.watch({ tab: cua.tab })';
const status = 'nodeRepl.write(await nodeRepl.watchStatus())';

/** @description 메인 프레임 이동과 화면 변경을 직접 제어하는 탭 대역 */
function _target(tab = { id: '7' }, owned = true) {
  const state = { url: 'https://a.test/', closed: false, frame: 'first' };
  const events = new EventEmitter();
  const listeners = new Set<(frame: WatchRaster | Error) => void>();
  const makeFrame = () => ({ data: state.frame, metadata: {
    deviceWidth: 800, deviceHeight: 600, offsetTop: 0, pageScaleFactor: 1, scrollOffsetX: 0, scrollOffsetY: 0,
  } });
  const main = { url: () => state.url, isDetached: () => true };
  const page = Object.assign(events, {
    mainFrame: () => main,
    frames: () => [],
    url: main.url,
    isClosed: () => state.closed,
    screenshot: async () => Buffer.from(state.frame),
  });
  const registration = registerTabCapture(tab, {
    page: page as unknown as Page, profileId: 'profile', tabId: 7, isConnected: () => true,
    async watchFrames(listener) {
      listeners.add(listener);
      listener(makeFrame());
      return { owned, async stop() { listeners.delete(listener); } };
    },
    renderRaster: () => page.screenshot(),
  });
  function update(frame: string) {
    state.frame = frame;
    for (const listener of listeners) listener(makeFrame());
  }
  function navigate(url: string) {
    state.url = url;
    events.emit('framenavigated', main);
    for (const listener of listeners) listener(makeFrame());
  }
  return { tab, state, page, navigate, registration, update, listeners, dispose: registration.dispose };
}

/** @description 호출마다 독립적인 메타데이터를 받는 영구 REPL */
async function _fixture(t: TestContext) {
  const bridge = await import(new URL('../../io-live/bridge.mjs', import.meta.url).href);
  assert.equal(bridge.connectTurn, connectTurn);
  connections.length = 0;
  frames.length = 0;
  const target = _target();
  const runtime = new Runtime();
  t.after(() => {
    runtime.close();
    target.dispose();
  });
  const cua = { tab: target.tab, events: new EventEmitter(), update: target.update };
  await runtime.reset(cua);
  const js = (code: string) => runtime.evaluate(code, {
    threadId: identity.threadId, 'x-codex-turn-metadata': { turn_id: identity.turnId },
  }, identity);
  return { ...target, runtime, cua, js };
}

/** @description REPL의 JSON 텍스트 출력 */
function _output(value: unknown) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

test('메타데이터 수정과 무관하게 원래 턴으로 전송하고 다음 호출에서도 감시 유지', { timeout: 5000 }, async t => {
  const { js, update, page } = await _fixture(t);
  assert.deepEqual(await js(`
    nodeRepl.requestMeta.threadId = 'fake';
    nodeRepl.requestMeta['x-codex-turn-metadata'].turn_id = 'fake';
    nodeRepl.write(await nodeRepl.watch({ tab: cua.tab, interval_ms: 5 }));
  `), _output({ running: true, sent: 0 }));
  const [{ threadId, turnId, namespace, signal }] = connections;
  assert.deepEqual({ threadId, turnId, namespace }, { ...identity, namespace: 'chrome_io' });
  update('next');
  assert.deepEqual(await js('nodeRepl.write(await nodeRepl.waitForWatch())'), _output({ running: true, sent: 1 }));
  assert.equal(frames.length, 1);
  assert.match(frames[0].label, /profile.*7/);
  assert.equal(frames[0].url, 'data:image/jpeg;base64,' + Buffer.from('next').toString('base64'));
  assert.deepEqual(await js(start), { content: [] });
  assert.equal(signal.aborted, true);
  assert.equal(connections[1].signal.aborted, false);
  assert.deepEqual(await js('nodeRepl.write(await nodeRepl.stopWatch())'), _output({ running: false, sent: 0, reason: 'stopped' }));
  assert.equal(connections[1].signal.aborted, true);
  assert.deepEqual(page.eventNames(), []);
});

test('평가 실패, REPL 초기화, 턴 종료마다 기존 감시 해제', async t => {
  const { js, runtime, cua } = await _fixture(t);
  assert.deepEqual(await js(start), { content: [] });
  assert.equal((await js('throw new Error("실패")')).isError, true);
  assert.equal(connections[0].signal.aborted, true);
  assert.deepEqual(await js(start), { content: [] });
  await runtime.reset(cua);
  assert.equal(connections[1].signal.aborted, true);
  assert.deepEqual(await js(status), _output({ running: false, sent: 0 }));
  assert.deepEqual(await js('nodeRepl.write(await nodeRepl.waitForWatch())'), _output({ running: false, sent: 0 }));
  assert.deepEqual(await js(start), { content: [] });
  runtime.clearTimers();
  assert.equal(connections[2].signal.aborted, true);
  assert.deepEqual(await js(status), _output({ running: false, sent: 0 }));
  assert.deepEqual(await js('nodeRepl.write(await nodeRepl.waitForWatch())'), _output({ running: false, sent: 0 }));
});

test('이전 호출에서 예약한 콜백이면 감시 거부', { timeout: 5000 }, async t => {
  const { js, cua } = await _fixture(t);
  const rejected = once(cua.events, 'rejected');
  assert.deepEqual(await js(`
    setTimeout(() => nodeRepl.watch({ tab: cua.tab }).catch(e => cua.events.emit('rejected', e.message)), 0);
  `), { content: [] });
  assert.match((await rejected)[0], /active JavaScript call/);
  assert.equal(connections.length, 0);
});

test('턴 정보 없이 같은 호출과 다음 호출에 로컬 프레임을 한 번씩 반환', { timeout: 5000 }, async t => {
  const { runtime, update, page } = await _fixture(t);
  const local = (code: string) => runtime.evaluate(code);
  const same = await local(`
    nodeRepl.write(await nodeRepl.watch({ tab: cua.tab, interval_ms: 5 }));
    cua.update('same');
    await nodeRepl.waitForWatch();
  `);
  assert.deepEqual(same.content[0], { type: 'text', text: JSON.stringify({ running: true, sent: 0, delivery: 'local' }) });
  assert.equal(same.content[1].type, 'text');
  if (same.content[1].type === 'text') assert.match(same.content[1].text, /profile.*7.*#1/);
  assert.deepEqual(same.content[2], { type: 'image', mimeType: 'image/jpeg', data: Buffer.from('same').toString('base64') });
  assert.deepEqual(await local(''), { content: [] });

  const screenshot = page.screenshot;
  page.screenshot = async () => {
    const frame = await screenshot();
    page.emit('captured');
    return frame;
  };
  const captured = once(page, 'captured');
  update('next');
  await captured;
  await setImmediate();
  const next = await local('nodeRepl.write(await nodeRepl.stopWatch())');
  assert.deepEqual(next.content[0], { type: 'text', text: JSON.stringify({ running: false, sent: 2, delivery: 'local', reason: 'stopped' }) });
  assert.equal(next.content[1].type, 'text');
  if (next.content[1].type === 'text') assert.match(next.content[1].text, /profile.*7.*#2/);
  assert.deepEqual(next.content[2], { type: 'image', mimeType: 'image/jpeg', data: Buffer.from('next').toString('base64') });
  assert.deepEqual(await local(''), { content: [] });
  assert.equal(connections.length, 0);
});

test('종료와 같은 턴의 감시 교체 후에도 대기 중인 프레임 유지, 실패와 초기화 시 폐기', { timeout: 5000 }, async t => {
  const { runtime, cua, page } = await _fixture(t);
  const local = (code: string) => runtime.evaluate(code);
  const ended = await local(`
    await nodeRepl.watch({ tab: cua.tab, interval_ms: 5, max_frames: 1 });
    cua.update('ended');
    await nodeRepl.waitForWatch();
    await nodeRepl.watch({ tab: cua.tab, interval_ms: 5 });
  `);
  assert.deepEqual(ended.content[1], { type: 'image', mimeType: 'image/jpeg', data: Buffer.from('ended').toString('base64') });
  assert.deepEqual(await local(''), { content: [] });
  const failed = await local(`
    cua.update('discarded');
    await nodeRepl.waitForWatch();
    throw new Error('failure');
  `);
  assert.equal(failed.isError, true);
  assert.equal(failed.content.some(item => item.type === 'image'), false);
  assert.deepEqual(await local(''), { content: [] });

  await local(start);
  const screenshot = page.screenshot;
  page.screenshot = async () => {
    const frame = await screenshot();
    page.emit('captured');
    return frame;
  };
  const captured = once(page, 'captured');
  cua.update('reset');
  await captured;
  await setImmediate();
  await runtime.reset(cua);
  assert.deepEqual(await local(''), { content: [] });
});

test('시작을 기다리지 않은 호출이 끝나면 감시와 미처리 거부가 남지 않음', { timeout: 5000 }, async t => {
  const { js, page, cua } = await _fixture(t);
  page.screenshot = async () => {
    cua.events.emit('capture');
    await once(cua.events, 'release');
    return Buffer.from('late');
  };
  assert.deepEqual(await js(`
    void nodeRepl.watch({ tab: cua.tab });
    await new Promise(resolve => cua.events.once('capture', resolve));
  `), { content: [] });
  assert.equal(connections[0].signal.aborted, true);
  cua.events.emit('release');
  await setImmediate();
  assert.deepEqual(await js(status), _output({ running: false, sent: 0 }));
  assert.deepEqual(page.eventNames(), []);
  assert.deepEqual(frames, []);
});

test('가짜 탭과 닫힌 탭 거부, 같은 객체에 연결이 교체되어도 기존 캡처 재사용 금지', async t => {
  const original = _target();
  const controller = new AbortController();
  t.after(() => controller.abort());
  const { signal } = controller;
  assert.throws(() => createTabCapture({ ...original.tab }), /Chrome tab handle/);
  const capture = createTabCapture(original.tab);
  const pending = createTabCapture(original.tab);
  await capture.capture(signal);
  const replacement = _target(original.tab);
  t.after(replacement.dispose);
  await assert.rejects(capture.capture(signal), /replaced/);
  original.dispose();
  await assert.rejects(pending.capture(signal), /ended|replaced/);
  assert.deepEqual(original.page.eventNames(), []);
  const current = createTabCapture(original.tab);
  assert.match(await current.capture(signal), /^data:image\/jpeg;base64,/);
  replacement.state.closed = true;
  await assert.rejects(current.capture(signal), /closed/);
});

test('PDF 재연결은 저장한 탭 객체로 캡처를 옮기고 이전 등록 해제에 영향받지 않음', async t => {
  const original = _target();
  const replacement = _target();
  const controller = new AbortController();
  t.after(() => controller.abort());
  t.after(original.dispose);
  t.after(replacement.dispose);
  const { signal } = controller;
  const oldCapture = createTabCapture(original.tab);
  await oldCapture.capture(signal);

  replacement.registration.rebind(original.tab);

  await assert.rejects(oldCapture.capture(signal), /replaced/);
  assert.deepEqual(original.page.eventNames(), []);
  const current = createTabCapture(original.tab);
  assert.equal(
    await current.capture(signal),
    'data:image/jpeg;base64,' + Buffer.from(replacement.state.frame).toString('base64'),
  );

  original.dispose();
  assert.equal(
    await current.capture(signal),
    'data:image/jpeg;base64,' + Buffer.from(replacement.state.frame).toString('base64'),
  );

  replacement.dispose();
  assert.deepEqual(replacement.page.eventNames(), []);
  assert.throws(() => createTabCapture(original.tab), /Chrome tab handle/);
});

test('같은 출처 이동은 허용하되 캡처 도중 다른 출처를 거친 프레임은 차단', async t => {
  const { tab, page, navigate, dispose } = _target();
  t.after(dispose);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const { signal } = controller;
  const capture = createTabCapture(tab);
  await capture.capture(signal);
  navigate('https://a.test/next');
  assert.match(await capture.capture(signal), /^data:image\/jpeg;base64,/);
  page.screenshot = async () => {
    navigate('https://a.test/while-capturing');
    return Buffer.from('allowed');
  };
  assert.equal(await capture.capture(signal), 'data:image/jpeg;base64,' + Buffer.from('allowed').toString('base64'));
  page.screenshot = async () => {
    navigate('https://b.test/');
    navigate('https://a.test/');
    return Buffer.from('discard');
  };
  await assert.rejects(capture.capture(signal), /different origin/);
});

test('기준 캡처 중 도착한 마지막 변경을 보존하고 멈출 때 대기를 해제', async t => {
  const { tab, page, listeners, update, dispose } = _target();
  t.after(dispose);
  const controller = new AbortController();
  const { signal } = controller;
  const target = createTabCapture(tab, { x: 3, y: 7, width: 50, height: 60 });
  page.screenshot = t.mock.fn(async () => {
    update('second');
    update('latest');
    return Buffer.from('first');
  });
  await target.capture(signal);
  assert.equal(listeners.size, 1);
  const captureLatest = t.mock.fn(async () => Buffer.from('latest'));
  page.screenshot = captureLatest;
  assert.equal(await target.waitForChange(signal), 'data:image/jpeg;base64,bGF0ZXN0');
  const pending = target.waitForChange(signal);
  await setImmediate();
  assert.equal(captureLatest.mock.callCount(), 1);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(listeners.size, 0);
  assert.deepEqual(page.eventNames(), []);
});

test('다른 출처로 이동하면 새 프레임이 없어도 대기 중인 감시가 종료', async t => {
  const { tab, navigate, dispose } = _target();
  t.after(dispose);
  const { signal } = new AbortController();
  const target = createTabCapture(tab);
  await target.capture(signal);
  const change = target.waitForChange(signal);
  navigate('https://b.test/');
  navigate('https://a.test/');
  await assert.rejects(change, /different origin/);
});

test('외부 스트림의 프레임 통지 없이도 지정한 간격으로 변경 확인', async t => {
  const { tab, state, dispose } = _target(undefined, false);
  t.after(dispose);
  const { signal } = new AbortController();
  const target = createTabCapture(tab, undefined, 5);
  await target.capture(signal);
  state.frame = 'changed';
  assert.equal(await target.waitForChange(signal), 'data:image/jpeg;base64,Y2hhbmdlZA==');
});
