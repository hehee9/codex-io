/** @description 실제 탭 핸들과 연결한 이벤트 기반 화면 감시 */

import { setTimeout as delay } from 'node:timers/promises';
import type { Frame, Page } from 'playwright-core';
import type { TabTransport, WatchRaster } from './transport.js';
import { observeTabChanges } from './watch-dom.js';
import { encodeWatchJpeg, type ClipRect } from './watch-raster.js';

type TabCaptureBinding = {
  page: Page;
  profileId: string;
  tabId: number;
  isConnected(): boolean;
  watchFrames: TabTransport['watchFrames'];
  renderRaster(frame: WatchRaster, clip?: ClipRect): Promise<Buffer | undefined>;
};
type RegisteredTab = TabCaptureBinding & { watchers: Set<() => Promise<void>> };

export type TabCaptureRegistration = {
  rebind(tab: object): void;
  dispose(): Promise<void>;
};

const registrations = new WeakMap<object, RegisteredTab>();
const rasterWaitMs = 100;

/** @description 탭 핸들에 현재 Playwright 페이지와 프로필 식별자를 연결 */
export function registerTabCapture(tab: object, binding: TabCaptureBinding): TabCaptureRegistration {
  const registration: RegisteredTab = { ...binding, watchers: new Set() };
  for (const cleanup of registrations.get(tab)?.watchers ?? []) void cleanup();
  registrations.set(tab, registration);
  let registeredTab = tab;
  return {
    rebind(nextTab) {
      if (nextTab === registeredTab) return;
      const previous = registrations.get(nextTab);
      if (previous) {
        for (const cleanup of previous.watchers) void cleanup();
      }
      if (registrations.get(registeredTab) === registration) registrations.delete(registeredTab);
      registeredTab = nextTab;
      registrations.set(registeredTab, registration);
    },
    async dispose() {
      if (registrations.get(registeredTab) === registration) registrations.delete(registeredTab);
      await Promise.all([...registration.watchers].map(cleanup => cleanup()));
    },
  };
}

/** @description 기존 스크린샷 계약에 맞춰 잘라낼 사각형을 복사 */
function _clip(value: unknown): ClipRect | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('clip must be an object with x, y, width, and height.');
  }
  const { x, y, width, height } = value as Record<string, unknown>;
  if (![x, y, width, height].every(item => typeof item === 'number' && Number.isFinite(item)) ||
      (width as number) <= 0 || (height as number) <= 0) {
    throw new TypeError('clip x, y, width, and height must be finite numbers, and width and height must be greater than 0.');
  }
  return { x: x as number, y: y as number, width: width as number, height: height as number };
}

/** @description URL의 웹 출처를 비교 */
function _origin(url: string): string {
  return new URL(url).origin;
}

/** @description 열린 탭 핸들을 원래 페이지에 고정해 JPEG 프레임을 캡처 */
export function createTabCapture(tab: unknown, clip?: unknown, intervalMs = 150): {
  label: string;
  capture: (signal: AbortSignal) => Promise<string>;
  waitForChange: (signal: AbortSignal) => Promise<string>;
} {
  if (!tab || typeof tab !== 'object') throw new TypeError('Expected an open Chrome tab object.');
  const registration = registrations.get(tab);
  if (!registration) throw new Error('The Chrome tab handle is not open or has already been released.');

  const page = registration.page;
  const mainFrame = page.mainFrame();
  const initialOrigin = _origin(page.url());
  const rect = _clip(clip);
  let crossOriginNavigation = false;
  let captureSignal: AbortSignal | undefined;
  let active = true;
  let dirty = false;
  let latest: WatchRaster | undefined;
  let latestKey: string | undefined;
  let capturedKey: string | undefined;
  let navigationTime = 0;
  let navigationGeneration = 0;
  let rasterTimestamp = 0;
  let domCaptureAt = 0;
  let lastPreciseAt = 0;
  let borrowedStream = false;
  let previous: string | undefined;
  let wake: (() => void) | undefined;
  let streamError: Error | undefined;
  const lifecycle = new AbortController();
  let stream: ReturnType<TabCaptureBinding['watchFrames']> | undefined;
  let observer: ReturnType<typeof observeTabChanges> | undefined;
  let stopping: Promise<void> | undefined;

  const _assertCurrent = (signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!active || registrations.get(tab) !== registration) {
      throw new Error('This tab capture has ended or the tab connection has been replaced.');
    }
    if (!registration.isConnected() || page.isClosed()) {
      throw new Error('The original Chrome tab connection has been closed.');
    }
    if (_origin(page.url()) !== initialOrigin) crossOriginNavigation = true;
    if (crossOriginNavigation) throw new Error('The tab navigated to a different origin after the watch started.');
    if (streamError) throw streamError;
  };
  const _notify = (error?: Error) => {
    if (!active) return;
    if (error) streamError = error;
    if (!dirty) domCaptureAt = performance.now() + rasterWaitMs;
    dirty = true;
    wake?.();
  };
  const _compositorFrame = (frame: WatchRaster | Error) => {
    if (!active) return;
    if (frame instanceof Error) {
      _notify(frame);
      return;
    }
    const { deviceWidth, deviceHeight, offsetTop, pageScaleFactor, scrollOffsetX, scrollOffsetY, timestamp } = frame.metadata;
    if (timestamp !== undefined) {
      if (timestamp < navigationTime || timestamp < rasterTimestamp) return;
      rasterTimestamp = timestamp;
    }
    latest = frame;
    latestKey = `${deviceWidth},${deviceHeight},${offsetTop},${pageScaleFactor},${scrollOffsetX},${scrollOffsetY}:${frame.data}`;
    if (latestKey !== capturedKey) wake?.();
  };
  const onFrameNavigated = (frame: Frame) => {
    if (frame !== mainFrame) return;
    if (_origin(frame.url()) !== initialOrigin) crossOriginNavigation = true;
    navigationGeneration++;
    navigationTime = Date.now() / 1_000;
    latest = undefined;
    latestKey = undefined;
    _notify();
  };
  const onClose = () => { void _cleanup(); };
  const _cleanup = (): Promise<void> => {
    if (stopping) return stopping;
    active = false;
    previous = undefined;
    latest = undefined;
    latestKey = undefined;
    capturedKey = undefined;
    page.off('framenavigated', onFrameNavigated);
    page.off('close', onClose);
    captureSignal?.removeEventListener('abort', onClose);
    lifecycle.abort();
    wake?.();
    stopping = Promise.all([
      stream?.then(subscription => subscription.stop(), () => undefined),
      observer?.then(dispose => dispose(), () => undefined),
    ]).then(() => undefined).finally(() => { registration.watchers.delete(_cleanup); });
    // 감시 중지는 동기적으로 통지되므로 비동기 CDP 정리 실패는 로컬에 기록.
    void stopping.catch(console.error);
    return stopping;
  };
  const _waitForUpdate = (timeoutMs?: number) => new Promise<void>(resolve => {
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => wake?.(), timeoutMs);
    wake = () => {
      clearTimeout(timer);
      wake = undefined;
      resolve();
    };
  });
  const _captureFrame = async (signal: AbortSignal, preferRaster = true): Promise<string> => {
    _assertCurrent(signal);
    // 캡처 시작 뒤 발생한 변경은 다음 요청으로 보존.
    dirty = false;
    capturedKey = latestKey;
    let bytes = latest && !borrowedStream && preferRaster ? await registration.renderRaster(latest, rect) : undefined;
    if (!bytes) {
      const normalize = !borrowedStream;
      _assertCurrent(signal);
      bytes = await page.screenshot({ type: normalize ? 'png' : 'jpeg', ...(rect ? { clip: rect } : {}) });
      if (normalize) bytes = await encodeWatchJpeg(bytes);
      lastPreciseAt = performance.now();
    }
    _assertCurrent(signal);
    return `data:image/jpeg;base64,${bytes.toString('base64')}`;
  };

  const label = `Chrome IO profile ${registration.profileId}, tab ${registration.tabId}` +
    (rect ? `, clip x=${rect.x} y=${rect.y} ${rect.width}x${rect.height}` : '');

  return {
    label,
    async capture(signal: AbortSignal): Promise<string> {
      _assertCurrent(signal);
      if (!captureSignal) {
        captureSignal = signal;
        registration.watchers.add(_cleanup);
        page.on('framenavigated', onFrameNavigated);
        page.on('close', onClose);
        signal.addEventListener('abort', onClose, { once: true });
        stream = registration.watchFrames(_compositorFrame);
        observer = observeTabChanges(page, lifecycle.signal, _notify);
        void observer.catch(console.error);
        const subscription = await stream;
        borrowedStream = !subscription.owned;
        if (!borrowedStream && !latest) await _waitForUpdate(rasterWaitMs);
      }
      previous = await _captureFrame(signal);
      return previous;
    },
    async waitForChange(signal: AbortSignal): Promise<string> {
      for (;;) {
        _assertCurrent(signal);
        let preferRaster = true;
        if (borrowedStream && !dirty && latestKey === capturedKey) {
          // 외부 스크린캐스트는 프레임 주기를 정할 수 없어 기존 샘플링 간격 유지.
          await _waitForUpdate(intervalMs);
        } else if (!borrowedStream && latestKey === capturedKey) {
          if (!dirty) {
            await _waitForUpdate();
            continue;
          }
          // DOM 통지 뒤 합성 프레임을 기다리고, 프레임이 오지 않은 경우만 정밀 캡처.
          const remaining = Math.max(domCaptureAt, lastPreciseAt + 250) - performance.now();
          if (remaining > 0) {
            await _waitForUpdate(remaining);
            continue;
          }
          preferRaster = false;
        }
        const generation = navigationGeneration;
        const next = await _captureFrame(signal, preferRaster);
        if (generation !== navigationGeneration) continue;
        if (next === previous) {
          // 클립 바깥의 애니메이션으로 들어온 프레임은 다음 최신 프레임과 합침.
          if (!borrowedStream) await delay(Math.min(intervalMs, 33), undefined, { signal: lifecycle.signal });
          continue;
        }
        previous = next;
        return next;
      }
    },
  };
}
