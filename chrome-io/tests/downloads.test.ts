import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import type { Locator } from 'playwright-core';
import type { Params, TabContext } from '../src/contracts.js';
import { createDownloads } from '../src/downloads.js';

function _event() {
  const listeners: ((...args: any[]) => void)[] = [];
  return {
    addListener(listener: (...args: any[]) => void) { listeners.push(listener); },
    emit(...args: any[]) { for (const listener of listeners) listener(...args); },
  };
}

const onEvent = _event();
const onChanged = _event();
const records = new Map<number, Params>();
const url = 'https://example.org/archive.zip';
let start: (options: chrome.downloads.DownloadOptions) => Promise<number>;
const queries: chrome.downloads.DownloadQuery[] = [];
Object.assign(globalThis, {
  chrome: {
    debugger: {
      onEvent, onDetach: _event(), attach: async () => {},
      sendCommand: async () => ({ targetInfo: { targetId: 'example' } }),
    },
    tabs: { onRemoved: _event(), onReplaced: _event(), onUpdated: _event() },
    scripting: { executeScript: async () => [] },
    windows: { onRemoved: _event() },
    downloads: {
      onChanged,
      download: (options: chrome.downloads.DownloadOptions) => start(options),
      search: async (query: chrome.downloads.DownloadQuery) => {
        queries.push(query);
        if (query.id !== undefined) return records.has(query.id) ? [records.get(query.id)] : [];
        return [...records.values()].filter(item => item.finalUrl === query.finalUrl && item.state === query.state
          && item.startTime > query.startedAfter!);
      },
    },
  },
});

const { tabCommand } = await import('../src/extension/tabs.js');
const { clearDownloads, downloadCommand } = await import('../src/extension/downloads.js');
await tabCommand('A', 'tabs.attach', { tabId: 1 });
await tabCommand('B', 'tabs.attach', { tabId: 2 });
const api = createDownloads({
  tabId: 1, wire: { call: (method: string, params: Params) => downloadCommand('A', method, params) },
} as unknown as TabContext);

function _record(id: number, changes: Params = {}) {
  records.set(id, {
    id, startTime: new Date().toISOString(), finalUrl: url, bytesReceived: 1024, state: 'complete',
    filename: `C:\\Downloads\\archive (${id}).zip`, ...changes,
  });
}
function _begin(tabId: number, guid: string, finalUrl = url) {
  onEvent.emit({ tabId }, 'Page.downloadWillBegin', { guid, url: finalUrl });
}
function _progress(tabId: number, guid: string, state = 'completed') {
  onEvent.emit({ tabId }, 'Page.downloadProgress', { guid, state, receivedBytes: 1024 });
}

test.beforeEach(() => {
  records.clear();
  queries.length = 0;
});
test.afterEach(() => clearDownloads());

test('다른 탭, 이전 기록, 다음 다운로드가 섞여도 첫 다운로드의 완료 경로만 반환', async () => {
  _record(1, { startTime: '2000-01-01T00:00:00.000Z' });
  const waiting = api.waitDownload(1000);
  _begin(2, 'another-tab');
  _progress(2, 'another-tab');
  _begin(1, 'first');
  _begin(1, 'next', 'https://example.org/other');
  _progress(1, 'first', 'inProgress');
  _progress(1, 'next');
  _progress(2, 'first');
  assert.equal(queries.length, 0);
  _record(2, { url: 'https://example.org/redirect' });
  _record(3, { finalUrl: 'https://example.org/other' });
  _record(4, { byExtensionId: 'another-extension' });
  _progress(1, 'first');
  assert.equal(await (await waiting).path(), records.get(2)!.filename);
});

test('같은 URL과 크기로 동시에 완료된 기록은 임의로 선택하지 않음', async () => {
  const waiting = api.waitDownload(1000);
  _begin(1, 'one');
  _record(1);
  _record(2);
  _progress(1, 'one');
  assert.equal(await (await waiting).path(), null);
});

test('파일 링크는 반환된 다운로드 ID로 추적하며 완료 뒤 실제 저장 경로를 반환', async () => {
  const waiting = api.waitDownload(1000);
  start = async options => {
    assert.equal(options.filename, '.._file.zip');
    assert.equal(options.url, url);
    _record(7, { state: 'in_progress', filename: '' });
    return 7;
  };
  const locator = { evaluate: async () => ({ url, filename: '../file.zip' }) } as unknown as Locator;
  const download = api.download(locator);
  await setImmediate();
  onChanged.emit({ id: 8, state: { current: 'complete' } });
  assert.deepEqual(queries, [{ id: 7 }]);
  _record(7);
  onChanged.emit({ id: 7, state: { current: 'complete' } });
  assert.equal(await download, records.get(7)!.filename);
  assert.equal(await (await waiting).path(), records.get(7)!.filename);
});

test('다운로드 ID 응답보다 이른 완료와 중단도 누락하지 않음', async () => {
  class Image {
    currentSrc = 'https://example.org/large.jpg';
    src = 'https://example.org/small.jpg';
    closest() { return this; }
  }
  Object.assign(globalThis, { HTMLImageElement: Image });
  const locator = { evaluate: async (fn: (element: Image) => unknown) => fn(new Image()) } as unknown as Locator;
  start = async options => {
    assert.equal(options.url, 'https://example.org/large.jpg');
    _record(5);
    onChanged.emit({ id: 5, state: { current: 'complete' } });
    return 5;
  };
  assert.equal(await api.download(locator), records.get(5)!.filename);
  start = async () => {
    _record(6, { state: 'interrupted', error: 'NETWORK_FAILED' });
    return 6;
  };
  await assert.rejects(api.download(locator), /NETWORK_FAILED/);
});

test('Blob은 원본 프레임에서 동작하기 전에 해당 주소로 대기 등록', async () => {
  const blob = 'blob:https://example.org/id';
  let calls = 0;
  const locator = {
    async evaluate() {
      if (++calls === 1) return { url: blob };
      _begin(1, 'unrelated');
      _progress(1, 'unrelated');
      _begin(1, 'blob', blob);
      _record(9, { finalUrl: blob });
      _progress(1, 'blob');
    },
  } as unknown as Locator;
  assert.equal(await api.download(locator, 1000), records.get(9)!.filename);
});

test('Blob 클릭이 실패하면 무제한 대기를 해제하고 원래 오류를 전달', async () => {
  const blob = 'blob:https://example.org/failed';
  let calls = 0;
  const locator = {
    async evaluate() {
      if (++calls === 1) return { url: blob };
      throw new Error('프레임 제거');
    },
  } as unknown as Locator;
  await assert.rejects(api.download(locator, 0), /프레임 제거/);
  _begin(1, 'failed', blob);
  _progress(1, 'failed');
  assert.equal(queries.length, 0);
});

test('세션 소유권, 대기 시간 초과, 클라이언트별 해제, 탭 내 취소', async () => {
  await assert.rejects(downloadCommand('B', 'download.wait', { tabId: 1, timeoutMs: 0 }), /control/);
  await assert.rejects(api.waitDownload(5), /timed out/);
  const first = api.waitDownload(0);
  const second = downloadCommand('B', 'download.wait', { tabId: 2, timeoutMs: 0 });
  clearDownloads('A');
  await assert.rejects(first, /canceled/);
  _begin(2, 'canceled');
  _progress(2, 'canceled', 'canceled');
  await assert.rejects(second, /interrupted/);
  _begin(1, 'later');
  _progress(1, 'later');
  assert.equal(queries.length, 0);
});
