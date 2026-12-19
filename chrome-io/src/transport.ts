/** @description 선택한 Chrome 탭과 하위 디버거 세션을 Playwright에 연결 */

import { chromium, type Browser, type ConnectOverCDPTransport, type Page } from 'playwright-core';
import type { CdpEvent, Params, Wire, WireEvent } from './contracts.js';

type Command = { id: number; method: string; params?: Params; sessionId?: string };
type TargetInfo = { targetId: string; browserContextId?: string };
type FrameEvent = { method: string; params: Params; sessionId: string };
type FrameTree = { frame: { id: string; loaderId: string }; childFrames?: FrameTree[] };
type FrameQueue = { events: FrameEvent[]; restoreId?: string };
export type WatchRaster = {
  data: string;
  metadata: {
    deviceWidth: number; deviceHeight: number; offsetTop: number; pageScaleFactor: number;
    scrollOffsetX: number; scrollOffsetY: number; timestamp?: number;
  };
};
type FrameListener = (frame: WatchRaster | Error) => void;
const watchFrameAckMs = 50;

/** @description Chrome의 JSON 형식 CDP 오류와 일반 연결 오류 구분 */
function _protocolError(error: Error): { code?: number; message: string } {
  const { message } = error;
  if (!message.startsWith('{')) return { message };
  try {
    return JSON.parse(message);
  } catch {
    return { message };
  }
}


export class TabTransport {
  private readonly _rootSession: string;
  private readonly _children = new Map<string, string>();
  private readonly _frameEvents = new Map<string, FrameQueue>();
  private readonly _earlyContexts = new Map<string, Map<number, FrameEvent>>();
  private readonly _frameListeners = new Set<FrameListener>();
  private readonly _frameAckTimers = new Set<NodeJS.Timeout>();
  private readonly _transport: ConnectOverCDPTransport = {
    send: message => this._send(message as Command),
    close: () => this._disconnect(),
  };
  private _unsubscribe?: () => void;
  private _target?: TargetInfo;
  private _opening?: Promise<Page>;
  private _browser?: Browser;
  private _frameUpdateUsers = 0;
  private _frameUpdates?: Promise<void>;
  private _frameUpdatesWatch = false;
  private _frameUpdatesStopping?: Promise<void>;
  private _watchSnapshot?: Promise<unknown>;
  private _watchSnapshotPaused = false;
  private _resumingWatch?: { latest?: WatchRaster };
  private _ownsFrameUpdates = false;
  private _closed = false;

  constructor(private readonly wire: Wire, private readonly tabId: number) {
    this._rootSession = `chrome-io-tab-${tabId}`;
  }

  get connected(): boolean {
    return !this._closed && this.wire.connected && !!this._browser?.isConnected();
  }
  get ownsWatchFrames(): boolean {
    return this._ownsFrameUpdates && this._frameUpdatesWatch && !this._watchSnapshotPaused;
  }

  /** @description 탭 하나에 Playwright 연결 하나만 생성 */
  async open(): Promise<Page> {
    if (this._closed) throw new Error(`Connection to tab ${this.tabId} has been closed.`);
    return this._opening ??= this._connect();
  }
  private async _connect(): Promise<Page> {
    this._unsubscribe = this.wire.subscribe(event => this._onEvent(event));
    let ready = false;
    try {
      this._browser = await chromium.connectOverCDP(this._transport, { noDefaults: true, isLocal: true });
      const page = this._browser.contexts()[0]?.pages()[0];
      if (!page || !this.connected) throw new Error(`Could not connect to tab ${this.tabId}.`);
      ready = true;
      return page;
    } finally {
      if (!ready) this._disconnect();
    }
  }
  /** @description 탭과 공유 통신은 유지하고 Playwright만 연결 해제 */
  async close(): Promise<void> {
    if (this._browser?.isConnected()) await this._browser.close();
    else this._disconnect();
  }
  private _disconnect(): void {
    if (this._closed) return;
    this._closed = true;
    this._unsubscribe?.();
    this._children.clear();
    this._frameEvents.clear();
    this._earlyContexts.clear();
    for (const timer of this._frameAckTimers) clearTimeout(timer);
    this._frameAckTimers.clear();
    this._transport.onclose?.();
    for (const listener of this._frameListeners) listener(new Error(`Connection to tab ${this.tabId} has been closed.`));
    this._frameListeners.clear();
  }

  /**
   * @description 탭 루트에만 가상 세션 ID 부여
   * 하위 프레임과 워커의 이벤트는 Chrome이 보낸 부모 세션으로 전달
   */
  private _onEvent({ event, params }: WireEvent): void {
    if (event === 'disconnect' || ((event === 'detach' || event === 'removed') && params.tabId === this.tabId)) {
      this._disconnect();
      return;
    }
    if (event !== 'cdp' || !this._target) return;
    const { source, method, params: data } = params as CdpEvent;
    if (source.tabId !== this.tabId || (source.sessionId && !this._children.has(source.sessionId))) return;
    if (method === 'Page.screencastFrame' && !source.sessionId) {
      if (this._resumingWatch && data.data.startsWith('iVBORw0KGgo')) {
        this._resumingWatch.latest = data as WatchRaster;
      } else if (!this._watchSnapshotPaused) {
        for (const listener of this._frameListeners) listener(data as WatchRaster);
      }
      if (this._ownsFrameUpdates) {
        // 소유한 프레임만 여기서 ACK. Playwright에도 전달하면 같은 프레임을 중복 ACK.
        this._ackFrame(data.sessionId);
        return;
      }
    }
    let payload = data;
    if (method === 'Target.attachedToTarget') {
      this._children.set(data.sessionId, data.targetInfo.targetId);
    } else if (method === 'Target.detachedFromTarget') {
      // CDP의 선택 필드지만 Playwright가 프레임 제거에 사용
      payload = { ...data, targetId: data.targetId ?? this._children.get(data.sessionId) };
      this._children.delete(data.sessionId);
      this._frameEvents.delete(data.sessionId);
      this._earlyContexts.delete(data.sessionId);
    }
    const sessionId = source.sessionId ?? this._rootSession;
    this._routeFrameEvent({ method, params: payload, sessionId });
  }
  /** @description 원본 크기 감시 프레임의 전송 빈도 제한, 최신 프레임은 Chrome에 보존 */
  private _ackFrame(sessionId: number): void {
    const stream = this._frameUpdates;
    const _acknowledge = () => this.wire.call<void>('cdp.send', {
      tabId: this.tabId, method: 'Page.screencastFrameAck', params: { sessionId },
    }).catch((error: Error) => {
      if (this._closed || !this._ownsFrameUpdates || this._frameUpdates !== stream) return;
      for (const listener of this._frameListeners) listener(error);
    });
    if (!this.ownsWatchFrames) {
      void _acknowledge();
      return;
    }
    const timer = setTimeout(() => {
      this._frameAckTimers.delete(timer);
      if (!this._closed && this._ownsFrameUpdates && this._frameUpdates === stream) void _acknowledge();
    }, watchFrameAckMs);
    this._frameAckTimers.add(timer);
  }
  /** @description 캐시 복원 탐색보다 먼저 도착한 실행 컨텍스트를 세션별로 보존 */
  private _routeFrameEvent(message: FrameEvent): void {
    const { sessionId, method, params } = message;
    const pending = this._frameEvents.get(sessionId);
    if (pending) {
      pending.events.push(message);
      // 다음 문서로 넘어가면 이전 트리 조회를 기다리지 않고 대기열 해제
      if (pending.restoreId && (method === 'Runtime.executionContextsCleared' ||
          (method === 'Page.frameNavigated' && params.frame.id === pending.restoreId) ||
          (method === 'Page.frameDetached' && params.frameId === pending.restoreId))) {
        this._flushFrameEvents(sessionId);
      }
      return;
    }
    this._transport.onmessage?.(message);
    if (method === 'Runtime.executionContextsCleared') {
      this._earlyContexts.set(sessionId, new Map());
    } else if (method === 'Runtime.executionContextCreated') {
      this._earlyContexts.get(sessionId)?.set(params.context.id, message);
    } else if (method === 'Runtime.executionContextDestroyed') {
      this._earlyContexts.get(sessionId)?.delete(params.executionContextId);
    } else if (method === 'Page.frameNavigated') {
      const contexts = this._earlyContexts.get(sessionId);
      this._earlyContexts.delete(sessionId);
      if (params.type === 'BackForwardCacheRestore') {
        void this._restoreFrameTree(sessionId, params.frame, contexts);
      }
    }
  }
  /**
   * @description 캐시 복원 시 Chrome이 생략한 하위 프레임과 로드 이벤트를 Playwright에만 전달
   * @note 주 프레임 컨텍스트는 탐색 후에도 유지되므로 새로 연결한 하위 프레임만 재전송
   */
  private async _restoreFrameTree(
    sessionId: string, restored: FrameTree['frame'], contexts?: Map<number, FrameEvent>,
  ): Promise<void> {
    const pending: FrameQueue = { events: [], restoreId: restored.id };
    this._frameEvents.set(sessionId, pending);
    let frameTree: FrameTree;
    try {
      ({ frameTree } = await this.wire.call<{ frameTree: FrameTree }>('cdp.send', {
        tabId: this.tabId, method: 'Page.getFrameTree',
        sessionId: sessionId === this._rootSession ? undefined : sessionId,
      }));
    } catch (error) {
      if (this._frameEvents.get(sessionId) === pending) {
        console.error(error);
        this._flushFrameEvents(sessionId);
      }
      return;
    }
    if (this._frameEvents.get(sessionId) !== pending) return;
    if (frameTree.frame.id !== restored.id || frameTree.frame.loaderId !== restored.loaderId) {
      this._flushFrameEvents(sessionId);
      return;
    }

    // 트리 조회 중 생성되거나 다른 문서로 이동한 프레임에는 실제 탐색과 로드 이벤트 사용
    const attached = new Set<string>();
    const navigated = new Set<string>();
    for (const { method, params } of pending.events) {
      if (method === 'Page.frameAttached' || method === 'Page.frameDetached') attached.add(params.frameId);
      if (method === 'Page.frameNavigated') navigated.add(params.frame.id);
      if (method === 'Runtime.executionContextDestroyed') contexts?.delete(params.executionContextId);
    }
    const frames = [frameTree];
    const children = new Set<string>();
    for (const parent of frames) {
      for (const child of parent.childFrames ?? []) {
        const frameId = child.frame.id;
        if (attached.has(frameId)) continue;
        this._transport.onmessage?.({
          method: 'Page.frameAttached', sessionId, params: { frameId, parentFrameId: parent.frame.id },
        });
        if (navigated.has(frameId)) continue;
        this._transport.onmessage?.({ method: 'Page.frameNavigated', sessionId, params: { frame: child.frame } });
        children.add(frameId);
        frames.push(child);
      }
    }
    for (const event of contexts?.values() ?? []) {
      if (children.has(event.params.context.auxData?.frameId)) this._transport.onmessage?.(event);
    }
    this._flushFrameEvents(sessionId);
    for (const { frame } of frames.reverse()) {
      for (const name of ['DOMContentLoaded', 'load']) {
        this._transport.onmessage?.({
          method: 'Page.lifecycleEvent', sessionId, params: { frameId: frame.id, loaderId: frame.loaderId, name },
        });
      }
    }
  }
  /** @description 명령의 ID와 원래 세션으로 비동기 응답 반환 */
  private _send(command: Command): void {
    const { id, sessionId } = command;
    const frameSession = command.method === 'Page.getFrameTree' ? sessionId : undefined;
    if (frameSession) this._frameEvents.set(frameSession, { events: [] });
    void this._dispatch(command).then(
      result => {
        this._transport.onmessage?.({ id, sessionId, result: result ?? {} });
        // Playwright가 프레임 트리 응답을 처리하고 리스너를 등록한 뒤 같은 패킷의 이벤트 전달
        if (frameSession) setImmediate(() => this._flushFrameEvents(frameSession));
      },
      (error: Error) => {
        if (frameSession) this._frameEvents.delete(frameSession);
        this._transport.onmessage?.({ id, sessionId, error: _protocolError(error) });
      },
    );
  }
  /** @description 프레임 트리 조회 중 수신한 이벤트를 원래 순서대로 처리 */
  private _flushFrameEvents(sessionId: string): void {
    const pending = this._frameEvents.get(sessionId);
    if (!pending) return;
    this._frameEvents.delete(sessionId);
    for (const event of pending.events) this._routeFrameEvent(event);
  }
  /** @description 겹치는 작업은 프레임 갱신을 공유하고 마지막 작업만 소유한 스트림을 정리 */
  async withFrameUpdates<T>(action: () => Promise<T>): Promise<T> {
    await this._acquireFrameUpdates();
    let actionFailed = false;
    try {
      return await action();
    } catch (error) {
      actionFailed = true;
      throw error;
    } finally {
      try {
        await this._releaseFrameUpdates();
      } catch (error) {
        if (!actionFailed) throw error;
      }
    }
  }
  /** @description 감시 수명 동안 프레임을 받아 정확한 스크린샷을 찍을 시점 통지 */
  async watchFrames(listener: FrameListener): Promise<{ owned: boolean; stop(): Promise<void> }> {
    this._frameListeners.add(listener);
    try {
      if (this._watchSnapshot) await this._watchSnapshot.catch(() => undefined);
      await this._acquireFrameUpdates(true);
    } catch (error) {
      this._frameListeners.delete(listener);
      throw error;
    }
    return {
      owned: this._ownsFrameUpdates,
      stop: async () => {
        this._frameListeners.delete(listener);
        await this._releaseFrameUpdates();
      },
    };
  }
  private async _acquireFrameUpdates(watch = false): Promise<void> {
    if (this._frameUpdatesStopping) await this._frameUpdatesStopping;
    if (this._closed) throw new Error(`Connection to tab ${this.tabId} has been closed.`);
    this._frameUpdateUsers++;
    try {
      if (!this._frameUpdates) {
        this._frameUpdatesWatch = watch;
        this._frameUpdates = this._startFrameUpdates(watch);
      } else if (watch && !this._frameUpdatesWatch) {
        this._frameUpdatesWatch = true;
        this._frameUpdates = this._frameUpdates.then(async () => {
          if (!this._ownsFrameUpdates) return;
          await this._stopOwnedFrameUpdates();
          if (this._closed) throw new Error(`Connection to tab ${this.tabId} has been closed.`);
          await this._startFrameUpdates(true);
        });
      }
      await this._frameUpdates;
    } catch (error) {
      this._frameUpdateUsers--;
      if (this._frameUpdateUsers === 0) this._frameUpdates = undefined;
      throw error;
    }
  }
  private async _startFrameUpdates(watch: boolean, snapshot = false): Promise<void> {
    try {
      await this.wire.call('cdp.send', {
        tabId: this.tabId,
        method: 'Page.startScreencast',
        // 축소 영상은 작은 픽셀 변경을 놓칠 수 있어 감시에서는 원본 크기의 무손실 전송 사용.
        params: watch
          ? { format: 'png', everyNthFrame: 1, maxFramesInFlight: 1, sendLastFrame: true }
          : { maxWidth: 16, maxHeight: 16, everyNthFrame: 10_000, ...(snapshot ? { format: 'jpeg' } : {}) },
      });
      this._ownsFrameUpdates = true;
    } catch (error) {
      const { code, message } = _protocolError(error as Error);
      if (code === -32000 && message === 'Screencast is already active') return;
      throw error;
    }
  }
  private async _releaseFrameUpdates(): Promise<void> {
    this._frameUpdateUsers--;
    if (this._frameUpdateUsers > 0) return;
    this._frameUpdates = undefined;
    if (!this._ownsFrameUpdates) return;

    const stopping = this._stopOwnedFrameUpdates();
    this._frameUpdatesStopping = stopping;
    try {
      await stopping;
    } finally {
      if (this._frameUpdatesStopping === stopping) this._frameUpdatesStopping = undefined;
    }
  }
  private async _stopOwnedFrameUpdates(): Promise<void> {
    this._ownsFrameUpdates = false;
    for (const timer of this._frameAckTimers) clearTimeout(timer);
    this._frameAckTimers.clear();
    if (this.connected && this._target) {
      await this.wire.call('cdp.send', { tabId: this.tabId, method: 'Page.stopScreencast' });
    }
  }
  /**
   * @description 백그라운드 탭에서도 캡처가 끝날 때까지 화면 갱신 유지
   * @note 스크린캐스트는 갱신만 유도하고 실제 이미지는 Playwright의 원래 요청으로 캡처
   */
  private async _captureScreenshot(command: Params): Promise<unknown> {
    return this.withFrameUpdates(async () => {
      if (!this.ownsWatchFrames) return this._captureExact(command);
      const snapshot = this._captureDuringWatch(command);
      this._watchSnapshot = snapshot;
      try { return await snapshot; }
      finally { this._watchSnapshot = undefined; }
    });
  }
  /** @description 뷰포트를 일시적으로 바꾸는 정확한 스크린샷은 감시 동영상과 겹치지 않게 처리 */
  private async _captureDuringWatch(command: Params): Promise<unknown> {
    this._watchSnapshotPaused = true;
    try {
      await this._stopOwnedFrameUpdates();
      await this._startFrameUpdates(false, true);
      return await this._captureExact(command);
    } finally {
      try {
        if (this.connected && this._frameListeners.size) {
          if (this._ownsFrameUpdates) await this._stopOwnedFrameUpdates();
          this._resumingWatch = {};
          await this._startFrameUpdates(true);
          if (!this._ownsFrameUpdates) throw new Error('Another tool has started a screencast on this tab.');
          if (this._resumingWatch.latest) {
            for (const listener of this._frameListeners) listener(this._resumingWatch.latest);
          }
        } else {
          this._frameUpdatesWatch = false;
        }
      } catch (error) {
        for (const listener of this._frameListeners) listener(error as Error);
      } finally {
        this._resumingWatch = undefined;
        this._watchSnapshotPaused = false;
      }
    }
  }
  private async _captureExact(command: Params): Promise<unknown> {
    const tabId = this.tabId;
    const { exceptionDetails } = await this.wire.call<{ exceptionDetails?: { text: string } }>('cdp.send', {
      tabId,
      method: 'Runtime.evaluate',
      params: {
        expression: 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))',
        awaitPromise: true,
      },
    });
    if (exceptionDetails) throw new Error(exceptionDetails.text);
    return this.wire.call('cdp.send', command);
  }
  /**
   * @description 브라우저 연결 절차와 실제 탭 명령 분리
   * Playwright가 프레임과 워커마다 보내는 Target.setAutoAttach도 해당 세션에 전달
   */
  private async _dispatch({ method, params, sessionId }: Command): Promise<unknown> {
    if (this._closed) throw new Error(`Connection to tab ${this.tabId} has been closed.`);
    const tabId = this.tabId;
    if (sessionId) {
      if (sessionId === this._rootSession) {
        const command = { tabId, method, params };
        if (method === 'Page.captureScreenshot') return this._captureScreenshot(command);
        return this.wire.call('cdp.send', command);
      }
      if (!this._children.has(sessionId)) throw new Error(`Debugger session has ended: ${sessionId}`);
      return this.wire.call('cdp.send', { tabId, method, params, sessionId });
    }

    switch (method) {
      case 'Browser.getVersion':
        return { protocolVersion: '1.3', product: 'Chrome/Extension-Bridge', userAgent: 'Chrome-IO' };
      case 'Browser.setDownloadBehavior':
        return {};
      case 'Target.setAutoAttach': {
        const { targetInfo } = await this.wire.call<{ targetInfo: TargetInfo }>('tabs.attach', { tabId });
        if (this._closed) return;
        this._target = { ...targetInfo, browserContextId: targetInfo.browserContextId ?? this._rootSession };
        this._transport.onmessage?.({
          method: 'Target.attachedToTarget',
          params: {
            sessionId: this._rootSession,
            targetInfo: { ...this._target, attached: true, tabId },
            waitingForDebugger: false,
          },
        });
        return {};
      }
      case 'Target.getTargetInfo':
        return { targetInfo: this._target };
      case 'Target.closeTarget':
        if (!this._target || params?.targetId !== this._target.targetId) return { success: false };
        await this.wire.call('tabs.close', { tabId });
        return { success: true };
      default:
        throw new Error(`Unsupported browser command for tab connection: ${method}`);
    }
  }
}
