/** @description 감시 중인 페이지의 DOM 변경을 화면 갱신 힌트로 전달 */

import type { Frame, JSHandle, Page } from 'playwright-core';
import { setTimeout as delay } from 'node:timers/promises';

type ObserverHandle = JSHandle<{
  wait(): Promise<boolean | null>;
  pulse(): void;
  stop(): void;
}>;

/** @description 탐색 또는 탭 종료로 사라진 실행 컨텍스트 확인 */
function _contextLost(error: unknown): boolean {
  return error instanceof Error && /Execution context was destroyed|Cannot find context with specified id|Frame was detached|Target page, context or browser has been closed/.test(error.message);
}

/** @description 비동기 감시 오류 기록 */
function _report(error: unknown): void {
  console.error('DOM watch error:', error);
}

/** @description 프레임별 변경 감시 및 감시 종료 시 정리 */
export async function observeTabChanges(page: Page, signal: AbortSignal, notify: () => void): Promise<() => Promise<void>> {
  const observers = new Map<Frame, { active: boolean; handle?: ObserverHandle }>();
  const revisions = new Map<Frame, number>();
  const tasks = new Set<Promise<void>>();
  let stopped = false;
  let cleanupPromise: Promise<void> | undefined;

  const remove = async (frame: Frame) => {
    const entry = observers.get(frame);
    if (!entry) return;
    observers.delete(frame);
    entry.active = false;
    if (entry.handle) {
      try {
        await entry.handle.evaluate(observer => observer.stop());
      } catch (error) {
        if (!_contextLost(error)) throw error;
      } finally {
        await entry.handle.dispose();
      }
    }
  };

  const install = async (frame: Frame) => {
    const revision = (revisions.get(frame) ?? 0) + 1;
    revisions.set(frame, revision);
    await remove(frame);
    if (stopped || revisions.get(frame) !== revision || frame.isDetached()) return;
    const entry: { active: boolean; handle?: ObserverHandle } = { active: true };
    observers.set(frame, entry);
    try {
      const handle = await frame.evaluateHandle(() => {
        let pending = false;
        let resolve: ((changed: boolean | null) => void) | undefined;
        let active = true;
        const observer = new MutationObserver(records => {
          const changed = records.some(record => {
            if (record.type !== 'attributes' || record.attributeName !== 'style') return true;
            const element = record.target as Element;
            if (!element.matches('input,textarea,[contenteditable]')) return true;
            const before = document.createElement('span').style;
            const after = document.createElement('span').style;
            before.cssText = record.oldValue ?? '';
            after.cssText = element.getAttribute('style') ?? '';
            const hidden = (style: CSSStyleDeclaration) =>
              style.getPropertyValue('caret-color') === 'transparent' &&
              style.getPropertyPriority('caret-color') === 'important';
            if (!hidden(before) && !hidden(after)) return true;
            before.removeProperty('caret-color');
            after.removeProperty('caret-color');
            return before.cssText !== after.cssText;
          });
          if (!changed) return;
          if (resolve) {
            const waiting = resolve;
            resolve = undefined;
            waiting(true);
          } else {
            pending = true;
          }
        });
        observer.observe(document, {
          subtree: true, childList: true, attributes: true, attributeOldValue: true, characterData: true,
        });
        const stop = () => {
          active = false;
          observer.disconnect();
          resolve?.(false);
          resolve = undefined;
        };
        addEventListener('pagehide', stop, { once: true });
        return {
          wait() {
            if (!active) return Promise.resolve(false);
            if (pending) {
              pending = false;
              return Promise.resolve(true);
            }
            return new Promise<boolean | null>(done => { resolve = done; });
          },
          pulse() {
            resolve?.(null);
            resolve = undefined;
          },
          stop() {
            removeEventListener('pagehide', stop);
            stop();
          },
        };
      });
      entry.handle = handle;
      if (!entry.active || stopped) {
        try {
          await handle.evaluate(observer => observer.stop());
        } finally {
          await handle.dispose();
        }
        return;
      }
      void (async () => {
        while (entry.active && !stopped) {
          let changed: boolean | null;
          const timer = setTimeout(() => {
            void handle.evaluate(observer => observer.pulse()).catch(error => {
              if (!_contextLost(error)) _report(error);
            });
          }, 20_000);
          try {
            changed = await handle.evaluate(observer => observer.wait());
          } catch (error) {
            if (!_contextLost(error)) _report(error);
            return;
          } finally {
            clearTimeout(timer);
          }
          if (changed === false || !entry.active || stopped) return;
          if (changed === null) continue;
          notify();
          await delay(50);
        }
      })().catch(_report);
    } catch (error) {
      if (!_contextLost(error)) throw error;
    }
  };

  const start = (frame: Frame) => {
    const task = install(frame);
    tasks.add(task);
    void task.then(() => tasks.delete(task), () => tasks.delete(task));
    return task;
  };
  const onNavigation = (frame: Frame) => { void start(frame).catch(_report); };
  const onDetach = (frame: Frame) => {
    revisions.set(frame, (revisions.get(frame) ?? 0) + 1);
    void remove(frame).catch(_report);
  };
  const cleanup = () => {
    if (cleanupPromise) return cleanupPromise;
    stopped = true;
    signal.removeEventListener('abort', onAbort);
    page.off('framenavigated', onNavigation);
    page.off('framedetached', onDetach);
    page.off('close', onAbort);
    cleanupPromise = (async () => {
      await Promise.all([...observers.keys()].map(remove));
      await Promise.all(tasks);
    })();
    return cleanupPromise;
  };
  const onAbort = () => { void cleanup().catch(_report); };
  page.on('framenavigated', onNavigation);
  page.on('framedetached', onDetach);
  page.on('close', onAbort);
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted || page.isClosed()) await cleanup();
  else {
    try {
      await Promise.all(page.frames().map(start));
    } catch (error) {
      await cleanup();
      throw error;
    }
  }
  return cleanup;
}
