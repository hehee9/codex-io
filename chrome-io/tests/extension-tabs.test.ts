/** @description 별도 브라우저 없이 Chrome 탭 수명과 디버거 이벤트 경계 검증 */
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { NativeTab, Params, WireEvent } from '../src/contracts.js';
import { startPort } from '../src/extension/port.js';

const listeners: Record<string, (...args: any[]) => void> = {};
const events: { clientId: string; payload: WireEvent }[] = [];
const tabs = new Map<number, NativeTab>();
const windows = new Map<number, { id: number; focused: boolean; state: string; type?: string; incognito?: boolean }>();
const groups = new Map<number, { id: number; windowId: number; title?: string; color?: string; collapsed?: boolean; shared?: boolean }>();
const attached = new Set<number>();
const commands: Params[] = [];
const favicons: { tabId: number; active: boolean }[] = [];
let nextId = 10;
let failGrouping = false;

function _event(name: string) {
  return { addListener(listener: (...args: any[]) => void) { listeners[name] = listener; } };
}
function _tab(windowId: number, active = true): NativeTab {
  const tab = { id: ++nextId, windowId, active, url: 'about:blank', groupId: -1 };
  tabs.set(tab.id, tab);
  return tab;
}

const browser = {
  alarms: { onAlarm: _event('alarm'), create() {}, clear() {} },
  storage: { local: { get: async () => ({ profileId: 'profile' }) } },
  runtime: {
    onInstalled: _event('install'), onStartup: _event('startup'),
    connectNative() {
      return {
        onMessage: _event('message'), onDisconnect: _event('disconnect'),
        postMessage(frame: Params) {
          if (frame.chunk) events.push(JSON.parse(Buffer.from(frame.chunk, 'base64').toString()));
        },
      };
    },
  },
  windows: {
    onRemoved: _event('windowRemoved'),
    getAll: async () => [...windows.values()].map(win => ({
      ...win, tabs: [...tabs.values()].filter(tab => tab.windowId === win.id),
    })),
    async create({ focused, state, url }: Params) {
      assert.equal(url, 'about:blank');
      const win = { id: ++nextId, focused, state, type: 'normal', incognito: false };
      windows.set(win.id, win);
      return { ...win, tabs: [_tab(win.id)] };
    },
    async update(id: number, { state }: Params) { windows.get(id)!.state = state; },
  },
  tabGroups: {
    query: async ({ windowId, shared }: Params) => [...groups.values()].filter(group =>
      (windowId === undefined || group.windowId === windowId) &&
      (shared === undefined || (group.shared ?? false) === shared)),
    async update(id: number, changes: Params) { Object.assign(groups.get(id)!, changes); },
  },
  tabs: {
    onRemoved: _event('removed'), onReplaced: _event('replaced'), onUpdated: _event('updated'),
    async create({ windowId, active }: Params) { return _tab(windowId, active); },
    async query({ groupId }: Params) { return [...tabs.values()].filter(tab => tab.groupId === groupId); },
    async group({ tabIds, groupId, createProperties }: Params) {
      if (failGrouping) throw new Error('group failed');
      const tab = tabs.get(tabIds)!;
      if (groupId === undefined) {
        groupId = ++nextId;
        groups.set(groupId, { id: groupId, windowId: createProperties.windowId });
      }
      tab.groupId = groupId;
      return groupId;
    },
    async remove(id: number) {
      const groupId = tabs.get(id)?.groupId;
      assert.ok(tabs.delete(id));
      if (groupId !== undefined && ![...tabs.values()].some(tab => tab.groupId === groupId)) groups.delete(groupId);
      attached.delete(id);
      listeners.removed(id);
    },
  },
  scripting: {
    executeScript({ target, world, injectImmediately, args }: Params) {
      assert.deepEqual(target, { tabId: target.tabId });
      assert.equal(world, 'ISOLATED');
      assert.equal(injectImmediately, true);
      favicons.push({ tabId: target.tabId, active: args[0] });
      if (tabs.get(target.tabId)?.url === 'chrome://settings/') return Promise.reject(new Error('Cannot access a chrome:// URL'));
      return Promise.resolve([]);
    },
  },
  debugger: {
    onEvent: _event('cdp'), onDetach: _event('detach'),
    async attach({ tabId }: Params, version: string) {
      assert.equal(version, '1.3');
      if (attached.has(tabId)) throw new Error('Another debugger is attached');
      attached.add(tabId);
    },
    async detach({ tabId }: Params) { assert.ok(attached.delete(tabId)); },
    async sendCommand(target: Params, method: string, params?: Params) {
      commands.push({ target, method, params });
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: String(target.tabId) } };
      if (method === 'Page.navigate') throw new Error('Connection lost after sending');
      return { value: 42 };
    },
  },
};
Object.assign(globalThis, { chrome: browser });
const { tabCommand, canControl, owns, releaseAll, releaseClient } = await import('../src/extension/tabs.js');
startPort(() => {}, releaseAll);
await setImmediate();

afterEach(async () => {
  releaseAll();
  await setImmediate();
  assert.equal(attached.size, 0);
  windows.clear();
  tabs.clear();
  groups.clear();
  failGrouping = false;
  commands.length = events.length = favicons.length = 0;
});

test('제어 파비콘은 실제 연결과 새 문서에만 표시하고 사용자 해제와 인계 시 복원한다', async () => {
  const { id: tabId } = await tabCommand('A', 'tabs.new', {}) as NativeTab;
  await tabCommand('A', 'tabs.list', {});
  listeners.updated(tabId, { status: 'complete' });
  assert.deepEqual(favicons, []);
  await tabCommand('A', 'tabs.attach', { tabId });
  await tabCommand('A', 'tabs.attach', { tabId });
  listeners.updated(tabId, { favIconUrl: 'data:image/svg+xml,' });
  listeners.updated(tabId, { status: 'complete' });
  attached.delete(tabId);
  listeners.detach({ tabId }, 'canceled_by_user');
  listeners.updated(tabId, { status: 'complete' });
  assert.deepEqual(favicons, [{ tabId, active: true }, { tabId, active: true }, { tabId, active: false }]);

  favicons.length = 0;
  await tabCommand('A', 'tabs.attach', { tabId });
  await tabCommand('A', 'tabs.mark', { tabId, mark: 'handoff' });
  await tabCommand('A', 'tabs.end', {});
  listeners.updated(tabId, { status: 'complete' });
  assert.ok(owns('A', tabId));
  assert.deepEqual(favicons, [{ tabId, active: true }, { tabId, active: false }]);
});

test('파비콘 실행이 차단된 문서에서도 디버거 제어와 호스트 종료 처리를 유지한다', async () => {
  const tab = _tab(1);
  tab.url = 'chrome://settings/';
  const tabId = tab.id;
  await tabCommand('A', 'tabs.attach', { tabId });
  assert.deepEqual(await tabCommand('A', 'cdp.send', { tabId, method: 'Runtime.evaluate' }), { value: 42 });
  releaseAll();
  await setImmediate();
  assert.deepEqual(favicons, [{ tabId, active: true }, { tabId, active: false }]);
  assert.ok(canControl('B', tabId));
});

test('기존 창에서 세션별 그룹을 만들고 이름을 바꾸며 사용자 그룹은 건드리지 않는다', async () => {
  windows.set(1, { id: 1, focused: true, state: 'normal', type: 'normal', incognito: false });
  const user = _tab(1);
  user.groupId = 7;
  groups.set(7, { id: 7, windowId: 1, title: '같은 이름' });
  const first = await tabCommand('A', 'tabs.new', { sessionName: '같은 이름' }) as NativeTab;
  const second = await tabCommand('A', 'tabs.new', {}) as NativeTab;
  const other = await tabCommand('B', 'tabs.new', {}) as NativeTab;
  assert.equal(first.windowId, 1);
  assert.equal(first.active, false);
  assert.equal(second.groupId, first.groupId);
  assert.notEqual(first.groupId, 7);
  assert.notEqual(other.groupId, first.groupId);
  assert.deepEqual(groups.get(first.groupId!), {
    id: first.groupId, windowId: 1, title: '같은 이름', color: 'grey', collapsed: false,
  });
  assert.equal(groups.get(other.groupId!)?.title, 'Chrome IO');
  await tabCommand('A', 'session.name', { name: '새 이름' });
  assert.equal(groups.get(first.groupId!)?.title, '새 이름');
  assert.equal(groups.get(7)?.title, '같은 이름');
  assert.equal(groups.get(other.groupId!)?.title, 'Chrome IO');
  await tabCommand('A', 'tabs.end', {});
  assert.ok(tabs.has(user.id));
  assert.ok(tabs.has(other.id));
});

test('마지막 탭을 닫거나 사용자 탭이 들어간 그룹은 다시 사용하지 않는다', async () => {
  windows.set(1, { id: 1, focused: true, state: 'normal', type: 'normal', incognito: false });
  _tab(1);
  const first = await tabCommand('A', 'tabs.new', {}) as NativeTab;
  await tabCommand('A', 'tabs.close', { tabId: first.id });
  assert.equal(groups.has(first.groupId!), false);
  const next = await tabCommand('A', 'tabs.new', {}) as NativeTab;
  assert.notEqual(next.groupId, first.groupId);
  const user = _tab(1);
  user.groupId = next.groupId;
  await tabCommand('A', 'session.name', { name: '변경' });
  assert.equal(groups.get(next.groupId!)?.title, 'Chrome IO');
  const third = await tabCommand('A', 'tabs.new', {}) as NativeTab;
  assert.notEqual(third.groupId, next.groupId);
  assert.equal(groups.get(third.groupId!)?.title, '변경');
  await tabCommand('A', 'tabs.end', {});
  assert.ok(tabs.has(user.id));
});

test('그룹 생성 실패 후에도 생성한 임시 탭을 턴 종료 때 정리한다', async () => {
  windows.set(1, { id: 1, focused: true, state: 'normal', type: 'normal', incognito: false });
  const user = _tab(1);
  failGrouping = true;
  await assert.rejects(tabCommand('A', 'tabs.new', {}), /group failed/);
  await tabCommand('A', 'tabs.end', {});
  assert.deepEqual([...tabs.keys()], [user.id]);
});

test('포커스 창을 우선하고 없으면 최근 사용한 일반 창을 선택한다', async () => {
  windows.set(1, { id: 1, focused: true, state: 'normal', type: 'normal', incognito: false });
  windows.set(2, { id: 2, focused: false, state: 'normal', type: 'normal', incognito: false });
  const older = _tab(1);
  const newer = _tab(2);
  older.lastAccessed = 10;
  newer.lastAccessed = 20;
  const focused = await tabCommand('A', 'tabs.new', {}) as NativeTab;
  assert.equal(focused.windowId, 1);
  windows.get(1)!.focused = false;
  const recent = await tabCommand('A', 'tabs.new', {}) as NativeTab;
  assert.equal(recent.windowId, 2);
  assert.notEqual(recent.groupId, focused.groupId);
  const explicit = await tabCommand('A', 'tabs.new', { window: { windowId: '1' } }) as NativeTab;
  assert.equal(explicit.groupId, focused.groupId);
});

test('공유된 그룹은 이름을 바꾸거나 추가 탭에 재사용하지 않는다', async () => {
  windows.set(1, { id: 1, focused: true, state: 'normal', type: 'normal', incognito: false });
  _tab(1);
  const first = await tabCommand('A', 'tabs.new', {}) as NativeTab;
  groups.get(first.groupId!)!.shared = true;
  await tabCommand('A', 'session.name', { name: '새 이름' });
  assert.equal(groups.get(first.groupId!)?.title, 'Chrome IO');
  const second = await tabCommand('A', 'tabs.new', {}) as NativeTab;
  assert.notEqual(second.groupId, first.groupId);
});

test('다른 세션의 전용 창과 비공개 창 및 팝업은 기본 창에서 제외한다', async () => {
  const privateWindow = { id: 1, focused: true, state: 'normal', type: 'normal', incognito: true };
  windows.set(1, privateWindow);
  windows.set(2, { id: 2, focused: false, state: 'normal', type: 'popup', incognito: false });
  _tab(1);
  _tab(2);
  const a = await tabCommand('A', 'tabs.new', {}) as NativeTab;
  assert.notEqual(a.windowId, 1);
  assert.notEqual(a.windowId, 2);
  const b = await tabCommand('B', 'tabs.new', {}) as NativeTab;
  assert.notEqual(b.windowId, a.windowId);
});

test('동시 연결은 한 클라이언트만 허용하고 디버거 충돌 뒤 신규 예약을 반환한다', async () => {
  const tabId = _tab(1).id;
  attached.add(tabId);
  await assert.rejects(tabCommand('A', 'tabs.attach', { tabId }), /Another debugger/);
  assert.ok(canControl('B', tabId));
  attached.delete(tabId);
  const [first, second] = await Promise.allSettled([
    tabCommand('A', 'tabs.attach', { tabId }), tabCommand('B', 'tabs.attach', { tabId }),
  ]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.status, 'rejected');
  assert.equal(canControl('B', tabId), false);
  await tabCommand('B', 'tabs.detach', { tabId });
  await assert.rejects(tabCommand('B', 'tabs.close', { tabId }), /does not control tab/);
  await assert.rejects(tabCommand('B', 'cdp.send', { tabId, method: 'Runtime.evaluate' }), /does not control tab/);
  assert.deepEqual(await tabCommand('A', 'tabs.attach', { tabId }), { targetInfo: { targetId: String(tabId) } });
  await tabCommand('A', 'tabs.release', { tabId });
  assert.ok(canControl('B', tabId));
  assert.ok(tabs.has(tabId));
});

test('중첩 디버거 이벤트와 명령을 세션별로 전달하고 끊긴 명령은 재시도하지 않는다', async () => {
  const tabId = _tab(1).id;
  await tabCommand('A', 'tabs.attach', { tabId });
  listeners.cdp({ tabId }, 'Target.attachedToTarget', { sessionId: 'frame', targetInfo: { targetId: 'f' } });
  listeners.cdp({ tabId, sessionId: 'frame' }, 'Target.attachedToTarget', { sessionId: 'worker', targetInfo: { targetId: 'w' } });
  listeners.cdp({ tabId, sessionId: 'worker' }, 'Runtime.consoleAPICalled', { type: 'info' });
  assert.equal(events.length, 3);
  assert.deepEqual(events[2], {
    clientId: 'A', payload: { event: 'cdp', params: {
      method: 'Runtime.consoleAPICalled', params: { type: 'info' }, source: { tabId, sessionId: 'worker', targetId: 'w' },
    } },
  });
  const params = { expression: '42' };
  const target = { tabId, sessionId: 'worker' };
  assert.deepEqual(await tabCommand('A', 'cdp.send', { ...target, method: 'Runtime.evaluate', params }), { value: 42 });
  assert.deepEqual(commands.at(-1), { target, method: 'Runtime.evaluate', params });
  await assert.rejects(tabCommand('A', 'cdp.send', { tabId, method: 'Page.navigate' }), /Connection lost/);
  assert.equal(commands.filter(command => command.method === 'Page.navigate').length, 1);
  attached.delete(tabId);
  listeners.detach({ tabId }, 'canceled_by_user');
  assert.deepEqual(events.at(-1)?.payload, { event: 'detach', params: { tabId, reason: 'canceled_by_user' } });
  await assert.rejects(tabCommand('A', 'cdp.send', { tabId, method: 'Page.reload' }), /debugger is detached/);
  await tabCommand('A', 'tabs.attach', { tabId });
  await tabCommand('A', 'tabs.detach', { tabId });
  assert.ok(owns('A', tabId));
  await tabCommand('A', 'tabs.close', { tabId });
  assert.deepEqual(events.at(-1)?.payload, { event: 'removed', params: { tabId } });
  assert.equal(owns('A', tabId), false);
});

test('턴 종료 시 마지막 표시를 적용하고 사용자 탭과 다른 세션은 보존한다', async () => {
  const user = _tab(1);
  await tabCommand('A', 'tabs.attach', { tabId: user.id });
  const spare = await tabCommand('A', 'tabs.new', {}) as NativeTab;
  const handoff = await tabCommand('A', 'tabs.new', {}) as NativeTab;
  const result = await tabCommand('A', 'tabs.new', {}) as NativeTab;
  const other = await tabCommand('B', 'tabs.new', {}) as NativeTab;
  await tabCommand('A', 'tabs.attach', { tabId: handoff.id });
  await tabCommand('A', 'tabs.mark', { tabId: handoff.id, mark: 'deliverable' });
  await tabCommand('A', 'tabs.mark', { tabId: handoff.id, mark: 'handoff' });
  await tabCommand('A', 'tabs.mark', { tabId: result.id, mark: 'handoff' });
  await tabCommand('A', 'tabs.mark', { tabId: result.id, mark: 'deliverable' });
  await tabCommand('A', 'tabs.end', {});
  assert.equal(tabs.has(spare.id), false);
  assert.equal(attached.size, 0);
  assert.ok(owns('A', handoff.id) && owns('B', other.id));
  assert.ok(canControl('B', user.id) && canControl('B', result.id));
  await tabCommand('A', 'tabs.attach', { tabId: handoff.id });
  await tabCommand('A', 'tabs.end', {});
  assert.deepEqual([...tabs.keys()], [user.id, result.id, other.id]);
});

test('창 표시 변경에서 기존 창과 사용자 탭이 추가된 창은 제외한다', async () => {
  windows.set(1, { id: 1, focused: true, state: 'normal', type: 'normal', incognito: false });
  const user = _tab(1);
  user.groupId = 7;
  groups.set(7, { id: 7, windowId: 1, title: '기존 그룹' });
  await tabCommand('A', 'session.name', { name: '세션 이름' });
  const own = await tabCommand('A', 'tabs.new', { window: { newWindow: true, windowName: '전용 창' } }) as NativeTab;
  assert.equal(windows.get(own.windowId)?.focused, false);
  const named = await tabCommand('A', 'tabs.new', { window: { newWindow: true, windowName: ' 새 창 ' } }) as NativeTab;
  const existing = await tabCommand('A', 'tabs.new', { window: { windowId: '1' }, visible: false }) as NativeTab;
  assert.equal(existing.windowId, 1);
  assert.equal(existing.active, false);
  _tab(named.windowId);
  const inventory = await tabCommand('B', 'tabs.list', {}) as NativeTab[];
  assert.equal(inventory[0].tabGroup, '기존 그룹');
  assert.equal(inventory[0].claimStatus, 'unclaimed');
  assert.equal(inventory.find(tab => tab.id === own.id)?.claimStatus, 'otherSession');
  const list = await tabCommand('A', 'windows.list', {}) as Params[];
  assert.deepEqual(list.map(win => win.name), [undefined, '전용 창', '새 창']);
  assert.equal(list[1].tabs[0].claimStatus, 'thisSession');
  windows.get(own.windowId)!.state = 'maximized';
  await tabCommand('A', 'visibility.set', { visible: false });
  assert.equal(await tabCommand('A', 'visibility.get', {}), false);
  assert.deepEqual([...windows.values()].map(win => win.state), ['normal', 'minimized', 'normal']);
  await tabCommand('A', 'visibility.set', { visible: true });
  assert.equal(windows.get(own.windowId)?.state, 'maximized');
});

test('디버거 연결 중 클라이언트가 종료되면 해당 워커가 만든 임시 탭만 닫는다', async () => {
  const created = await tabCommand('A', 'tabs.new', {}) as NativeTab;
  const user = _tab(1);
  await tabCommand('A', 'tabs.attach', { tabId: user.id });
  const result = await tabCommand('A', 'tabs.new', {}) as NativeTab;
  const handoff = await tabCommand('A', 'tabs.new', {}) as NativeTab;
  await tabCommand('A', 'tabs.mark', { tabId: result.id, mark: 'deliverable' });
  const other = _tab(1);
  await tabCommand('B', 'tabs.attach', { tabId: other.id });
  const otherTemporary = await tabCommand('B', 'tabs.new', {}) as NativeTab;
  const opening = tabCommand('A', 'tabs.attach', { tabId: created.id });
  const marking = tabCommand('A', 'tabs.mark', { tabId: handoff.id, mark: 'handoff' });
  await Promise.resolve();
  releaseClient('A');
  await Promise.all([opening, marking]);
  await setImmediate();
  assert.equal(tabs.has(created.id), false);
  for (const tab of [user, result, handoff]) assert.ok(tabs.has(tab.id) && canControl('B', tab.id));
  assert.ok(owns('B', otherTemporary.id));
  assert.deepEqual([...attached], [other.id]);
  releaseAll();
  await setImmediate();
  assert.deepEqual([...tabs.keys()], [user.id, result.id, handoff.id, other.id, otherTemporary.id]);
  assert.ok(canControl('A', otherTemporary.id));
  assert.equal(attached.size, 0);
});

test('다음 브라우저 작업 전에 워커가 종료되면 인계한 탭을 보존하고 새 작업이 시작되면 임시 탭으로 처리한다', async () => {
  for (const id of ['idle', 'active']) {
    const { id: tabId } = await tabCommand(id, 'tabs.new', {}) as NativeTab;
    await tabCommand(id, 'tabs.mark', { tabId, mark: 'handoff' });
    await tabCommand(id, 'tabs.end', {});
    await tabCommand(id, 'tabs.end', {});
    assert.ok(owns(id, tabId));
    if (id === 'active') await tabCommand(id, 'tabs.attach', { tabId });
    releaseClient(id);
    await setImmediate();
    assert.equal(tabs.has(tabId), id === 'idle');
    assert.equal(owns(id, tabId), false);
  }
});

test('새 창과 탭 생성 응답을 기다리던 중 연결이 끊기면 워커 종료와 호스트 종료를 구분한다', async () => {
  for (const window of [{ newWindow: true, windowName: '작업' }, { windowId: '1' }]) {
    for (const source of ['client', 'host']) {
      const before = tabs.size;
      const opening = tabCommand('A', 'tabs.new', { window });
      await Promise.resolve();
      assert.equal(tabs.size, before + 1);
      const tabId = nextId;
      if (source === 'client') releaseClient('A');
      else releaseAll();
      await assert.rejects(opening, /The client connection was lost\./);
      await setImmediate();
      assert.equal(tabs.has(tabId), source === 'host');
      assert.equal(owns('A', tabId), false);
    }
  }
});
