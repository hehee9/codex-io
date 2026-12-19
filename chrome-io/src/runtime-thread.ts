/** @description 스레드별 요청 순서와 실행 기한 관리 */

import { Worker } from 'node:worker_threads';
import type { CallToolResult, RequestMeta } from '@modelcontextprotocol/sdk/types.js';
import { lookupTransition } from '../../io-live/bridge.mjs';

export type Command =
  | { type: 'js'; code: string; timeout_ms?: number; meta?: RequestMeta; identity?: { threadId: string; turnId: string } }
  | { type: 'js_reset' | 'turn_ended' | 'close' };
type Reply = { result: CallToolResult } | { error: Error };

/** @description 배포 파일은 Node로 직접 실행하고 소스 테스트에서는 tsx로 로드 */
function _workerUrl(): URL {
  if (import.meta.url.endsWith('.js')) return new URL('./runtime-worker.js', import.meta.url);
  const api = JSON.stringify(import.meta.resolve('tsx/esm/api'));
  const worker = JSON.stringify(new URL('./runtime-worker.ts', import.meta.url).href);
  const startup = `import { register } from ${api}; register(); await import(${worker});`;
  return new URL('data:text/javascript,' + encodeURIComponent(startup));
}


export class RuntimeThread {
  private _worker?: Worker;
  private _reply?: (reply: Reply) => void;
  private _turnId?: string;
  private _tail = Promise.resolve();
  private _running?: AbortController;
  private _closing = false;

  constructor(readonly parentThreadId?: string, private readonly _threadId?: string) {}

  /** @description 한 스레드의 도구 호출, 턴 정리, 종료 순서 보장 */
  private _enqueue<T>(action: () => Promise<T>): Promise<T> {
    const request = this._tail.then(action);
    this._tail = request.then(() => {}, () => {});
    return request;
  }
  /** @description 동기 무한 루프도 외부에서 중단할 수 있도록 별도 워커에서 실행 */
  private async _send(command: Command, signal?: AbortSignal): Promise<CallToolResult> {
    signal?.throwIfAborted();
    if (!this._worker) {
      if (command.type !== 'js') return { content: [] };
      const worker = new Worker(_workerUrl(), { stdout: true });
      worker.stdout.resume();
      worker.on('message', (reply: Reply) => {
        if (this._worker === worker) this._reply?.(reply);
      });
      worker.on('error', error => {
        if (this._worker === worker) {
          this._worker = undefined;
          this._reply?.({ error });
        }
      });
      worker.on('exit', code => {
        if (this._worker !== worker) return;
        this._worker = undefined;
        this._reply?.({ error: new Error(`JavaScript worker exited with code ${code}.`) });
      });
      this._worker = worker;
    }
    const worker = this._worker;
    const timeout = command.type === 'js' ? command.timeout_ms ?? 30_000 : 30_000;
    const control = new AbortController();
    this._running = control;
    const cancel = signal ? AbortSignal.any([signal, control.signal]) : control.signal;
    const timer = setTimeout(() => control.abort(new Error(`The JavaScript runtime exceeded its ${timeout} ms execution timeout.`)), timeout);
    const abort = () => {
      this._worker = undefined;
      void worker.terminate();
      this._reply?.({ error: cancel.reason });
    };
    try {
      return await new Promise<CallToolResult>((resolve, reject) => {
        this._reply = reply => {
          if ('error' in reply) reject(reply.error);
          else resolve(reply.result);
        };
        cancel.addEventListener('abort', abort, { once: true });
        worker.postMessage(command);
      });
    } finally {
      clearTimeout(timer);
      cancel.removeEventListener('abort', abort);
      this._reply = undefined;
      this._running = undefined;
    }
  }
  run(command: Command, turnId: string | undefined, signal: AbortSignal): Promise<CallToolResult> {
    return this._enqueue(async () => {
      if (this._closing) throw new Error('The session is shutting down.');
      signal.throwIfAborted();
      if (this._turnId !== turnId) {
        // 이전 턴의 Interrupt 훅보다 후속 턴의 도구 호출이 먼저 도착한 경우
        const transfer = this._threadId && this._turnId && turnId && await lookupTransition(this._threadId, this._turnId);
        if (!transfer || await transfer.successor !== turnId) await this._send({ type: 'turn_ended' });
      }
      this._turnId = turnId;
      if (command.type === 'js') {
        const identity = this._threadId && turnId ? { threadId: this._threadId, turnId } : undefined;
        return this._send({ ...command, identity }, signal);
      }
      return this._send(command, signal);
    });
  }
  /** @description 수동 중단은 즉시 취소하고 자동 재시작은 확인된 후속 턴에 세션 인계 */
  endTurn(turnId: string, interrupt: boolean): Promise<void> {
    const active = interrupt && this._turnId === turnId && this._running;
    if (active) active.abort(new Error('The turn was interrupted.'));
    return new Promise<void>((resolve, reject) => {
      this._enqueue(async () => {
        if (this._turnId !== turnId) return;
        if (interrupt && !active && this._threadId) {
          const transfer = await lookupTransition(this._threadId, turnId);
          if (transfer) {
            // 호스트가 훅 완료 후 다음 턴을 시작하므로 대기열만 인계 확정까지 보류
            resolve();
            const successor = await transfer.successor;
            if (successor) {
              this._turnId = successor;
              return;
            }
          }
        }
        await this._send({ type: 'turn_ended' });
        this._turnId = undefined;
      }).then(resolve, reject);
    });
  }
  close(): Promise<void> {
    this._closing = true;
    this._running?.abort(new Error('The server has shut down.'));
    return this._enqueue(async () => {
      try {
        await this._send({ type: 'close' });
      } finally {
        await this._worker?.terminate();
      }
    });
  }
}
