import { test } from 'node:test';
import assert from 'node:assert/strict';

test('management history, domain restrictions and audit across clients', async () => {
  const store: Record<string, unknown> = {};
  let changed = 0;
  const bookmark = { id: 'a', title: 'Old', url: 'https://example.com' };
  (globalThis as any).chrome = {
    debugger: { onEvent: { addListener() {} }, onDetach: { addListener() {} } },
    tabs: { onRemoved: { addListener() {} }, onReplaced: { addListener() {} }, onUpdated: { addListener() {} } },
    windows: { onRemoved: { addListener() {} } },
    history: { search: async ({ text }: { text: string }) => text === 'missing' ? [] : [
      { id: '1', url: 'https://example.com', title: 'Example', lastVisitTime: 1000 },
      { id: '2', url: 'https://other.example', lastVisitTime: 2000 },
    ] },
    bookmarks: {
      getTree: async () => [{ id: '0', title: '', children: [bookmark] }],
      search: async () => [bookmark],
      update: async (_id: string, changes: { title: string }) => { changed++; bookmark.title = changes.title; return bookmark; },
      create: async () => { throw new Error('must not create'); },
    },
    storage: { local: { get: async (key: string) => ({ [key]: store[key] }), set: async (values: object) => Object.assign(store, values) } },
  };
  const { manage } = await import('../src/extension/management.js');
  assert.deepEqual(await manage('first', 'history', { queries: ['found', 'missing'], limit: 1 }), [
    { dateVisited: '1970-01-01T00:00:02.000Z', title: undefined, url: 'https://other.example' },
  ]);
  assert.deepEqual(await manage('first', 'management', { namespace: 'bookmarks', method: 'search', args: ['Old'] }), [bookmark]);
  await assert.rejects(manage('first', 'management', { namespace: 'history', method: 'deleteAll', args: [] }), /Unsupported/);
  await assert.rejects(manage('first', 'management', { namespace: 'bookmarks', method: 'create', args: [{ url: 'javascript:alert(1)' }] }), /HTTP/);
  await manage('first', 'management', { namespace: 'bookmarks', method: 'update', args: ['a', { title: 'New' }] });
  const audit = await manage('second', 'management.audit', {}) as any;
  assert.equal(changed, 1);
  assert.equal(audit.changes.length, 1);
  assert.equal(audit.changes[0].before.bookmarks[1].title, 'Old');
  assert.deepEqual(audit.changes[0].result, { id: 'a' });
  store.managementAudit = [{ padding: 'x'.repeat(4 * 1024 * 1024) }];
  await manage('second', 'management', { namespace: 'bookmarks', method: 'update', args: ['a', { title: 'Newest' }] });
  const capped = await manage('first', 'management.audit', {}) as any;
  assert.equal(capped.changes.length, 1);
  assert.equal(capped.changes[0].before.bookmarks[1].title, 'New');
});

test('shared groups are protected and deletion requires confirmation', async () => {
  const store: Record<string, unknown> = {};
  let messageListener: ((value: unknown, sender: { url: string }) => void) | undefined;
  let popupUrl = '';
  let approved = false;
  let removed = 0;
  (globalThis as any).chrome = {
    debugger: { attach: async () => {}, sendCommand: async () => ({ targetInfo: { targetId: 'one' } }) },
    scripting: { executeScript: async () => [] },
    tabs: {},
    runtime: {
      getURL: (path: string) => `chrome-extension://test/${path}`,
      onMessage: { addListener: (listener: typeof messageListener) => { messageListener = listener; }, removeListener: () => {} },
    },
    windows: {
      create: async ({ url }: { url: string }) => {
        popupUrl = url;
        setImmediate(() => messageListener?.({ type: 'management-confirm', token: new URL(popupUrl).hash.slice(1), approved }, { url: popupUrl }));
        return { id: 99 };
      },
      remove: async () => {}, onRemoved: { addListener: () => {}, removeListener: () => {} },
    },
    tabGroups: { get: async () => ({ id: 1, windowId: 1, shared: true }) },
    bookmarks: {
      getTree: async () => [{ id: '0', title: '' }],
      remove: async () => { removed++; },
    },
    storage: { local: { get: async (key: string) => ({ [key]: store[key] }), set: async (values: object) => Object.assign(store, values) } },
  };
  const { manage } = await import('../src/extension/management.js');
  const { tabCommand } = await import('../src/extension/tabs.js');
  await tabCommand('owner', 'tabs.attach', { tabId: 42 });
  await assert.rejects(manage('other', 'management', { namespace: 'tabs', method: 'update', args: [42, { pinned: true }] }), /another session/);
  await assert.rejects(manage('client', 'management', { namespace: 'tabGroups', method: 'update', args: [1, { title: 'x' }] }), /Shared/);
  await assert.rejects(manage('client', 'management', { namespace: 'bookmarks', method: 'remove', args: ['a'] }), /declined/);
  assert.equal(removed, 0);
  approved = true;
  await manage('client', 'management', { namespace: 'bookmarks', method: 'remove', args: ['a'] });
  assert.equal(removed, 1);
});

test('windows.create moves only unpinned tabs from normal non-incognito windows', async () => {
  const store: Record<string, unknown> = {};
  const tab = { id: 77, windowId: 7, pinned: false, groupId: -1 };
  let sourceWindow = { id: 7, type: 'normal', incognito: false };
  const createdTabs: number[] = [];
  (globalThis as any).chrome = {
    debugger: { onEvent: { addListener() {} }, onDetach: { addListener() {} } },
    tabs: {
      onRemoved: { addListener() {} }, onReplaced: { addListener() {} }, onUpdated: { addListener() {} },
      get: async () => tab,
      query: async () => [tab],
    },
    windows: {
      get: async () => sourceWindow,
      getAll: async () => [sourceWindow],
      create: async ({ tabId }: { tabId: number }) => { createdTabs.push(tabId); return { id: 8 }; },
      onRemoved: { addListener() {} },
    },
    tabGroups: { TAB_GROUP_ID_NONE: -1, query: async () => [] },
    storage: { local: { get: async (key: string) => ({ [key]: store[key] }), set: async (values: object) => Object.assign(store, values) } },
  };
  const { manage } = await import('../src/extension/management.js');

  tab.pinned = true;
  await assert.rejects(manage('client', 'management', { namespace: 'windows', method: 'create', args: [{ tabId: tab.id }] }), /unpinned tabs/);
  assert.deepEqual(createdTabs, []);

  tab.pinned = false;
  sourceWindow = { id: 7, type: 'normal', incognito: true };
  await assert.rejects(manage('client', 'management', { namespace: 'windows', method: 'create', args: [{ tabId: tab.id }] }), /normal non-incognito/);
  assert.deepEqual(createdTabs, []);

  sourceWindow = { id: 7, type: 'popup', incognito: false };
  await assert.rejects(manage('client', 'management', { namespace: 'windows', method: 'create', args: [{ tabId: tab.id }] }), /normal non-incognito/);
  assert.deepEqual(createdTabs, []);

  sourceWindow = { id: 7, type: 'normal', incognito: false };
  await manage('client', 'management', { namespace: 'windows', method: 'create', args: [{ tabId: tab.id }] });
  assert.deepEqual(createdTabs, [tab.id]);
});
