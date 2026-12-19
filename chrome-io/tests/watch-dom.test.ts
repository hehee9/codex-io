/** @description DOM 변경 힌트의 묶음 처리와 감시 수명 검증 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import type { Page } from 'playwright-core';
import { observeTabChanges } from '../src/watch-dom.js';

function _frame() {
  const observers: { callback: (records: unknown[]) => void; connected: boolean }[] = [];
  let disposed = 0;
  let evaluations = 0;
  const frame = {
    isDetached: () => false,
    async evaluateHandle(fn: () => unknown) {
      class MutationObserver {
        state: { callback: (records: unknown[]) => void; connected: boolean };
        constructor(callback: (records: unknown[]) => void) {
          this.state = { callback, connected: false };
          observers.push(this.state);
        }
        observe() { this.state.connected = true; }
        disconnect() { this.state.connected = false; }
      }
      class Style {
        properties = new Map<string, { value: string; priority: string }>();
        set cssText(text: string) {
          this.properties.clear();
          for (const declaration of text.split(';')) {
            const [name, rawValue] = declaration.split(':');
            if (!rawValue) continue;
            const value = rawValue.trim();
            const important = value.endsWith('!important');
            this.properties.set(name.trim(), {
              value: important ? value.slice(0, -10).trim() : value,
              priority: important ? 'important' : '',
            });
          }
        }
        get cssText() {
          return [...this.properties].map(([name, value]) => `${name}: ${value.value}${value.priority ? ' !important' : ''};`).join(' ');
        }
        getPropertyValue(name: string) { return this.properties.get(name)?.value ?? ''; }
        getPropertyPriority(name: string) { return this.properties.get(name)?.priority ?? ''; }
        removeProperty(name: string) { this.properties.delete(name); }
      }
      const value = runInNewContext(`(${fn.toString()})()`, {
        MutationObserver, document: { createElement: () => ({ style: new Style() }) }, setTimeout, clearTimeout,
        __name: (value: unknown) => value,
        addEventListener() {}, removeEventListener() {},
      });
      return {
        async evaluate(action: (value: any) => unknown) { evaluations++; return action(value); },
        async dispose() { disposed++; },
      };
    },
  };
  return {
    frame, observers,
    mutate(records: unknown[] = [{ type: 'childList' }]) {
      for (const observer of observers) if (observer.connected) observer.callback(records);
    },
    get disposed() { return disposed; },
    get evaluations() { return evaluations; },
  };
}

test('연속 변경을 묶고 탐색 후 재설치하며 중단 시 감시 해제', async () => {
  const main = _frame();
  const child = _frame();
  const page = Object.assign(new EventEmitter(), {
    isClosed: () => false,
    frames: () => [main.frame, child.frame],
  });
  const controller = new AbortController();
  let notifications = 0;
  const cleanup = await observeTabChanges(page as unknown as Page, controller.signal, () => { notifications++; });
  main.mutate();
  await setImmediate();
  assert.equal(notifications, 1);
  for (let i = 0; i < 10; i++) main.mutate();
  await delay(80);
  assert.equal(notifications, 2);
  await delay(80);
  assert.equal(notifications, 2);

  page.emit('framenavigated', main.frame);
  await delay(0);
  assert.equal(main.observers.filter(observer => observer.connected).length, 1);
  child.mutate();
  await delay(100);
  assert.equal(notifications, 3);

  controller.abort();
  await cleanup();
  assert.equal(main.observers.some(observer => observer.connected), false);
  assert.equal(child.observers.some(observer => observer.connected), false);
  assert.equal(main.disposed, 2);
  assert.equal(child.disposed, 1);
  assert.deepEqual(page.eventNames(), []);
});

test('스크린샷의 커서 숨김과 복원만 무시하고 다른 스타일 변경을 전달', async () => {
  const main = _frame();
  const page = Object.assign(new EventEmitter(), {
    isClosed: () => false,
    frames: () => [main.frame],
  });
  let notifications = 0;
  const cleanup = await observeTabChanges(page as unknown as Page, new AbortController().signal, () => { notifications++; });
  let current: string | null = null;
  const element = { matches: () => true, getAttribute: () => current };
  const change = (oldValue: string | null, next: string | null) => {
    current = next;
    main.mutate([{ type: 'attributes', attributeName: 'style', target: element, oldValue }]);
  };
  const hidden = 'caret-color: transparent !important;';
  change(null, hidden);
  change(hidden, hidden);
  change(hidden, '');
  await setImmediate();
  assert.equal(notifications, 0);

  change('color: red;', 'color: blue; caret-color: transparent !important;');
  await setImmediate();
  assert.equal(notifications, 1);
  await delay(70);
  change('caret-color: red;', 'caret-color: blue;');
  await setImmediate();
  assert.equal(notifications, 2);
  await cleanup();
});

test('변경이 없는 대기 갱신 후에도 다음 변경을 전달', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const main = _frame();
  const page = Object.assign(new EventEmitter(), {
    isClosed: () => false,
    frames: () => [main.frame],
  });
  let notifications = 0;
  const cleanup = await observeTabChanges(page as unknown as Page, new AbortController().signal, () => { notifications++; });
  assert.equal(main.evaluations, 1);
  t.mock.timers.tick(20_000);
  await setImmediate();
  assert.equal(main.evaluations, 3);
  assert.equal(notifications, 0);
  main.mutate();
  await setImmediate();
  assert.equal(notifications, 1);
  await cleanup();
  const evaluationsAfterCleanup = main.evaluations;
  t.mock.timers.tick(20_000);
  await setImmediate();
  assert.equal(main.evaluations, evaluationsAfterCleanup);
});

test('예상하지 않은 초기 설치 오류는 호출자에게 전달하고 리스너를 정리', async () => {
  const frame = _frame();
  frame.frame.evaluateHandle = async () => { throw new Error('unexpected failure'); };
  const page = Object.assign(new EventEmitter(), {
    isClosed: () => false,
    frames: () => [frame.frame],
  });
  await assert.rejects(observeTabChanges(page as unknown as Page, new AbortController().signal, () => {}), /unexpected failure/);
  assert.deepEqual(page.eventNames(), []);
});
