import test from 'node:test';
import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';
import { readBackground } from '../src/content.js';
import type { BrowserDesktop as B } from '../src/chrome-api.js';
import type { Wire } from '../src/contracts.js';

type MockPage = Pick<Page, 'on' | 'goto' | 'url' | 'title' | 'content' | 'locator' | 'ariaSnapshot'>;

function _page(values: {
  url?: string;
  title?: string;
  content?: string;
  text?: string;
  snapshot?: string;
  goto?: (url: string, options?: { timeout?: number }) => Promise<unknown>;
} = {}) {
  const calls: unknown[] = [];
  const listeners = new Map<string, (...args: any[]) => void>();
  const page: MockPage = {
    on(event: string, listener: (...args: any[]) => void) { listeners.set(event, listener); return this as Page; },
    async goto(url, options) { calls.push(['goto', url, options]); await values.goto?.(url, options); return null; },
    url: () => values.url ?? 'https://final.example/path',
    title: async () => values.title ?? 'Page title',
    content: async () => { calls.push(['content']); return values.content ?? '<html></html>'; },
    locator(selector: string) {
      return { innerText: async (options?: { timeout?: number }) => { calls.push(['innerText', selector, options]); return values.text ?? 'Page text'; } } as never;
    },
    ariaSnapshot: async (options?: { mode?: 'ai' | 'default'; timeout?: number }) => {
      calls.push(['ariaSnapshot', options]);
      return values.snapshot ?? 'Page snapshot';
    },
  };
  return { page: page as Page, calls, dialog: (dismiss: () => Promise<void>) => listeners.get('dialog')?.({ dismiss }) };
}

function _wire(options: { failCreate?: boolean; failClose?: boolean } = {}) {
  const calls: { method: string; params?: Record<string, unknown> }[] = [];
  let nextId = 1;
  const wire: Wire = {
    profileId: 'test', connected: true,
    async call<T>(method: string, params?: Record<string, unknown>) {
      calls.push({ method, params });
      if (method === 'tabs.new') {
        if (options.failCreate) throw new Error('create failed');
        return { id: nextId++, windowId: 1, active: false } as T;
      }
      if (method === 'tabs.close' && options.failClose) throw new Error('close failed');
      return undefined as T;
    },
    subscribe() { return () => {}; },
    close() {},
  };
  return { wire, calls };
}

test('네 개의 비활성 백그라운드 탭에서 겹쳐 읽고 완료 순서와 무관하게 입력 순서로 반환한다', async () => {
  const { wire, calls } = _wire();
  let activeNavigations = 0;
  let maxActiveNavigations = 0;
  let released = false;
  const releaseById = new Map<number, () => void>();
  const navigationOrder: number[] = [];
  const completionOrder: number[] = [];
  let resolveFourStarted!: () => void;
  const fourStarted = new Promise<void>(resolve => { resolveFourStarted = resolve; });

  const operation = readBackground(
    { urls: ['first', 'second', 'third', 'fourth'], contentType: 'html', timeoutMs: 3500 },
    wire,
    async native => _page({
      url: `https://final.example/${native.id}`,
      title: `title ${native.id}`,
      content: `content ${native.id}`,
      goto: async () => {
        activeNavigations += 1;
        maxActiveNavigations = Math.max(maxActiveNavigations, activeNavigations);
        navigationOrder.push(native.id);
        if (navigationOrder.length === 4) resolveFourStarted();
        if (!released) await new Promise<void>(resolve => { releaseById.set(native.id, resolve); });
        completionOrder.push(native.id);
        activeNavigations -= 1;
      },
    }).page,
    address => `https://${address}/`,
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  const overlapped = await Promise.race([
    fourStarted.then(() => true),
    new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 1000); }),
  ]);
  if (timer) clearTimeout(timer);
  released = true;
  for (const id of [4, 3, 2, 1]) releaseById.get(id)?.();
  const results = await operation;

  assert.equal(overlapped, true, 'four navigations should be active together');
  assert.equal(maxActiveNavigations, 4);
  assert.deepEqual(navigationOrder, [1, 2, 3, 4]);
  assert.deepEqual(completionOrder, [4, 3, 2, 1]);
  assert.deepEqual(results, [1, 2, 3, 4].map(id => ({
    content: `content ${id}`,
    title: `title ${id}`,
    url: `https://final.example/${id}`,
  })));
  assert.deepEqual(calls.filter(call => call.method === 'tabs.new').map(call => call.params), [
    { visible: false }, { visible: false }, { visible: false }, { visible: false },
  ]);
  assert.deepEqual(calls.filter(call => call.method === 'tabs.close').map(call => call.params?.tabId).sort(), [1, 2, 3, 4]);
});

test('주소 입력 순서와 각 콘텐츠 표현을 보존한다', async () => {
  const types: B.TabsContentType[] = ['html', 'text', 'domSnapshot'];
  const labels: Record<B.TabsContentType, string> = { html: 'html', text: 'text', domSnapshot: 'snapshot' };
  for (const contentType of types) {
    const { wire, calls: wireCalls } = _wire();
    const pageCalls = new Map<number, unknown[]>();
    const urls = ['first.example', 'second.example'];
    const results = await readBackground(
      { urls, contentType, timeoutMs: 4000 },
      wire,
      async native => {
        const page = _page({
          url: `https://final.example/${native.id}`,
          title: `title ${native.id}`,
          content: `html ${native.id}`,
          text: `text ${native.id}`,
          snapshot: `snapshot ${native.id}`,
        });
        pageCalls.set(native.id, page.calls);
        return page.page;
      },
      address => `https://${address}/`,
    );

    assert.deepEqual(results, urls.map((_, index) => ({
      content: `${labels[contentType]} ${index + 1}`,
      title: `title ${index + 1}`,
      url: `https://final.example/${index + 1}`,
    })));
    assert.equal(wireCalls.filter(call => call.method === 'tabs.new').length, 2);
    assert.deepEqual(wireCalls.filter(call => call.method === 'tabs.new').map(call => call.params), [
      { visible: false }, { visible: false },
    ]);
    assert.deepEqual(wireCalls.filter(call => call.method === 'tabs.close').map(call => call.params?.tabId).sort(), [1, 2]);
    assert.equal(wireCalls.filter(call => call.method === 'tabs.close').length, 2);
    assert.deepEqual(pageCalls.get(1)?.[0], ['goto', 'https://first.example/', { timeout: 4000 }]);
    assert.deepEqual(pageCalls.get(2)?.[0], ['goto', 'https://second.example/', { timeout: 4000 }]);
    if (contentType === 'html') assert.deepEqual(pageCalls.get(1)?.[1], ['content']);
    if (contentType === 'text') assert.deepEqual(pageCalls.get(1)?.[1], ['innerText', 'body', { timeout: 4000 }]);
    if (contentType === 'domSnapshot') assert.deepEqual(pageCalls.get(1)?.[1], ['ariaSnapshot', { mode: 'ai', timeout: 4000 }]);
  }
});

test('정규화, 생성, 탐색과 추출 실패는 배치를 중단하지 않고 null 콘텐츠를 반환한다', async () => {
  const { wire, calls } = _wire();
  const pages = new Map([
    [1, _page({ url: 'chrome-error://chromewebdata/', goto: async () => { throw new Error('navigation failed'); } })],
    [2, _page({ url: 'https://resolved.example/extract' })],
    [3, _page({ content: 'html 3', url: 'https://good.example/final' })],
  ]);
  const results = await readBackground(
    { urls: ['bad address', 'nav-failure', 'extract-failure', 'good'], contentType: 'html' },
    wire,
    async native => {
      const page = pages.get(native.id)!;
      if (native.id === 2) {
        page.page.content = async () => { throw new Error('extract failed'); };
      }
      return page.page;
    },
    address => {
      if (address === 'bad address') throw new Error('invalid URL');
      return `https://${address}/`;
    },
  );

  assert.deepEqual(results.map(result => result.content), [null, null, null, 'html 3']);
  assert.deepEqual(results.map(result => result.url), [
    'bad address', 'https://nav-failure/', 'https://resolved.example/extract', 'https://good.example/final',
  ]);
  assert.equal(calls.filter(call => call.method === 'tabs.new').length, 3);
  assert.deepEqual(calls.filter(call => call.method === 'tabs.close').map(call => call.params?.tabId).sort(), [1, 2, 3]);
});

test('attach 실패 뒤에도 생성한 임시 탭을 닫고 나머지 주소를 처리한다', async () => {
  const { wire, calls } = _wire();
  const results = await readBackground(
    { urls: ['attach-failure', 'success'], contentType: 'text' },
    wire,
    async native => {
      if (native.id === 1) throw new Error('attach failed');
      return _page({ text: 'loaded' }).page;
    },
    address => `https://${address}/`,
  );

  assert.deepEqual(results.map(result => result.content), [null, 'loaded']);
  assert.equal(calls.filter(call => call.method === 'tabs.new').length, 2);
  assert.deepEqual(calls.filter(call => call.method === 'tabs.close').map(call => call.params?.tabId).sort(), [1, 2]);
});

test('임시 탭 생성 실패는 요청 주소의 null 결과로 반환한다', async () => {
  const { wire, calls } = _wire({ failCreate: true });
  const results = await readBackground(
    { urls: ['not-opened'], contentType: 'html' },
    wire,
    async () => { throw new Error('attach should not run'); },
    address => `https://${address}/`,
  );

  assert.deepEqual(results, [{ content: null, title: null, url: 'https://not-opened/' }]);
  assert.deepEqual(calls.map(call => call.method), ['tabs.new']);
});

test('페이지 대화상자를 닫고 닫기 실패는 호출자에게 전달한다', async () => {
  const { wire } = _wire();
  let dismissed = false;
  const result = await readBackground(
    { urls: ['dialog'], contentType: 'html' },
    wire,
    async () => {
      let page: ReturnType<typeof _page>;
      page = _page({ goto: async () => { page.dialog(async () => { dismissed = true; }); } });
      return page.page;
    },
    address => `https://${address}/`,
  );
  assert.equal(result[0].content, '<html></html>');
  assert.equal(dismissed, true);

  const failingWire = _wire({ failClose: true });
  await assert.rejects(readBackground(
    { urls: ['close-failure'], contentType: 'html' },
    failingWire.wire,
    async () => _page().page,
  ), /close failed/);
  assert.deepEqual(failingWire.calls.map(call => call.method), ['tabs.new', 'tabs.close']);
});

test('닫기 실패 시 새 주소를 더 받지 않고 활성 탭 정리가 끝난 뒤 실패를 반환한다', async () => {
  const calls: { method: string; params?: Record<string, unknown> }[] = [];
  let nextId = 0;
  let closeCalls = 0;
  let navigationCalls = 0;
  let settled = false;
  let releasedNavigation = false;
  let releaseCleanup!: () => void;
  let resolveFourNavigations!: () => void;
  let resolveFourCloses!: () => void;
  let resolveFailedClose!: () => void;
  const cleanupGate = new Promise<void>(resolve => { releaseCleanup = resolve; });
  const fourNavigations = new Promise<void>(resolve => { resolveFourNavigations = resolve; });
  const fourCloses = new Promise<void>(resolve => { resolveFourCloses = resolve; });
  const failedClose = new Promise<void>(resolve => { resolveFailedClose = resolve; });
  const wire: Wire = {
    profileId: 'test', connected: true,
    async call<T>(method: string, params?: Record<string, unknown>) {
      calls.push({ method, params });
      if (method === 'tabs.new') return { id: ++nextId, windowId: 1, active: false } as T;
      if (method === 'tabs.close') {
        const tabId = params?.tabId as number;
        closeCalls += 1;
        if (closeCalls === 4) resolveFourCloses();
        if (tabId === 1) {
          resolveFailedClose();
          throw new Error('close failed');
        }
        await cleanupGate;
        return undefined as T;
      }
      return undefined as T;
    },
    subscribe() { return () => {}; },
    close() {},
  };

  const operation = readBackground(
    { urls: ['one', 'two', 'three', 'four', 'five', 'six'], contentType: 'html' },
    wire,
    async native => _page({
      goto: async () => {
        navigationCalls += 1;
        if (navigationCalls === 4) resolveFourNavigations();
        if (!releasedNavigation) await fourNavigations;
      },
    }).page,
    address => `https://${address}/`,
  ).then(
    () => { settled = true; return null; },
    error => { settled = true; return error; },
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  const allFourStarted = await Promise.race([
    fourNavigations.then(() => true),
    new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 1000); }),
  ]);
  if (timer) clearTimeout(timer);
  releasedNavigation = true;
  if (!allFourStarted) resolveFourNavigations();
  await failedClose;

  timer = undefined;
  const allFourClosed = await Promise.race([
    fourCloses.then(() => true),
    new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 1000); }),
  ]);
  if (timer) clearTimeout(timer);
  const returnedBeforeCleanup = settled;
  const createdBeforeCleanup = calls.filter(call => call.method === 'tabs.new').length;
  releaseCleanup();
  const outcome = await operation;

  assert.equal(allFourStarted, true, 'four tabs should be active before one close fails');
  assert.equal(allFourClosed, true, 'all active tabs should reach cleanup');
  assert.equal(returnedBeforeCleanup, false, 'the fatal error must wait for other tabs to close');
  assert.equal(createdBeforeCleanup, 4, 'no fifth URL should start after a fatal close error');
  assert.match(String(outcome), /close failed/);
  assert.deepEqual(calls.filter(call => call.method === 'tabs.close').map(call => call.params?.tabId).sort(), [1, 2, 3, 4]);
});
