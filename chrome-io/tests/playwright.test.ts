import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import type { TabContext } from '../src/contracts.js';
import { createPlaywright } from '../src/playwright.js';
import { createAX } from '../src/ax.js';
import { createInput } from '../src/input.js';

test('로케이터 동작은 대화상자를 열면 반환하고 오류와 리스너를 올바르게 처리한다', async () => {
  const page = Object.assign(new EventEmitter(), { locator: () => raw });
  let finish: () => void = () => {};
  let fail: (error: Error) => void = () => {};
  let frameUpdatesActive = false;
  let frameUpdatesStarted = 0;
  let frameUpdatesStopped = 0;
  const raw = {
    click: () => new Promise<void>((resolve, reject) => {
      assert.equal(frameUpdatesActive, true);
      finish = resolve;
      fail = reject;
      page.emit('dialog', { type: 'confirm' });
    }),
    press: async () => { throw new Error('입력 실패'); },
  };
  let currentDialog: unknown;
  page.on('dialog', dialog => { currentDialog = dialog; });
  const ctx = {
    page,
    async withFrameUpdates<T>(action: () => Promise<T>): Promise<T> {
      frameUpdatesActive = true;
      frameUpdatesStarted++;
      try { return await action(); }
      finally {
        frameUpdatesActive = false;
        frameUpdatesStopped++;
      }
    },
  } as unknown as TabContext;
  const locator = createPlaywright(ctx).locator('button');
  await locator.click();
  assert.equal(frameUpdatesActive, false);
  assert.equal(frameUpdatesStarted, 1);
  assert.equal(frameUpdatesStopped, 1);
  assert.deepEqual(currentDialog, { type: 'confirm' });
  assert.equal(page.listenerCount('dialog'), 1);
  finish();
  await assert.rejects(locator.press('Enter'), /입력 실패/);
  assert.equal(page.listenerCount('dialog'), 1);
  await locator.click();
  assert.equal(frameUpdatesActive, false);
  assert.equal(frameUpdatesStarted, 2);
  assert.equal(frameUpdatesStopped, 2);
  fail(new Error('대화상자 이후 실패'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.listenerCount('dialog'), 1);
});

test('포인터 로케이터는 입력 중에만 화면 갱신을 유지하고 force 옵션에서는 건너뛴다', async () => {
  const calls: unknown[][] = [];
  const frameUpdates: string[] = [];
  let frameUpdatesActive = false;
  let failNextAction = false;
  const capture = (name: string, ...args: unknown[]): Promise<void> => {
    const options = name === 'setChecked' ? args[1] : args[0];
    assert.equal(frameUpdatesActive, !(options as { force?: boolean } | undefined)?.force);
    calls.push([name, ...args]);
    if (failNextAction) {
      failNextAction = false;
      return Promise.reject(new Error('입력 실패'));
    }
    return Promise.resolve();
  };
  const raw: any = {
    click: (...args: unknown[]) => capture('click', ...args),
    dblclick: (...args: unknown[]) => capture('dblclick', ...args),
    check: (...args: unknown[]) => capture('check', ...args),
    uncheck: (...args: unknown[]) => capture('uncheck', ...args),
    setChecked: (...args: unknown[]) => capture('setChecked', ...args),
  };
  const ctx = {
    page: Object.assign(new EventEmitter(), { locator: () => raw }),
    async withFrameUpdates<T>(action: () => Promise<T>): Promise<T> {
      frameUpdates.push('start');
      frameUpdatesActive = true;
      try { return await action(); }
      finally {
        frameUpdatesActive = false;
        frameUpdates.push('stop');
      }
    },
  } as unknown as TabContext;
  const locator = createPlaywright(ctx).locator('input');
  const clickOptions = { timeout: 11, position: { x: 2, y: 3 } };
  const dblclickOptions = { timeout: 12, button: 'right' as const };
  const checkOptions = { timeout: 13 };
  const uncheckOptions = { timeout: 14 };
  const setCheckedOptions = { timeout: 15 };

  await locator.click(clickOptions);
  assert.equal(frameUpdatesActive, false);
  await locator.dblclick(dblclickOptions);
  assert.equal(frameUpdatesActive, false);
  await locator.check(checkOptions);
  assert.equal(frameUpdatesActive, false);
  await locator.uncheck(uncheckOptions);
  assert.equal(frameUpdatesActive, false);
  await locator.setChecked(true, setCheckedOptions);
  assert.equal(frameUpdatesActive, false);

  const forceOptions = { force: true };
  await locator.click(forceOptions);
  await locator.dblclick(forceOptions);
  await locator.check(forceOptions);
  await locator.uncheck(forceOptions);
  await locator.setChecked(false, forceOptions);

  assert.deepEqual(frameUpdates, Array(5).fill(['start', 'stop']).flat());
  assert.deepEqual(calls.map(([name]) => name), [
    'click', 'dblclick', 'check', 'uncheck', 'setChecked',
    'click', 'dblclick', 'check', 'uncheck', 'setChecked',
  ]);
  for (const [index, options] of [clickOptions, dblclickOptions, checkOptions, uncheckOptions].entries()) {
    assert.strictEqual(calls[index][1], options);
  }
  assert.equal(calls[4][1], true);
  assert.strictEqual(calls[4][2], setCheckedOptions);
  for (let index = 5; index < 9; index++) assert.strictEqual(calls[index][1], forceOptions);
  assert.equal(calls[9][1], false);
  assert.strictEqual(calls[9][2], forceOptions);

  failNextAction = true;
  await assert.rejects(locator.click(), /입력 실패/);
  assert.equal(frameUpdatesActive, false);
  assert.deepEqual(frameUpdates.slice(-2), ['start', 'stop']);
});

test('접근성 및 CUA 입력도 대화상자를 열면 다음 명령을 허용한다', async () => {
  const pending: (() => void)[] = [];
  const page = Object.assign(new EventEmitter(), {
    mouse: { click: () => new Promise<void>(resolve => { pending.push(resolve); page.emit('dialog'); }) },
    keyboard: {
      down: () => new Promise<void>(resolve => { pending.push(resolve); page.emit('dialog'); }),
      up: async () => {},
    },
  });
  const ctx = { page } as unknown as TabContext;
  const { ax } = createAX(ctx);
  const { cua, dom_cua } = createInput(ctx);
  await ax.click([1, 2]);
  await cua.click({ x: 1, y: 2 });
  await dom_cua.keypress({ keys: ['Enter'] });
  assert.equal(pending.length, 3);
  assert.equal(page.listenerCount('dialog'), 0);
  for (const resolve of pending) resolve();
});

test('로케이터 합성은 원본 로케이터를 전달하고 읽기에서 첫 번째 결과를 사용한다', async () => {
  const calls: unknown[][] = [];
  const raw: any = {
    first() { calls.push(['first']); return this; },
    getAttribute(...args: unknown[]) { calls.push(['getAttribute', ...args]); return Promise.resolve('value'); },
    filter(options: unknown) { calls.push(['filter', options]); return this; },
    and(other: unknown) { calls.push(['and', other]); return this; },
    or(other: unknown) { calls.push(['or', other]); return this; },
    locator(selector: string, options: unknown) { calls.push(['locator', selector, options]); return this; },
    evaluate(fn: unknown, arg: unknown, options: unknown) { calls.push(['evaluate', fn, arg, options]); return Promise.resolve('ok'); },
    evaluateAll(fn: unknown, arg: unknown) { calls.push(['evaluateAll', fn, arg]); return Promise.resolve('all'); },
  };
  const ctx = { page: { locator: () => raw } } as unknown as TabContext;
  const api = createPlaywright(ctx);
  const a = api.locator('a');
  const b = api.locator('b');
  a.filter({ has: b, hasNot: b, hasText: /hi/ });
  a.and(b).or(b).locator('span', { has: b });
  assert.deepEqual(calls[0], ['filter', { has: raw, hasNot: raw, hasText: /hi/ }]);
  assert.deepEqual(calls.slice(1, 4), [['and', raw], ['or', raw], ['locator', 'span', { has: raw, hasNot: undefined }]]);
  assert.equal(await a.getAttribute('id'), 'value');
  assert.deepEqual(calls.slice(4, 6), [['first'], ['getAttribute', 'id', undefined]]);
  const fn = (el: Element, value: string) => { el.textContent = value; return value; };
  assert.equal(await a.evaluate(fn, 'x', { timeout: 12 }), 'ok');
  assert.equal(await a.evaluateAll('els => els.length'), 'all');
  assert.deepEqual(calls[6], ['evaluate', fn, 'x', { timeout: 12 }]);
  assert.deepEqual(calls[7], ['evaluateAll', 'els => els.length', undefined]);
});

test('탐색과 다운로드 이벤트를 동작 전에 준비하고 파일 선택기에 절대 경로만 전달한다', async () => {
  const calls: unknown[][] = [];
  const raw = {};
  const chooser = { isMultiple: () => true, setFiles: async (...args: unknown[]) => { calls.push(['setFiles', ...args]); } };
  const ctx = {
    page: {
      locator: () => raw,
      waitForNavigation: (options: unknown) => { calls.push(['navigation', options]); return Promise.resolve(); },
      waitForEvent: (event: string, options: unknown) => { calls.push(['event', event, options]); return Promise.resolve(chooser); },
    },
    waitDownload: (timeout: unknown) => { calls.push(['download', timeout]); return Promise.resolve({ path: async () => 'x' }); },
    download: (locator: unknown, timeout: unknown) => { calls.push(['media', locator, timeout]); return Promise.resolve('file'); },
  } as unknown as TabContext;
  const api = createPlaywright(ctx);
  assert.equal(await api.expectNavigation(async () => { calls.push(['action']); return 42; }, { url: '**/next' }), 42);
  assert.deepEqual(calls.slice(0, 2), [['navigation', { url: '**/next' }], ['action']]);
  await api.waitForEvent('download', { timeout: 10 });
  assert.equal(await api.locator('a').downloadMedia({ timeout: 20 }), 'file');
  assert.deepEqual(calls.slice(2, 4), [['download', 10], ['media', raw, 20]]);
  const fileChooser = await api.waitForEvent('filechooser', { timeout: 30 });
  assert.equal(fileChooser.isMultiple(), true);
  await assert.rejects(fileChooser.setFiles('relative.txt'), /File path must be absolute/);
  const absolute = process.platform === 'win32' ? 'C:\\test.txt' : '/tmp/test.txt';
  await fileChooser.setFiles(absolute, { timeout: 5 });
  assert.deepEqual(calls.at(-1), ['setFiles', absolute, { timeout: 5 }]);
});
