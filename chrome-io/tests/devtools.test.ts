import test from 'node:test';
import assert from 'node:assert/strict';
import { createDevtools } from '../src/devtools.js';
import type { Wire, WireEvent } from '../src/contracts.js';

function _wire() {
  const listeners = new Set<(event: WireEvent) => void>();
  const calls: unknown[] = [];
  const wire: Wire = {
    profileId: 'test', connected: true,
    async call(method, params, timeout) { calls.push({ method, params, timeout }); return {} as never; },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    close() {},
  };
  return { wire, calls, emit(method: string, params: Record<string, unknown> = {}, source: { tabId: number; sessionId?: string } = { tabId: 1 }) {
    for (const listener of listeners) listener({ event: 'cdp', params: { method, params, source } });
  } };
}

test('커서, 필터, 대기 및 버퍼 잘림', async () => {
  const w = _wire();
  const d = createDevtools(w.wire, 1);
  const cursor = (await d.cdp.readEvents()).cursor;
  const pending = d.cdp.readEvents({ afterSequence: cursor, methods: ['Runtime.test'], timeoutMs: 1000 });
  w.emit('Page.test');
  w.emit('Runtime.test', { value: 1 });
  assert.equal((await pending).events[0].params?.value, 1);
  w.emit('Runtime.test', { value: 2 });
  const first = await d.cdp.readEvents({ afterSequence: cursor, methods: ['Runtime.test'], limit: 1 });
  assert.equal(first.hasMore, true);
  assert.equal((await d.cdp.readEvents({ afterSequence: first.cursor, methods: ['Runtime.test'] })).events[0].params?.value, 2);
  for (let i = 0; i < 1001; i++) w.emit('Page.test');
  assert.equal((await d.cdp.readEvents({ afterSequence: cursor })).truncated, true);
  await assert.rejects(d.cdp.readEvents({ methods: [] }));
  d.dispose();
});

test('동시 대기자의 메서드 및 타깃 필터와 페이지 순서', async () => {
  const w = _wire();
  const d = createDevtools(w.wire, 1);
  w.emit('Target.attachedToTarget', { sessionId: 's1', targetInfo: { targetId: 't1' } });
  w.emit('Target.attachedToTarget', { sessionId: 's2', targetInfo: { targetId: 't2' } });
  const cursor = (await d.cdp.readEvents()).cursor;
  let firstResolved = false;
  let secondResolved = false;
  const first = d.cdp.readEvents({ afterSequence: cursor, methods: ['Runtime.expected'], target: { targetId: 't1' }, timeoutMs: 1000 })
    .then(result => { firstResolved = true; return result; });
  const second = d.cdp.readEvents({ afterSequence: cursor, methods: ['Page.expected'], target: { targetId: 't2' }, timeoutMs: 1000 })
    .then(result => { secondResolved = true; return result; });

  w.emit('Runtime.expected', { value: 'wrong target' }, { tabId: 1, sessionId: 's2' });
  w.emit('Page.expected', { value: 'wrong method' }, { tabId: 1, sessionId: 's1' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(firstResolved, false);
  assert.equal(secondResolved, false);

  w.emit('Page.expected', { value: 1 }, { tabId: 1, sessionId: 's2' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(firstResolved, false);
  assert.equal(secondResolved, true);
  w.emit('Runtime.expected', { value: 1 }, { tabId: 1, sessionId: 's1' });
  await Promise.all([first, second]);

  w.emit('Runtime.expected', { value: 2 }, { tabId: 1, sessionId: 's1' });
  const firstPage = await d.cdp.readEvents({ afterSequence: cursor, methods: ['Runtime.expected'], target: { targetId: 't1' }, limit: 1 });
  assert.equal(firstPage.events[0].params?.value, 1);
  assert.equal(firstPage.hasMore, true);
  const nextPage = await d.cdp.readEvents({ afterSequence: firstPage.cursor, methods: ['Runtime.expected'], target: { targetId: 't1' }, limit: 1 });
  assert.equal(nextPage.events[0].params?.value, 2);
  assert.equal(nextPage.hasMore, false);
  const sessionFiltered = await d.cdp.readEvents({ afterSequence: cursor, methods: ['Runtime.expected'], target: { sessionId: 's1' }, limit: 2 });
  assert.deepEqual(sessionFiltered.events.map(event => event.params?.value), [1, 2]);
  d.dispose();
});

test('대기 시간 초과 및 dispose 해제', async () => {
  const w = _wire();
  const d = createDevtools(w.wire, 1);
  const timedOut = await d.cdp.readEvents({ afterSequence: 0, methods: ['Runtime.missing'], timeoutMs: 10 });
  assert.deepEqual(timedOut.events, []);

  const pending = d.cdp.readEvents({ afterSequence: 0, methods: ['Runtime.disposed'], timeoutMs: 1000 });
  d.dispose();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const disposed = await Promise.race([
    pending,
    new Promise<null>(resolve => { deadline = setTimeout(() => resolve(null), 100); }),
  ]);
  if (deadline) clearTimeout(deadline);
  assert.notEqual(disposed, null);
  assert.deepEqual(disposed, { cursor: 0, events: [], hasMore: false, truncated: false });
});

test('자식 타깃 전송과 분리된 타깃의 버퍼 조회', async () => {
  const w = _wire();
  const d = createDevtools(w.wire, 1);
  w.emit('Target.attachedToTarget', { sessionId: 's', targetInfo: { targetId: 't' } });
  w.emit('Runtime.test', { child: true }, { tabId: 1, sessionId: 's' });
  await d.cdp.send('Runtime.evaluate', { expression: '1' }, { target: { targetId: 't' }, timeoutMs: 50 });
  assert.deepEqual(w.calls[0], { method: 'cdp.send', params: { tabId: 1, method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: 's' }, timeout: 50 });
  w.emit('Target.detachedFromTarget', { sessionId: 's' });
  w.emit('Runtime.test', { child: true }, { tabId: 1, sessionId: 's' });
  assert.equal((await d.cdp.readEvents({ afterSequence: 0, target: { targetId: 't' } })).events.length, 1);
  await assert.rejects(d.cdp.send('Runtime.evaluate', {}, { target: { targetId: 't' } }));
  await assert.rejects(d.cdp.send('Browser.close'));
  d.dispose();
});

test('탭 로그 수집, 필터 및 민감 정보 마스킹', async () => {
  const w = _wire();
  const d = createDevtools(w.wire, 1);
  w.emit('Runtime.consoleAPICalled', { type: 'warning', args: [{ value: 'token=abc' }], timestamp: 0 });
  w.emit('Runtime.exceptionThrown', { timestamp: 0, exceptionDetails: { text: 'failed', url: 'https://example.com' } });
  w.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'other' }] }, { tabId: 2 });
  assert.deepEqual(await d.dev.logs({ levels: ['warning'] }), [{ level: 'warn', message: 'token=[REDACTED]', timestamp: '1970-01-01T00:00:00.000Z' }]);
  assert.equal((await d.dev.logs({ filter: 'failed' }))[0].url, 'https://example.com');
  d.dispose();
});
