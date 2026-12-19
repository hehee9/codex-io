import type { Params } from '../contracts.js';
import { canControl } from './tabs.js';

type Namespace = 'tabs' | 'tabGroups' | 'bookmarks' | 'windows';
const reads: Record<Namespace, string[]> = {
  tabs: ['get', 'query'], tabGroups: ['get', 'query'],
  bookmarks: ['get', 'getChildren', 'getRecent', 'getSubTree', 'getTree', 'search'],
  windows: ['get', 'getAll', 'getCurrent', 'getLastFocused'],
};
const writes: Record<Namespace, string[]> = {
  tabs: ['update', 'move', 'group', 'ungroup', 'remove'],
  tabGroups: ['update', 'move'], bookmarks: ['create', 'update', 'move', 'remove', 'removeTree'],
  windows: ['create', 'update'],
};
let pending = Promise.resolve();
const AUDIT_BYTE_LIMIT = 4 * 1024 * 1024;

function _keys(value: unknown, allowed: string[]): void {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) {
    throw new Error('Unsupported management arguments');
  }
}

async function _confirm(namespace: string, method: string, args: unknown[]): Promise<void> {
  const token = crypto.randomUUID();
  const details = new URLSearchParams({ target: `${namespace}.${method} ${JSON.stringify(args)}` });
  const url = chrome.runtime.getURL(`confirm.html?${details}#${token}`);
  const popup = await chrome.windows.create({ url, type: 'popup', width: 480, height: 240, focused: true });
  if (!popup?.id) throw new Error('Could not open confirmation window');
  const approved = await new Promise<boolean>(resolve => {
    const message = (value: any, sender: chrome.runtime.MessageSender) => {
      if (sender.url !== url || value?.token !== token || value?.type !== 'management-confirm') return;
      cleanup();
      chrome.windows.remove(popup.id!).then(() => resolve(value.approved === true));
    };
    const closed = (windowId: number) => {
      if (windowId !== popup.id) return;
      cleanup();
      resolve(false);
    };
    const cleanup = () => {
      chrome.runtime.onMessage.removeListener(message);
      chrome.windows.onRemoved.removeListener(closed);
    };
    chrome.runtime.onMessage.addListener(message);
    chrome.windows.onRemoved.addListener(closed);
  });
  if (!approved) throw new Error(`User declined ${namespace}.${method} ${JSON.stringify(args)}`);
}

async function _snapshot(namespace: Namespace): Promise<Record<string, unknown>> {
  if (namespace === 'bookmarks') {
    const nodes = await chrome.bookmarks.getTree();
    const bookmarks: unknown[] = [];
    const visit = (node: chrome.bookmarks.BookmarkTreeNode) => {
      const { id, index, parentId, title, url } = node;
      bookmarks.push({ id, index, parentId, title, url });
      node.children?.forEach(visit);
    };
    nodes.forEach(visit);
    return { bookmarks };
  }
  const [tabs, groups, windows] = await Promise.all([
    chrome.tabs.query({}), chrome.tabGroups.query({}), chrome.windows.getAll({}),
  ]);
  return {
    tabLayout: {
      tabs: tabs.map(({ autoDiscardable, groupId, id, index, pinned, url, windowId }) => ({ autoDiscardable, groupId, id, index, pinned, url, windowId })),
      groups: groups.map(({ collapsed, color, id, title, windowId }) => ({ collapsed, color, id, title, windowId })),
    },
    windows: windows.map(({ focused, height, id, left, state, top, width }) => ({ focused, height, id, left, state, top, width })),
  };
}

async function _validate(clientId: string, namespace: Namespace, method: string, args: any[]): Promise<void> {
  let tabIds: number[] = [];
  let groupIds: number[] = [];
  let moving = false;
  const windowIds = new Set<number>();
  if (namespace === 'tabs') {
    if (method === 'update') { _keys(args[1], ['pinned']); tabIds = [args[0]]; }
    if (method === 'move') { _keys(args[1], ['index', 'windowId']); tabIds = [args[0]].flat(); moving = true; if (args[1].windowId !== undefined) windowIds.add(args[1].windowId); }
    if (method === 'group') { _keys(args[0], ['tabIds', 'groupId', 'createProperties']); if (args[0].createProperties) _keys(args[0].createProperties, ['windowId']); tabIds = [args[0].tabIds].flat(); if (args[0].groupId !== undefined) groupIds.push(args[0].groupId); moving = true; }
    if (method === 'ungroup' || method === 'remove') tabIds = [args[0]].flat();
  }
  if (namespace === 'tabGroups') {
    groupIds = [args[0]];
    if (method === 'update') _keys(args[1], ['collapsed', 'color', 'title']);
    if (method === 'move') { _keys(args[1], ['index', 'windowId']); moving = true; if (args[1].windowId !== undefined) windowIds.add(args[1].windowId); }
  }
  if (namespace === 'windows') {
    const options = method === 'create' ? (args[0] ?? {}) : args[1];
    _keys(options, method === 'create' ? ['tabId', 'focused', 'left', 'top', 'width', 'height', 'state'] : ['focused', 'left', 'top', 'width', 'height', 'state', 'drawAttention']);
    if (method === 'create' && options.tabId !== undefined) { tabIds = [options.tabId]; moving = true; }
    if (options.state && !['normal', 'minimized', 'maximized', 'fullscreen'].includes(options.state)) throw new Error('Unsupported window state');
    if (method === 'update') {
      const win = await chrome.windows.get(args[0]);
      if (win.incognito || win.type !== 'normal') throw new Error('Only normal non-incognito windows are supported');
    }
  }
  if (namespace === 'bookmarks' && (method === 'create' || method === 'update')) {
    const options = method === 'create' ? args[0] : args[1];
    _keys(options, method === 'create' ? ['parentId', 'index', 'title', 'url'] : ['title', 'url']);
    if (options.url !== undefined && !['http:', 'https:'].includes(new URL(options.url).protocol)) throw new Error('Only HTTP(S) bookmark URLs are supported');
  }
  if (namespace === 'bookmarks' && method === 'move') _keys(args[1], ['parentId', 'index']);
  if (namespace === 'tabs' && method === 'group') {
    const selected = await Promise.all(tabIds.map(id => chrome.tabs.get(id)));
    const selectedWindows = new Set(selected.map(tab => tab.windowId));
    if (selectedWindows.size !== 1) throw new Error('Grouped tabs must be in the same window');
    const windowId = selected[0].windowId;
    if (args[0].createProperties?.windowId !== undefined && args[0].createProperties.windowId !== windowId) throw new Error('Group window must match the tabs');
    if (args[0].groupId !== undefined && (await chrome.tabGroups.get(args[0].groupId)).windowId !== windowId) throw new Error('Group window must match the tabs');
  }
  for (const groupId of groupIds) {
    const group = await chrome.tabGroups.get(groupId);
    if (group.shared) throw new Error('Shared tab groups cannot be modified');
    windowIds.add(group.windowId);
    const members = await chrome.tabs.query({ groupId });
    tabIds.push(...members.map(tab => tab.id!));
  }
  for (const tabId of new Set(tabIds)) {
    if (!canControl(clientId, tabId)) throw new Error('Tab is controlled by another session');
    const tab = await chrome.tabs.get(tabId);
    if (namespace === 'windows' && method === 'create' && args[0]?.tabId === tabId) {
      if (tab.pinned) throw new Error('Only unpinned tabs can be moved into a new window');
      const sourceWindow = await chrome.windows.get(tab.windowId);
      if (sourceWindow.incognito || sourceWindow.type !== 'normal') throw new Error('Only normal non-incognito windows are supported');
    }
    windowIds.add(tab.windowId);
    if (tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE && (await chrome.tabGroups.get(tab.groupId)).shared) throw new Error('Shared tab groups cannot be modified');
  }
  if (moving) {
    for (const windowId of windowIds) {
      if ((await chrome.tabGroups.query({ windowId })).some(group => group.shared)) throw new Error('Tabs cannot be moved in windows containing shared groups');
    }
  }
}

export async function manage(clientId: string, method: string, p: Params): Promise<unknown> {
  if (method === 'history') {
    const options = p as { from?: string; to?: string; limit?: number; queries?: string[] };
    const search = { startTime: options.from ? new Date(options.from).getTime() : 0, endTime: options.to ? new Date(options.to).getTime() : Date.now(), maxResults: options.limit ?? 100 };
    const results = await Promise.all((options.queries?.length ? options.queries : ['']).map(text => chrome.history.search({ ...search, text })));
    const entries = new Map<string, chrome.history.HistoryItem>();
    for (const item of results.flat()) if (item.url && item.lastVisitTime !== undefined) entries.set(item.id, item);
    return [...entries.values()].sort((a, b) => b.lastVisitTime! - a.lastVisitTime!).slice(0, options.limit ?? 100)
      .map(item => ({ dateVisited: new Date(item.lastVisitTime!).toISOString(), title: item.title, url: item.url! }));
  }
  if (method === 'management.audit') return { changes: (await chrome.storage.local.get('managementAudit')).managementAudit ?? [] };
  if (method !== 'management') throw new Error('Unsupported management method');
  const namespace = p.namespace as Namespace;
  const operation = p.method as string;
  const args = p.args as any[];
  if (!Object.hasOwn(reads, namespace) || !Array.isArray(args)) throw new Error('Unsupported management namespace');
  const isWrite = writes[namespace].includes(operation);
  if (!isWrite && !reads[namespace].includes(operation)) throw new Error('Unsupported management operation');
  const api = chrome[namespace] as any;
  if (!isWrite) return api[operation](...args);
  const execute = async () => {
    await _validate(clientId, namespace, operation, args);
    if ((namespace === 'bookmarks' && ['remove', 'removeTree'].includes(operation)) || (namespace === 'tabs' && operation === 'remove')) {
      await _confirm(namespace, operation, args);
      await _validate(clientId, namespace, operation, args);
    }
    const before = await _snapshot(namespace);
    const entry: Record<string, unknown> = { namespace, method: operation, args, before, createdAt: Date.now() };
    const { managementAudit = [] } = await chrome.storage.local.get('managementAudit') as { managementAudit?: unknown[] };
    const encoder = new TextEncoder();
    if (encoder.encode(JSON.stringify(entry)).length > AUDIT_BYTE_LIMIT - 1024) throw new Error('Browser state is too large to audit safely');
    const result = await api[operation](...args);
    if (typeof result === 'number') entry.result = result;
    else if (namespace === 'bookmarks' && result?.id) entry.result = { id: result.id };
    const changes = [entry, ...managementAudit];
    while (encoder.encode(JSON.stringify(changes)).length > AUDIT_BYTE_LIMIT) changes.pop();
    await chrome.storage.local.set({ managementAudit: changes });
    return result;
  };
  const task = pending.then(execute);
  pending = task.then(() => undefined, () => undefined);
  return task;
}
