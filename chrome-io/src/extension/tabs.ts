/** @description 클라이언트별 탭 소유권, 임시 탭 정리, Chrome 디버거 연결 관리 */
import type { BrowserDesktop as B } from '../chrome-api.js';
import type { NativeTab, Params } from '../contracts.js';
import { setControlFavicon } from './favicon.js';
import { post } from './port.js';




/* =================================== 전역 상수/변수 =================================== */


interface Client {
  id: string;
  pending: Promise<void>;
  activeTurn: boolean;
  groups: Map<number, number>;
  name?: string;
  visible?: boolean;
}
interface Claim {
  client: Client;
  created: boolean;
  mark?: 'handoff' | 'deliverable';
  children?: Map<string, { targetId: string; parent?: string }>;
}
interface ToolWindow {
  client: Client;
  name?: string;
  restore?: chrome.windows.Window['state'];
}

const clients = new Map<string, Client>();
const claims = new Map<number, Claim>();
const toolWindows = new Map<number, ToolWindow>();




/* =================================== 헬퍼/유틸 =================================== */


/** @description 디버거 연결 여부와 무관한 탭 소유자 조회 */
export function ownerOf(tabId: number): string | undefined {
  return claims.get(tabId)?.client.id;
}
/** @description 미점유 탭 또는 현재 클라이언트의 탭인지 확인 */
export function canControl(clientId: string, tabId: number): boolean {
  const owner = ownerOf(tabId);
  return owner === undefined || owner === clientId;
}
/** @description 현재 클라이언트의 탭인지 확인 */
export function owns(clientId: string, tabId: number): boolean {
  return ownerOf(tabId) === clientId;
}
/** @description 연결이 바뀐 경우를 포함한 소유권 검증 */
function _owned(client: Client, tabId: number): Claim {
  const claim = claims.get(tabId);
  if (claim?.client !== client) throw new Error(`This session does not control tab ${tabId}.`);
  return claim;
}
/** @description 조회 클라이언트 기준의 탭 점유 상태 */
function _status(clientId: string, tabId: number): NativeTab['claimStatus'] {
  const owner = ownerOf(tabId);
  return owner === undefined ? 'unclaimed' : owner === clientId ? 'thisSession' : 'otherSession';
}


/** @description 창별 활성 탭 구분을 위해 포커스가 있는 창부터 조회 */
async function _windows() {
  const windows = await chrome.windows.getAll({ populate: true });
  return windows.sort((a, b) => Number(b.focused) - Number(a.focused));
}
/** @description 미완료 탐색의 주소와 탭 그룹명을 포함한 응답 구성 */
function _nativeTab(clientId: string, tab: chrome.tabs.Tab, tabGroup?: string): NativeTab {
  const { id, windowId, active, title, url, lastAccessed, groupId } = tab;
  if (id === undefined || id < 0) throw new Error('Chrome tab ID is missing.');
  return {
    id, windowId, active, title, url: url || tab.pendingUrl, lastAccessed, groupId, tabGroup,
    claimStatus: _status(clientId, id),
  };
}
/** @description 소유권을 변경하지 않고 열린 탭과 그룹명 조회 */
async function _listTabs(clientId: string): Promise<NativeTab[]> {
  const [windows, groups] = await Promise.all([_windows(), chrome.tabGroups.query({})]);
  const titles = new Map(groups.map(group => [group.id, group.title]));
  return windows.flatMap(win => win.tabs!.filter(tab => tab.id !== undefined && tab.id >= 0)
    .map(tab => _nativeTab(clientId, tab, titles.get(tab.groupId))));
}
/** @description 세션명 또는 지정한 창 이름을 포함한 창 목록 조회 */
async function _listWindows(clientId: string): Promise<B.BrowserWindowInfo[]> {
  return (await _windows()).map(win => {
    const tool = toolWindows.get(win.id!);
    return {
      id: String(win.id),
      name: tool?.name ?? tool?.client.name,
      tabs: win.tabs!.map(({ id, active, title, url }) => ({
        id: id?.toString(), active, title, url,
        claimStatus: id !== undefined ? _status(clientId, id) : undefined,
      })),
    };
  });
}


/** @description 사용자가 탭을 추가하거나 결과물을 넘겨받은 창은 표시 제어에서 제외 */
async function _exclusiveWindows(client: Client) {
  return (await _windows()).filter(win => toolWindows.get(win.id!)?.client === client &&
    win.tabs!.length > 0 && win.tabs!.every(tab => {
      const claim = claims.get(tab.id!);
      return claim?.client === client && claim.created;
    }));
}
/** @description 전용 창 최소화 또는 이전 창 상태 복원 */
async function _setVisibility(client: Client, visible: boolean) {
  const windows = await _exclusiveWindows(client);
  await Promise.all(windows.map(async win => {
    if ((win.state !== 'minimized') === visible) return;
    const tool = toolWindows.get(win.id!)!;
    if (!visible) tool.restore = win.state;
    await chrome.windows.update(win.id!, { state: visible ? tool.restore ?? 'normal' : 'minimized' });
  }));
  client.visible = visible;
}

/** @description 사용자 탭이 섞이거나 사라진 그룹의 소유권 해제 */
async function _ownedGroup(client: Client, windowId: number) {
  const groupId = client.groups.get(windowId);
  if (groupId === undefined) return;
  const [groups, tabs] = await Promise.all([
    chrome.tabGroups.query({ windowId, shared: false }),
    chrome.tabs.query({ groupId }),
  ]);
  if (groups.some(group => group.id === groupId) && tabs.length && tabs.every(tab => {
    const claim = claims.get(tab.id!);
    return tab.windowId === windowId && claim?.client === client && claim.created;
  })) return groupId;
  client.groups.delete(windowId);
}
/** @description 현재 세션이 단독으로 소유한 그룹 이름 갱신 */
async function _nameGroups(client: Client) {
  for (const windowId of client.groups.keys()) {
    const groupId = await _ownedGroup(client, windowId);
    if (groupId !== undefined) await chrome.tabGroups.update(groupId, { title: client.name ?? 'Chrome IO' });
  }
}




/* =================================== 메인 로직 =================================== */


/** @description 비시크릿 정규 창 중 포커스 또는 최근 활성 탭 기준 선택 */
async function _defaultWindow(client: Client): Promise<chrome.windows.Window | undefined> {
  const windows = (await _windows()).filter(win => {
    if (win.id === undefined || win.incognito || win.type !== 'normal') return false;
    const tool = toolWindows.get(win.id);
    return tool === undefined || tool.client === client;
  });
  const focused = windows.find(win => win.focused);
  if (focused) return focused;
  return windows.sort((a, b) =>
    (b.tabs!.find(tab => tab.active)?.lastAccessed ?? 0) -
    (a.tabs!.find(tab => tab.active)?.lastAccessed ?? 0))[0];
}


/**
 * @description 명시한 창 또는 기본 정규 창에 임시 탭 생성
 * @note 생성 도중 연결이 끊겨도 정리 작업이 탭의 출처를 확인할 수 있도록 생성 결과부터 등록
 */
async function _newTab(client: Client, p: Params): Promise<NativeTab> {
  if (p.sessionName !== undefined) {
    client.name = p.sessionName;
    await _nameGroups(client);
  }
  const visible = p.visible ?? client.visible ?? true;
  let windowId: number | undefined;
  let name: string | undefined;
  if (p.window === undefined) {
    windowId = (await _defaultWindow(client))?.id;
  } else if (p.window.newWindow === true) {
    name = p.window.windowName?.trim();
    if (!name || name.length > 80 || p.window.windowId !== undefined) {
      throw new Error('A new window requires a name of 1 to 80 characters and cannot use an existing window ID.');
    }
  } else {
    if (typeof p.window.windowId !== 'string' || !/^\d+$/.test(p.window.windowId)) throw new Error('Invalid Chrome window ID.');
    windowId = Number(p.window.windowId);
  }
  if (clients.get(client.id) !== client) throw new Error('The client connection was lost.');
  let tab: chrome.tabs.Tab;
  if (windowId !== undefined) {
    tab = await chrome.tabs.create({ windowId, url: 'about:blank', active: p.visible ?? false });
  } else {
    const win = await chrome.windows.create({
      url: 'about:blank', focused: p.visible === true, state: visible ? 'normal' : 'minimized',
    });
    if (!win?.tabs?.[0]) throw new Error('Chrome did not return the new tab information.');
    tab = win.tabs[0];
    if (clients.get(client.id) === client) toolWindows.set(tab.windowId, { client, name });
  }
  if (tab.id === undefined || tab.id < 0) throw new Error('Chrome tab ID is missing.');
  if (claims.has(tab.id)) throw new Error('Another session already controls the new tab.');
  claims.set(tab.id, { client, created: true });
  if (clients.get(client.id) !== client) throw new Error('The client connection was lost.');
  const existingGroup = await _ownedGroup(client, tab.windowId);
  const groupId = await chrome.tabs.group(existingGroup === undefined
    ? { tabIds: tab.id, createProperties: { windowId: tab.windowId } }
    : { tabIds: tab.id, groupId: existingGroup });
  client.groups.set(tab.windowId, groupId);
  if (existingGroup === undefined) {
    await chrome.tabGroups.update(groupId, { title: client.name ?? 'Chrome IO', color: 'grey', collapsed: false });
  }
  tab.groupId = groupId;
  if (clients.get(client.id) !== client) throw new Error('The client connection was lost.');
  return _nativeTab(client.id, tab);
}


/** @description 직접 해제와 Chrome의 연결 해제 이벤트를 한 번만 전달 */
function _detached(tabId: number, claim: Claim, reason: string) {
  if (!claim.children) return;
  delete claim.children;
  setControlFavicon(tabId, false);
  if (clients.get(claim.client.id) === claim.client) post(claim.client.id, { event: 'detach', params: { tabId, reason } });
}
/** @description 탭 소유권을 유지한 채 디버거만 분리 */
async function _detach(tabId: number, claim: Claim) {
  if (!claim.children) return;
  try {
    await chrome.debugger.detach({ tabId });
  } catch (error) {
    if (claim.children) throw error;
  }
  _detached(tabId, claim, 'detached');
}

/**
 * @description 다른 클라이언트의 동시 연결 방지를 위해 Chrome 호출 전에 소유권 예약
 * @note 최초 연결 실패 시 신규 예약만 취소하고 기존 임시 탭의 출처와 표시는 유지
 */
async function _attach(client: Client, tabId: number) {
  if (!Number.isInteger(tabId) || tabId < 0) throw new Error('Invalid Chrome tab ID.');
  const previous = claims.get(tabId);
  if (previous && previous.client !== client) throw new Error('This tab is controlled by another session.');
  const claim: Claim = previous ?? { client, created: false };
  claims.set(tabId, claim);
  const fresh = !claim.children;
  let ready = false;
  try {
    if (fresh) {
      await chrome.debugger.attach({ tabId }, '1.3');
      claim.children = new Map();
    }
    const result = await chrome.debugger.sendCommand({ tabId }, 'Target.getTargetInfo');
    if (!claim.children || !result?.targetInfo || claims.get(tabId) !== claim) {
      throw new Error('The connection to the tab was lost while connecting to the Chrome debugger.');
    }
    ready = true;
    if (fresh) setControlFavicon(tabId, true);
    return { targetInfo: result.targetInfo };
  } finally {
    if (!ready && fresh) {
      await _detach(tabId, claim);
      if (!previous && claims.get(tabId) === claim) claims.delete(tabId);
    }
  }
}


/** @description 종료된 탭의 소유권과 디버거 상태 폐기 */
function _removed(tabId: number) {
  const claim = claims.get(tabId);
  if (!claim) return;
  claims.delete(tabId);
  delete claim.children;
  if (clients.get(claim.client.id) === claim.client) post(claim.client.id, { event: 'removed', params: { tabId } });
}
/** @description 삭제 응답과 탭 종료 이벤트 중 먼저 도착한 시점에 소유권 정리 */
async function _close(tabId: number) {
  await chrome.tabs.remove(tabId);
  _removed(tabId);
}

/**
 * @description 턴 종료와 워커 중단 시 임시 탭 정리, 호스트 연결 종료 시 모든 탭 보존
 * @note 다음 브라우저 작업 전까지는 이전 턴에서 넘겨받은 탭도 보존
 */
async function _finish(client: Client, reason: 'turn' | 'client' | 'host') {
  if (reason === 'turn' && !client.activeTurn) return;
  const closeTemporary = reason !== 'host' && client.activeTurn;
  client.activeTurn = false;
  const owned = [...claims].filter(([, claim]) => claim.client === client);
  const results = await Promise.allSettled(owned.map(async ([tabId, claim]) => {
    if (closeTemporary && claim.created && !claim.mark) {
      try {
        await _close(tabId);
      } finally {
        if (reason === 'client') await _detach(tabId, claim);
      }
      return;
    }
    await _detach(tabId, claim);
    if (reason === 'turn' && claim.mark === 'handoff') delete claim.mark;
    else if (claims.get(tabId) === claim) claims.delete(tabId);
  }));
  const failure = results.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
}


/** @description 새 작업 수신을 차단하고 진행 중이던 탭 생성과 디버거 연결이 끝난 뒤 정리 */
function _disconnect(client: Client, reason: 'client' | 'host') {
  clients.delete(client.id);
  for (const [id, win] of toolWindows) if (win.client === client) toolWindows.delete(id);
  void client.pending.then(() => _finish(client, reason)).catch(error => {
    console.error(error);
    for (const [tabId, claim] of claims) if (claim.client === client) claims.delete(tabId);
  });
}
/** @description 개별 워커 종료 시 진행 중인 턴의 임시 탭 정리 */
export function releaseClient(clientId: string): void {
  const client = clients.get(clientId);
  if (client) _disconnect(client, 'client');
}
/** @description 네이티브 호스트 연결 종료 시 전체 클라이언트 해제 */
export function releaseAll(): void {
  for (const client of clients.values()) _disconnect(client, 'host');
}


/** @description 탭 상태를 변경하는 작업은 클라이언트별로 순서 보장 */
async function _lifecycle(client: Client, method: string, p: Params) {
  if (clients.get(client.id) !== client && method !== 'tabs.mark') throw new Error('The client connection was lost.');
  if (method !== 'tabs.end') client.activeTurn = true;
  const { tabId } = p;
  switch (method) {
    case 'session.name': client.name = p.name; return _nameGroups(client);
    case 'tabs.new': return _newTab(client, p);
    case 'tabs.attach': return _attach(client, tabId);
    case 'tabs.detach': {
      const claim = claims.get(tabId);
      if (claim?.client === client) await _detach(tabId, claim);
      return;
    }
    case 'tabs.close': _owned(client, tabId); return _close(tabId);
    case 'tabs.release': {
      if (!claims.has(tabId)) return;
      const claim = _owned(client, tabId);
      await _detach(tabId, claim);
      if (claims.get(tabId) === claim) claims.delete(tabId);
      return;
    }
    case 'tabs.mark':
      if (p.mark !== 'handoff' && p.mark !== 'deliverable') throw new Error('Invalid tab retention mark.');
      _owned(client, tabId).mark = p.mark;
      return;
    case 'tabs.end': return _finish(client, 'turn');
    case 'visibility.set': return _setVisibility(client, p.visible);
    case 'visibility.get': {
      const windows = await _exclusiveWindows(client);
      return windows.length ? windows.some(win => win.state !== 'minimized') : client.visible ?? true;
    }
    default: throw new Error(`Unsupported tab command: ${method}`);
  }
}




/* =================================== 이벤트/내보내기 =================================== */


/**
 * @description 탭 명령 분배 및 CDP 하위 세션 지정
 * @note 대화상자 응답 등 서로의 완료에 의존하는 CDP 명령은 직렬화하거나 재전송하지 않음
 */
export async function tabCommand(clientId: string, method: string, p: Params): Promise<unknown> {
  let client = clients.get(clientId);
  if (!client) {
    client = { id: clientId, pending: Promise.resolve(), activeTurn: false, groups: new Map() };
    clients.set(clientId, client);
  }
  if (method === 'tabs.list' || method === 'windows.list') {
    client.activeTurn = true;
    return method === 'tabs.list' ? _listTabs(clientId) : _listWindows(clientId);
  }
  if (method === 'cdp.send') {
    const { tabId, sessionId } = p;
    const claim = _owned(client, tabId);
    if (!claim.children) throw new Error('The Chrome debugger is detached.');
    const target = sessionId === undefined ? { tabId } : { tabId, sessionId };
    return chrome.debugger.sendCommand(target, p.method, p.params);
  }
  const task = client.pending.then(() => _lifecycle(client, method, p));
  client.pending = task.then(() => undefined, () => undefined);
  return task;
}

/** @description 상위 타깃이 분리될 때 중첩 프레임과 워커의 세션 정보도 폐기 */
function _dropChild(children: NonNullable<Claim['children']>, sessionId: string) {
  children.delete(sessionId);
  for (const [id, child] of children) {
    if (child.parent === sessionId) _dropChild(children, id);
  }
}

chrome.debugger.onEvent.addListener(({ tabId, sessionId }, method, params: Params = {}) => {
  if (tabId === undefined) return;
  const claim = claims.get(tabId);
  if (!claim?.children || clients.get(claim.client.id) !== claim.client) return;
  const children = claim.children;
  const targetId = sessionId === undefined ? undefined : children.get(sessionId)?.targetId;
  if (method === 'Target.attachedToTarget') {
    children.set(params.sessionId, { targetId: params.targetInfo.targetId, parent: sessionId });
  } else if (method === 'Target.detachedFromTarget') {
    _dropChild(children, params.sessionId);
  }
  const source = { tabId, sessionId, targetId };
  post(claim.client.id, { event: 'cdp', params: { method, params, source } });
});
chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
  if (tabId === undefined) return;
  const claim = claims.get(tabId);
  if (claim) _detached(tabId, claim, reason);
});
chrome.tabs.onUpdated.addListener((tabId, { status }) => {
  if (status === 'complete' && claims.get(tabId)?.children) setControlFavicon(tabId, true);
});
chrome.tabs.onRemoved.addListener(_removed);
chrome.tabs.onReplaced.addListener((_addedId, removedId) => _removed(removedId));
chrome.windows.onRemoved.addListener(id => toolWindows.delete(id));
