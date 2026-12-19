/** @description 실제 Playwright와 메모리 통신 대역으로 탭 연결 및 세션 라우팅 검증 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import type { Params, Wire, WireEvent } from '../src/contracts.js';
import { openTab } from '../src/tab.js';
import { TabTransport } from '../src/transport.js';

const tabId = 7;
const root = { targetId: 'main', type: 'page', url: 'https://main.test/', title: '기본 탭' };
const frame = { targetId: 'frame', type: 'iframe', url: 'https://frame.test/', parentFrameId: 'main' };
const frameBarrierExpression = 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))';

/** @description 탭, 하위 프레임 및 워커 이벤트를 전송하는 확장 프로그램 대역 */
function _fixture(beforeResponse?: (command: string) => Promise<void> | void) {
  const listeners = new Set<(event: WireEvent) => void>();
  const calls: { method: string; params: Params }[] = [];
  const emit = (event: string, params: Params) => {
    for (const listener of listeners) listener({ event, params });
  };
  const cdp = (method: string, params: Params, sessionId?: string, sourceTabId = tabId) =>
    emit('cdp', { method, params, source: { tabId: sourceTabId, sessionId } });
  const wire: Wire = {
    profileId: 'test',
    connected: true,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async call<T>(method: string, params: Params = {}): Promise<T> {
      calls.push({ method, params });
      if (beforeResponse && method === 'cdp.send') await beforeResponse(params.method);
      if (method === 'tabs.attach') return { targetInfo: root } as T;
      if (method === 'tabs.close') {
        await Promise.resolve();
        emit('removed', { tabId });
        return {} as T;
      }
      const target = params.sessionId ? frame : root;
      switch (params.method) {
        case 'Page.getFrameTree':
          return { frameTree: { frame: { id: target.targetId, url: target.url, loaderId: 'document' } } } as T;
        case 'Page.getLayoutMetrics':
          return { visualViewport: { pageX: 10, pageY: 80, scale: 1 } } as T;
        case 'Page.captureScreenshot':
          return { data: '/9j/' } as T;
        case 'Runtime.enable':
          // 한 번의 파이프 수신에 프레임 트리 응답과 실행 컨텍스트 이벤트가 함께 들어오는 경우
          cdp('Runtime.executionContextCreated', {
            context: { id: 1, name: '', auxData: { frameId: target.targetId, isDefault: true } },
          }, params.sessionId);
          return {} as T;
        case 'Runtime.evaluate':
          return { result: { type: 'object', objectId: 'utility' } } as T;
        case 'Runtime.callFunctionOn':
          return { result: { type: 'boolean', value: true } } as T;
        case 'DOM.resolveNode':
          return { object: { type: 'object', subtype: 'node', objectId: 'input' } } as T;
        case 'Page.bringToFront':
          throw new Error(JSON.stringify({ code: -32000, message: 'focus denied' }));
        default:
          return {} as T;
      }
    },
    close() { assert.fail('The shared connection must not be closed.'); },
  };
  const commands = (name: string) => calls.filter(c => c.method === 'cdp.send' && c.params.method === name).map(c => c.params);
  return { wire, calls, listeners, emit, cdp, commands, transport: new TabTransport(wire, tabId) };
}


test('선택한 탭만 연결하고 로컬 종료 시 원래 탭과 다른 구독 유지', async () => {
  const { wire, calls, listeners, emit, cdp, commands, transport } = _fixture();
  const seen: WireEvent[] = [];
  wire.subscribe(event => seen.push(event));
  const [page, same] = await Promise.all([transport.open(), transport.open()]);
  assert.equal(page, same);
  assert.equal(transport.connected, true);
  assert.equal(page.url(), root.url);
  assert.equal(calls.filter(c => c.method === 'tabs.attach').length, 1);
  assert.equal(commands('Browser.getVersion').length, 0);
  assert.equal(commands('Page.enable')[0].sessionId, undefined);
  await assert.rejects(page.context().newPage(), /Target.createTarget/);
  await assert.rejects(page.bringToFront(), /focus denied/);
  emit('detach', { tabId: 88 });
  cdp('Page.navigatedWithinDocument', { frameId: 'main', url: 'https://unselected.test/' }, undefined, 88);
  await setImmediate();
  assert.equal(page.url(), root.url);
  const navigation = page.waitForEvent('framenavigated', { timeout: 1500 });
  cdp('Page.navigatedWithinDocument', { frameId: 'main', url: root.url + '#next' });
  assert.equal((await navigation).url(), root.url + '#next');
  assert.deepEqual(seen.map(({ event, params }) => event === 'cdp' ? params.method : event), [
    'Runtime.executionContextCreated', 'detach', 'Page.navigatedWithinDocument', 'Page.navigatedWithinDocument',
  ]);
  await transport.close();
  assert.equal(transport.connected, false);
  assert.ok(page.isClosed());
  assert.equal(listeners.size, 1);
  assert.ok(calls.every(c => c.params.tabId === tabId && ['tabs.attach', 'cdp.send'].includes(c.method)));
});

test('동시 수신한 실행 컨텍스트에서 쓰기 평가, 대화상자 및 파일 선택 처리', { timeout: 4000 }, async t => {
  const { transport, cdp, commands } = _fixture();
  t.after(() => transport.close());
  const page = await transport.open();
  const { worldName } = commands('Page.createIsolatedWorld')[0].params;
  cdp('Runtime.executionContextCreated', {
    context: { id: 2, name: worldName, auxData: { frameId: 'main', isDefault: false } },
  });
  assert.equal(await page.evaluate(() => { document.title = '수정'; return true; }), true);
  assert.match(commands('Runtime.callFunctionOn')[0].params.functionDeclaration, /document.title/);
  const dialog = page.waitForEvent('dialog', { timeout: 1500 });
  await setImmediate();
  cdp('Page.javascriptDialogOpening', { type: 'prompt', message: '입력', defaultPrompt: '' });
  await (await dialog).accept('확인');
  assert.deepEqual(commands('Page.handleJavaScriptDialog')[0].params, { accept: true, promptText: '확인' });
  const chooser = page.waitForEvent('filechooser', { timeout: 1500 });
  await setImmediate();
  cdp('Page.fileChooserOpened', { frameId: 'main', backendNodeId: 3, mode: 'selectMultiple' });
  assert.equal((await chooser).isMultiple(), true);
  assert.equal(commands('DOM.resolveNode')[0].params.backendNodeId, 3);
});

test('뒤로 가기 캐시에서 하위 프레임과 실행 컨텍스트를 복원한 뒤 로드 완료', { timeout: 4000 }, async t => {
  const { transport, wire, cdp, commands } = _fixture();
  t.after(() => transport.close());
  const page = await transport.open();
  const restored = { id: 'main', url: root.url + 'previous', loaderId: 'cached' };
  const child = { id: 'child', url: root.url + 'frame', loaderId: 'inner', parentId: 'main' };
  const nested = { id: 'nested', url: root.url + 'nested', loaderId: 'nested-doc', parentId: 'child' };
  const created = (id: number, frameId: string) => cdp('Runtime.executionContextCreated', {
    context: { id, name: '', auxData: { frameId, isDefault: true } },
  });
  const raw: string[] = [];
  wire.subscribe(({ params }) => raw.push(params.method));
  const call = wire.call;
  wire.call = async <T>(method: string, params: Params = {}) => {
    const result = await call<T>(method, params);
    if (params.method === 'Page.getNavigationHistory') {
      return { currentIndex: 1, entries: [{ id: 10 }, { id: 11 }] } as T;
    }
    if (params.method === 'Page.navigateToHistoryEntry') {
      assert.equal(params.params.entryId, 10);
      cdp('Runtime.executionContextsCleared', {});
      created(21, 'main');
      created(22, 'child');
      created(23, 'child');
      cdp('Runtime.executionContextDestroyed', { executionContextId: 23 });
      cdp('Page.frameNavigated', { frame: restored, type: 'BackForwardCacheRestore' });
      created(24, 'nested');
      cdp('Page.lifecycleEvent', { frameId: 'main', loaderId: 'cached', name: 'networkIdle' });
    }
    if (params.method === 'Page.getFrameTree') {
      return { frameTree: { frame: restored, childFrames: [{ frame: child, childFrames: [{ frame: nested }] }] } } as T;
    }
    return result;
  };
  const order: string[] = [];
  page.on('framenavigated', f => order.push(f.url()));
  page.on('domcontentloaded', () => order.push('DOMContentLoaded'));
  page.on('load', () => order.push('load'));
  await page.goBack({ timeout: 1500 });
  assert.deepEqual(order, [restored.url, child.url, nested.url, 'DOMContentLoaded', 'load']);
  const frames = page.frames();
  assert.deepEqual(frames.map(f => f.url()), [restored.url, child.url, nested.url]);
  assert.equal(frames[2].parentFrame(), frames[1]);
  for (const f of frames) {
    await f.waitForLoadState('domcontentloaded', { timeout: 500 });
    await f.waitForLoadState('load', { timeout: 500 });
    assert.equal(await f.evaluate(() => true), true);
  }
  assert.deepEqual(commands('Runtime.evaluate').map(c => c.params.contextId), [21, 22, 24]);
  assert.equal(commands('Page.getFrameTree').length, 2);
  assert.equal(raw.filter(name => name === 'Page.frameNavigated').length, 1);
  assert.equal(raw.filter(name => name === 'Page.lifecycleEvent').length, 1);
  assert.equal(raw.includes('Page.frameAttached'), false);
});

test('캐시 복원 중 시작한 일반 탐색은 늦은 트리 응답과 무관하게 실제 로드까지 대기', { timeout: 4000 }, async t => {
  const { transport, wire, cdp, commands } = _fixture();
  t.after(() => transport.close());
  const page = await transport.open();
  const cached = { id: 'main', url: root.url + 'cached', loaderId: 'cached' };
  const next = { id: 'main', url: root.url + 'fresh', loaderId: 'fresh' };
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const call = wire.call;
  wire.call = async <T>(method: string, params: Params = {}) => {
    const result = await call<T>(method, params);
    if (params.method !== 'Page.getFrameTree') return result;
    await pending;
    return { frameTree: { frame: cached, childFrames: [{ frame: { id: 'old', url: root.url + 'old' } }] } } as T;
  };
  const loads: string[] = [];
  page.on('load', () => loads.push(page.url()));
  const fresh = page.waitForEvent('framenavigated', { predicate: f => f.url() === next.url, timeout: 1500 });
  cdp('Page.frameNavigated', { frame: cached, type: 'BackForwardCacheRestore' });
  cdp('Page.frameNavigated', { frame: next, type: 'Navigation' });
  await fresh;
  finish();
  await setImmediate();
  assert.deepEqual(loads, []);
  assert.deepEqual(page.frames().map(f => f.url()), [next.url]);
  assert.equal(commands('Page.getFrameTree').length, 2);
  const loaded = page.waitForEvent('load', { timeout: 1500 });
  cdp('Page.lifecycleEvent', { frameId: next.id, loaderId: next.loaderId, name: 'load' });
  await loaded;
  assert.deepEqual(loads, [next.url]);
});

test('하위 디버거 세션의 캐시 복원은 해당 세션과 문서에만 적용', { timeout: 4000 }, async t => {
  const { transport, cdp, commands } = _fixture();
  t.after(() => transport.close());
  const page = await transport.open();
  const navigated = page.waitForEvent('framenavigated', { timeout: 1500 });
  cdp('Target.attachedToTarget', { sessionId: 'child', targetInfo: frame, waitingForDebugger: true });
  const child = await navigated;
  const loads: string[] = [];
  page.on('load', () => loads.push(page.url()));
  const restored = { id: 'frame', parentId: 'main', url: frame.url, loaderId: 'document' };
  cdp('Page.frameNavigated', { frame: restored, type: 'BackForwardCacheRestore' }, 'child');
  await child.waitForLoadState('load', { timeout: 1500 });
  assert.deepEqual(commands('Page.getFrameTree').map(c => c.sessionId), [undefined, 'child', 'child']);
  cdp('Page.frameNavigated', {
    frame: { id: 'main', url: root.url, loaderId: 'not-current' }, type: 'BackForwardCacheRestore',
  });
  await setImmediate();
  assert.deepEqual(loads, []);
});

test('연속 캡처마다 화면 갱신을 유지하고 원래 JPEG 영역과 품질 보존', { timeout: 4000 }, async t => {
  const { transport, calls, commands } = _fixture();
  t.after(() => transport.close());
  const page = await transport.open();
  await page.setViewportSize({ width: 800, height: 600 });
  const clip = { x: 20, y: 30, width: 250, height: 150 };
  const first = await page.screenshot({ type: 'jpeg', clip });
  assert.deepEqual(first, Buffer.from([255, 216, 255]));
  await page.screenshot({ type: 'jpeg', quality: 85 });
  const sequence = ['Page.startScreencast', 'Runtime.evaluate', 'Page.captureScreenshot', 'Page.stopScreencast'];
  assert.deepEqual(calls.filter(c => c.method === 'cdp.send' && (
    sequence.includes(c.params.method) &&
    (c.params.method !== 'Runtime.evaluate' || (c.params.params as Params).expression === frameBarrierExpression)
  )).map(c => c.params.method), [...sequence, ...sequence]);
  assert.deepEqual(commands('Runtime.evaluate')
    .filter(c => (c.params as Params).expression === frameBarrierExpression)
    .map(c => c.params), [
    { expression: frameBarrierExpression, awaitPromise: true },
    { expression: frameBarrierExpression, awaitPromise: true },
  ]);
  assert.deepEqual(commands('Page.captureScreenshot').map(c => c.params), [
    { format: 'jpeg', quality: 80, clip: { ...clip, x: 30, y: 110, scale: 1 }, captureBeyondViewport: false },
    { format: 'jpeg', quality: 85, clip: { x: 10, y: 80, width: 800, height: 600, scale: 1 }, captureBeyondViewport: false },
  ]);
  assert.equal(commands('Page.bringToFront').length, 0);
});

test('캡처 실패 시 임시 스크린캐스트만 정리하고 기존 전송은 유지', { timeout: 4000 }, async t => {
  const { transport, wire, commands } = _fixture();
  t.after(() => transport.close());
  const page = await transport.open();
  await page.setViewportSize({ width: 800, height: 600 });
  const call = wire.call;
  let existing = false;
  wire.call = async <T>(method: string, params: Params = {}) => {
    const result = await call<T>(method, params);
    if (existing && params.method === 'Page.startScreencast') {
      throw new Error(JSON.stringify({ code: -32000, message: 'Screencast is already active' }));
    }
    if (!existing && params.method === 'Page.captureScreenshot') throw new Error('capture failed');
    return result;
  };
  await assert.rejects(page.screenshot({ type: 'jpeg' }), /capture failed/);
  assert.equal(commands('Page.stopScreencast').length, 1);
  existing = true;
  await page.screenshot({ type: 'jpeg' });
  assert.equal(commands('Page.captureScreenshot').length, 2);
  assert.equal(commands('Page.stopScreencast').length, 1);
  existing = false;
  wire.call = async <T>(method: string, params: Params = {}) => {
    const result = await call<T>(method, params);
    if (params.method === 'Runtime.evaluate' &&
      (params.params as Params).expression === frameBarrierExpression) {
      return { exceptionDetails: { text: 'frame wait failed' } } as T;
    }
    return result;
  };
  await assert.rejects(page.screenshot({ type: 'jpeg' }), /frame wait failed/);
  assert.equal(commands('Page.captureScreenshot').length, 2);
  assert.equal(commands('Page.stopScreencast').length, 2);
});

test('화면 갱신 공유: 입력 중 캡처가 끝나도 입력이 끝날 때까지 전송 유지', { timeout: 4000 }, async t => {
  const { transport, commands } = _fixture();
  t.after(() => transport.close());
  const page = await transport.open();
  await page.setViewportSize({ width: 800, height: 600 });
  let finishInput!: () => void;
  const input = transport.withFrameUpdates(() => new Promise<void>(resolve => { finishInput = resolve; }));
  await page.screenshot({ type: 'jpeg' });
  assert.equal(commands('Page.captureScreenshot').length, 1);
  assert.equal(commands('Page.startScreencast').length, 1);
  assert.equal(commands('Page.stopScreencast').length, 0);
  finishInput();
  await input;
  assert.equal(commands('Page.stopScreencast').length, 1);
});

test('감시가 기존 갱신을 인계받고 정확한 탭 프레임을 한 번만 ACK', async t => {
  const { transport, cdp, commands } = _fixture();
  t.after(() => transport.close());
  const page = await transport.open();
  await page.setViewportSize({ width: 800, height: 600 });
  let endAction!: () => void;
  const action = transport.withFrameUpdates(() => new Promise<void>(resolve => { endAction = resolve; }));
  await setImmediate();
  const changed = t.mock.fn(() => {});
  const watch = await transport.watchFrames(changed);
  assert.equal(watch.owned, true);
  assert.deepEqual(commands('Page.startScreencast').map(command => command.params.everyNthFrame), [10_000, 1]);
  assert.equal(commands('Page.stopScreencast').length, 1);
  cdp('Page.screencastFrame', { sessionId: 2, data: '', metadata: {} }, undefined, 88);
  cdp('Page.screencastFrame', { sessionId: 3, data: '', metadata: {} });
  assert.equal(commands('Page.screencastFrameAck').length, 0);
  await delay(70);
  assert.equal(changed.mock.callCount(), 1);
  assert.deepEqual(commands('Page.screencastFrameAck').map(command => command.params.sessionId), [3]);
  await page.screenshot({ type: 'jpeg', clip: { x: 1, y: 2, width: 10, height: 20 } });
  assert.deepEqual(commands('Page.startScreencast').map(command => command.params.everyNthFrame), [10_000, 1, 10_000, 1]);
  assert.equal(commands('Page.stopScreencast').length, 3);
  await watch.stop();
  assert.equal(commands('Page.stopScreencast').length, 3);
  endAction();
  await action;
  assert.equal(commands('Page.stopScreencast').length, 4);
});

test('외부 스크린캐스트 프레임은 기존 경로로 전달하며 감시 종료가 전송을 멈추지 않음', async t => {
  const { transport, cdp, commands } = _fixture(command => {
    if (command === 'Page.startScreencast') {
      throw new Error(JSON.stringify({ code: -32000, message: 'Screencast is already active' }));
    }
  });
  t.after(() => transport.close());
  await transport.open();
  const changed = t.mock.fn(() => {});
  const watch = await transport.watchFrames(changed);
  assert.equal(watch.owned, false);
  cdp('Page.screencastFrame', { sessionId: 4, data: '', metadata: {} });
  await setImmediate();
  assert.equal(changed.mock.callCount(), 1);
  // 소유하지 않은 프레임은 Playwright의 원래 ACK가 처리.
  assert.deepEqual(commands('Page.screencastFrameAck').map(command => command.params.sessionId), [4]);
  await watch.stop();
  assert.equal(commands('Page.stopScreencast').length, 0);
});

test('일반 스크린샷 동안 감시 영상을 일시 정지하고 정확한 캡처 후 복원', async t => {
  const { transport, cdp, calls, commands } = _fixture();
  t.after(() => transport.close());
  const page = await transport.open();
  await page.setViewportSize({ width: 800, height: 600 });
  const watch = await transport.watchFrames(() => {});
  const capture = () => page.screenshot({ type: 'jpeg', clip: { x: 1, y: 2, width: 10, height: 20 } });
  cdp('Page.screencastFrame', { sessionId: 5, data: '', metadata: {} });
  await capture();
  const barriers = commands('Runtime.evaluate').filter(command => command.params.expression === frameBarrierExpression);
  assert.equal(barriers.length, 1);
  assert.deepEqual(calls.filter(call => ['Page.startScreencast', 'Page.stopScreencast', 'Page.captureScreenshot'].includes(call.params.method))
    .map(call => call.params.method), [
    'Page.startScreencast', 'Page.stopScreencast', 'Page.startScreencast', 'Page.captureScreenshot',
    'Page.stopScreencast', 'Page.startScreencast',
  ]);
  assert.equal(commands('Page.screencastFrameAck').length, 0);
  await watch.stop();
});

test('정확한 캡처 중 감시가 종료되면 감시 영상을 재시작하지 않음', async t => {
  let finish!: () => void;
  const blocked = new Promise<void>(resolve => { finish = resolve; });
  const { transport, commands } = _fixture(command => {
    if (command === 'Page.captureScreenshot') return blocked;
  });
  t.after(() => transport.close());
  const page = await transport.open();
  await page.setViewportSize({ width: 800, height: 600 });
  const watch = await transport.watchFrames(() => {});
  const capture = page.screenshot({ type: 'jpeg' });
  await setImmediate();
  assert.equal(commands('Page.captureScreenshot').length, 1);
  await watch.stop();
  finish();
  await capture;
  assert.deepEqual(commands('Page.startScreencast').map(command => command.params.everyNthFrame), [1, 10_000]);
  assert.equal(commands('Page.stopScreencast').length, 2);
});

test('종료된 탭은 화면 갱신을 시작하지 않음', async t => {
  const { transport, emit, commands } = _fixture();
  await transport.open();
  emit('detach', { tabId });
  const action = t.mock.fn(async () => {});

  await assert.rejects(transport.withFrameUpdates(action), /Connection to tab 7 has been closed\./);
  assert.equal(action.mock.callCount(), 0);
  assert.equal(commands('Page.startScreencast').length, 0);
  assert.equal(commands('Page.stopScreencast').length, 0);
});

test('화면 갱신 공유: 시작 실패를 두 요청에 전달하고 다음 요청에서 재시작', async t => {
  let failStart = true;
  const { transport, commands } = _fixture(command => {
    if (command === 'Page.startScreencast' && failStart) throw new Error('start failed');
  });
  t.after(() => transport.close());
  await transport.open();
  const action = t.mock.fn(async () => 'done');
  await Promise.all([
    assert.rejects(transport.withFrameUpdates(action), /start failed/),
    assert.rejects(transport.withFrameUpdates(action), /start failed/),
  ]);
  assert.equal(action.mock.callCount(), 0);
  assert.equal(commands('Page.startScreencast').length, 1);
  assert.equal(commands('Page.stopScreencast').length, 0);
  failStart = false;
  assert.equal(await transport.withFrameUpdates(action), 'done');
  assert.equal(commands('Page.startScreencast').length, 2);
  assert.equal(commands('Page.stopScreencast').length, 1);
});

test('화면 갱신 공유: 입력 실패 후 종료 응답을 기다린 뒤 다음 입력 시작', { timeout: 4000 }, async t => {
  let finishStop!: () => void;
  const stopping = new Promise<void>(resolve => { finishStop = resolve; });
  const { transport, commands } = _fixture(command => {
    if (command === 'Page.stopScreencast') return stopping;
  });
  t.after(() => transport.close());
  await transport.open();
  const failed = assert.rejects(transport.withFrameUpdates(async () => { throw new Error('input failed'); }), /input failed/);
  await setImmediate();
  assert.equal(commands('Page.stopScreencast').length, 1);
  const action = t.mock.fn(async () => 'next');
  const next = transport.withFrameUpdates(action);
  await setImmediate();
  assert.equal(commands('Page.startScreencast').length, 1);
  assert.equal(action.mock.callCount(), 0);
  finishStop();
  await failed;
  assert.equal(await next, 'next');
  assert.equal(commands('Page.startScreencast').length, 2);
  assert.equal(commands('Page.stopScreencast').length, 2);
});

test('하위 프레임 안의 워커까지 자동 연결하고 세션별 분리 처리', async t => {
  const { transport, cdp, commands } = _fixture();
  t.after(() => transport.close());
  const page = await transport.open();
  const navigated = page.waitForEvent('framenavigated', { timeout: 1500 });
  cdp('Target.attachedToTarget', { sessionId: 'child', targetInfo: frame, waitingForDebugger: true });
  const child = await navigated;
  assert.equal(child.url(), frame.url);
  const created = page.waitForEvent('worker', { timeout: 1500 });
  const worker = { targetId: 'worker', type: 'worker', url: 'https://frame.test/task.js', parentFrameId: 'frame' };
  cdp('Target.attachedToTarget', { sessionId: 'nested', targetInfo: worker, waitingForDebugger: true }, 'child');
  assert.equal((await created).url(), worker.url);
  const autoAttach = commands('Target.setAutoAttach');
  assert.deepEqual(autoAttach.map(c => c.sessionId), [undefined, 'child', 'nested']);
  assert.ok(autoAttach.every(c => c.params.flatten && c.params.autoAttach));
  assert.deepEqual(commands('Runtime.runIfWaitingForDebugger').map(c => c.sessionId), [undefined, 'child', 'nested']);
  cdp('Target.detachedFromTarget', { sessionId: 'nested' }, 'child');
  const detached = page.waitForEvent('framedetached', { timeout: 1500 });
  cdp('Target.detachedFromTarget', { sessionId: 'child' });
  assert.equal(await detached, child);
  assert.equal(page.workers().length, 0);
});

test('외부 디버거 해제와 연결 종료는 탭을 닫지 않으며 명시적 페이지 종료만 탭 닫기 요청', async () => {
  for (const event of ['detach', 'disconnect', 'removed', 'close']) {
    const { transport, emit, calls, listeners } = _fixture();
    const page = await transport.open();
    const closed = page.waitForEvent('close', { timeout: 1500 });
    if (event === 'close') await page.close();
    else emit(event, event === 'disconnect' ? {} : { tabId });
    await closed;
    assert.equal(transport.connected, false);
    assert.equal(listeners.size, 0);
    assert.equal(calls.filter(c => c.method === 'tabs.close').length, event === 'close' ? 1 : 0);
  }
});

test('디버거 연결 중 해제 시 늦은 응답을 무시하고 구독 정리', async () => {
  const { transport, wire, emit, listeners } = _fixture();
  wire.call = async () => {
    await Promise.resolve();
    emit('detach', { tabId });
    return { targetInfo: root } as never;
  };
  await assert.rejects(transport.open());
  assert.equal(transport.connected, false);
  assert.equal(listeners.size, 0);
});

test('goto는 waitUntil에 맞춰 대기하고 기본값은 load 완료', { timeout: 4000 }, async t => {
  const { wire, cdp, commands } = _fixture();
  const handle = await openTab(
    wire, { id: tabId, windowId: 1, active: true },
    { write() {}, emitImage() {}, emitAudio() {} },
    { async read() { return []; }, async readText() { return ''; }, async write() {}, async writeText() {} },
    async () => {},
  );
  t.after(() => handle.dispose());
  const call = wire.call;
  const loaderIds: string[] = [];
  wire.call = async <T>(method: string, params: Params = {}) => {
    const result = await call<T>(method, params);
    if (method === 'cdp.send' && params.method === 'Page.navigate') {
      const loaderId = `navigation-${loaderIds.length + 1}`;
      loaderIds.push(loaderId);
      cdp('Page.frameNavigated', {
        frame: { id: 'main', loaderId, url: params.params.url },
      });
      return { frameId: 'main', loaderId } as T;
    }
    return result;
  };

  await handle.tab.goto('https://early.test/', { waitUntil: 'commit' });
  assert.equal(commands('Page.navigate').length, 1);

  let defaultGotoFinished = false;
  const defaultGoto = handle.tab.goto('https://default.test/').then(() => { defaultGotoFinished = true; });
  await setImmediate();
  assert.equal(defaultGotoFinished, false);
  cdp('Page.lifecycleEvent', {
    frameId: 'main', loaderId: loaderIds[1], name: 'load', timestamp: 1,
  });
  await defaultGoto;
  assert.equal(defaultGotoFinished, true);
  assert.equal(commands('Page.navigate').length, 2);
});

test('PDF 주 문서 전환 중 디버거만 종료된 경우에 한해 탐색 재실행 없이 재연결', { timeout: 5000 }, async () => {
  const url = 'blob:https://main.test/4aa66ca5-9349-4881-b188-29144240989b';
  for (const scenario of ['viewer', 'childPdf', 'canceled', 'removed']) {
    const { wire, emit, cdp, listeners, commands } = _fixture();
    const recovered: string[] = [];
    const handle = await openTab(
      wire, { id: tabId, windowId: 1, active: true },
      { write() {}, emitImage() {}, emitAudio() {} },
      { async read() { return []; }, async readText() { return ''; }, async write() {}, async writeText() {} },
      async committed => { recovered.push(committed); },
    );
    const call = wire.call;
    wire.call = async <T>(method: string, params: Params = {}) => {
      const result = await call<T>(method, params);
      if (params.method !== 'Page.navigate') return result;
      const childPdf = scenario === 'childPdf';
      cdp('Page.frameNavigated', {
        frame: { id: 'main', loaderId: 'document2', url, mimeType: childPdf ? 'text/html' : 'application/pdf' },
      });
      cdp('Page.frameAttached', { frameId: 'child', parentFrameId: 'main' });
      cdp('Page.frameNavigated', {
        frame: { id: 'child', parentId: 'main', loaderId: 'viewer', url: 'about:blank', mimeType: childPdf ? 'application/pdf' : 'text/html' },
      });
      emit('detach', { tabId, reason: scenario === 'canceled' ? 'canceled_by_user' : 'target_closed' });
      if (scenario === 'removed') emit('removed', { tabId });
      return { frameId: 'main', loaderId: 'document2' } as T;
    };
    try {
      const navigation = handle.tab.goto(url);
      if (scenario === 'viewer') await navigation;
      else await assert.rejects(navigation, /Target page, context or browser has been closed/);
      assert.deepEqual(recovered, scenario === 'viewer' ? [url] : []);
      assert.equal(commands('Page.navigate').length, 1);
    } finally {
      await handle.dispose();
    }
    assert.equal(listeners.size, 0);
  }
});
