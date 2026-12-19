/** @description 브라우저 세션과 별도로 초기화할 수 있는 영구 JavaScript 실행 환경 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import { Session, type Runtime as Inspector } from 'node:inspector/promises';
import { types } from 'node:util';
import { createContext, runInContext, type Context } from 'node:vm';
import type { CallToolResult, RequestMeta } from '@modelcontextprotocol/sdk/types.js';
import type { Output } from './contracts.js';
import { createTabCapture } from './watch-capture.js';
import type { WatchHandle, WatchOptions, WatchStatus } from '../../io-live/watch.mjs';

type Invocation = { result?: CallToolResult; meta?: RequestMeta; identity?: { threadId: string; turnId: string }; active: boolean };
type WatchRequest = WatchOptions & { tab: unknown; clip?: unknown };
type ActiveWatch = { controller: AbortController; call: Invocation; handle?: WatchHandle };

/** @description 파일 확장자가 없는 이미지도 바이트 시그니처로 판별 */
function _imageType(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  throw new TypeError('PNG, JPEG, or WebP image bytes are required.');
}
/** @description 인라인 이미지와 오디오의 MIME 유형 및 바이너리 복원 */
async function _dataUrl(url: string, kind: 'image' | 'audio') {
  if (!url.toLowerCase().startsWith(`data:${kind}/`)) throw new TypeError(`${kind} data URL is required.`);
  const response = await fetch(url);
  const mimeType = response.headers.get('content-type')!.split(';')[0];
  return { mimeType, data: Buffer.from(await response.arrayBuffer()).toString('base64') };
}


export class Runtime {
  private readonly _inspector = new Session();
  private readonly _calls = new AsyncLocalStorage<Invocation>();
  private readonly _timers = new Set<NodeJS.Timeout>();
  private _context!: Context;
  private _contextId!: number;
  private _watch?: ActiveWatch;
  private readonly _watchInbox: CallToolResult['content'] = [];

  constructor() {
    this._inspector.connect();
    this._inspector.on('Runtime.executionContextCreated', ({ params: { context } }) => {
      if (context.name === 'chrome-io') this._contextId = context.id;
    });
  }

  /** @description 호출별 출력 수집. 이전 호출의 지연 콜백은 원래 호출에만 연결 */
  readonly output: Output = {
    write: value => {
      const text = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
      this._calls.getStore()?.result?.content.push({ type: 'text', text });
    },
    emitImage: async image => {
      const call = this._calls.getStore();
      if (typeof image === 'string' && !image.startsWith('file:')) {
        const payload = await _dataUrl(image, 'image');
        call?.result?.content.push({ type: 'image', ...payload });
        return;
      }
      const source = typeof image === 'string' ? await readFile(new URL(image)) : image;
      const raw = types.isUint8Array(source);
      const bytes = Buffer.from(raw ? source : source.bytes);
      const mimeType = raw ? _imageType(bytes) : source.mimeType;
      call?.result?.content.push({ type: 'image', data: bytes.toString('base64'), mimeType });
    },
    emitAudio: async url => {
      const payload = await _dataUrl(url, 'audio');
      this._calls.getStore()?.result?.content.push({ type: 'audio', ...payload });
    },
  };

  /** @description 기존 브라우저 핸들은 유지하고 전역 변수와 예약된 콜백만 초기화 */
  async reset(cua: object): Promise<void> {
    this.clearTimers();
    await this._inspector.post('Runtime.enable');
    const calls = this._calls;
    const timers = this._timers;
    const clear = (timer: NodeJS.Timeout) => {
      timers.delete(timer);
      clearTimeout(timer);
    };
    this._context = createContext({
      cua, console, Buffer, URL, URLSearchParams, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer,
      fetch, atob, btoa, structuredClone, AbortController, AbortSignal, queueMicrotask,
      nodeRepl: {
        ...this.output,
        get requestMeta() { return calls.getStore()?.meta; },
        watch: (options: WatchRequest) => {
          const request = this._startWatch(options);
          // 호출자가 기다리지 않은 요청도 턴 종료 시 안전하게 취소
          void request.catch(() => {});
          return request;
        },
        watchStatus: async () => this._watchStatus(),
        waitForWatch: async () => this._watch?.handle?.wait() ?? this._watchStatus(),
        stopWatch: async () => this._stopWatch(),
      },
      setTimeout(callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) {
        const timer = setTimeout(() => {
          timers.delete(timer);
          callback(...args);
        }, ms);
        timers.add(timer);
        return timer;
      },
      setInterval(callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) {
        const timer = setInterval(callback, ms, ...args);
        timers.add(timer);
        return timer;
      },
      clearTimeout: clear,
      clearInterval: clear,
    }, { name: 'chrome-io' });
    // Playwright가 선택자의 정규식 리터럴을 호스트의 instanceof RegExp로 판정
    Object.setPrototypeOf(runInContext('RegExp.prototype', this._context), RegExp.prototype);
  }
  clearTimers(): void {
    this._stopWatch();
    this._watch = undefined;
    this._watchInbox.length = 0;
    for (const timer of this._timers) clearTimeout(timer);
    this._timers.clear();
  }
  /** @description 현재 턴에 명시적으로 요청한 탭 감시 시작 */
  private async _startWatch({ tab, clip, ...options }: WatchRequest): Promise<WatchStatus> {
    const call = this._calls.getStore();
    if (!call?.active) throw new Error('A watch can only be started during an active JavaScript call.');
    this._stopWatch();
    const target = createTabCapture(tab, clip, options.interval_ms);
    const watch: ActiveWatch = { controller: new AbortController(), call };
    this._watch = watch;
    const { startWatch } = await import('../../io-live/watch.mjs');
    if (!call.active || watch.controller.signal.aborted) throw new Error('The watch start request has ended.');
    const handle = await startWatch({
      ...call.identity, namespace: 'chrome_io', ...target, signal: watch.controller.signal, options,
      onFrame: (label, dataUrl) => {
        this._watchInbox.push({ type: 'text', text: label }, {
          type: 'image', mimeType: 'image/jpeg', data: dataUrl.slice(dataUrl.indexOf(',') + 1),
        });
      },
    });
    watch.handle = handle;
    return handle.status();
  }
  private _watchStatus(): WatchStatus {
    return this._watch?.handle?.status() ?? { running: false, sent: 0 };
  }
  private _stopWatch(): WatchStatus {
    const watch = this._watch;
    watch?.handle?.stop();
    watch?.controller.abort();
    return this._watchStatus();
  }
  /** @description 최상위 await와 변수 재선언을 지원하는 V8 REPL에서 한 요청 실행 */
  async evaluate(code: string, meta?: RequestMeta, identity?: { threadId: string; turnId: string }): Promise<CallToolResult> {
    const result: CallToolResult = { content: [] };
    const params: Inspector.EvaluateParameterType & { replMode: boolean } = {
      contextId: this._contextId, expression: code, objectGroup: 'call',
      awaitPromise: true, replMode: true, silent: true,
    };
    const call: Invocation = { result, meta, identity, active: true };
    let response: Inspector.EvaluateReturnType;
    try {
      response = await this._calls.run(call, () => this._inspector.post('Runtime.evaluate', params));
    } catch (error) {
      this._stopWatch();
      this._watchInbox.length = 0;
      throw error;
    } finally {
      call.active = false;
      if (this._watch?.call === call && !this._watch.handle) this._stopWatch();
      // 장시간 유지되는 탭 연결이 이전 출력과 요청 정보를 계속 참조하지 않도록 해제
      call.result = undefined;
      call.meta = undefined;
      call.identity = undefined;
    }
    if (response.exceptionDetails) {
      this._stopWatch();
      this._watchInbox.length = 0;
      const error = response.result;
      result.content.push({ type: 'text', text: error.description ?? String(error.value) });
      result.isError = true;
    }
    await this._inspector.post('Runtime.releaseObjectGroup', { objectGroup: 'call' });
    if (!result.isError) result.content.push(...this._watchInbox.splice(0));
    return result;
  }
  close(): void {
    this.clearTimers();
    this._inspector.disconnect();
  }
}
