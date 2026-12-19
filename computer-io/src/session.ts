/** @description 한 대화의 JS 호출 순서와 Windows 실행기 수명 관리 */
import childProcess, { type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { WatchHandle } from '../../io-live/watch.mjs';
import type { Block, ErrorCode, Failure, JsInput, ToolResult, WatchInput } from './computer-api.js';
import { isInput, type FromWorker, type NativeReply, type ToWorker, type WatchReply, type WatchRequest } from './protocol.js';
import { createWindowCapture } from './watch-capture.js';

type Job = { input: JsInput; turnId?: string; usedWindows: boolean; finish: (result: ToolResult) => void };
type Executor = ChildProcessByStdio<Writable, Readable, null>;
type Pending = Pick<Failure, 'operation' | 'outcome'> & { generation: number; id: number };
type Observation = { turnId?: string; controller: AbortController; ready: Promise<WatchHandle>; handle?: WatchHandle };
const executable = fileURLToPath(new URL('./computer-io.exe', import.meta.url));

/** @description 강제 중단 시 진행 중이던 작업을 실패 블록으로 반환 */
function _error(code: ErrorCode, message: string, pending?: Pending): ToolResult {
  const failure: Failure = { code, message, operation: pending?.operation ?? 'js', outcome: pending?.outcome ?? 'none' };
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(failure) }] };
}


export class Session {
  constructor(private readonly _threadId?: string) {}

  private readonly _queue = new Set<Job>();
  private readonly _interruptedTurns = new Set<string>();
  private readonly _watchContent: Block[] = [];
  private _turnId?: string;
  private _watch?: Observation;
  private _active?: Job;
  private _generation = 0;
  private _timer?: NodeJS.Timeout;
  private _worker?: Worker;
  private _executor?: Executor;
  private _pending?: Pending;
  private _stopping?: Promise<void>;
  private _closed = false;

  /** @description 대기 중인 호출의 개별 취소와 실행 중인 호출의 전체 중단 구분 */
  run(input: JsInput, signal: AbortSignal, turnId?: string): Promise<ToolResult> {
    if (this._closed || signal.aborted) return Promise.resolve(_error('INTERRUPTED', 'The call was canceled.'));
    if (turnId && this._interruptedTurns.has(turnId)) return Promise.resolve(_error('INTERRUPTED', 'This turn was interrupted by Escape.'));
    if (this._turnId !== turnId) {
      this._turnId = turnId;
      this._watchContent.length = 0;
      if (this._watch?.turnId && turnId && this._threadId) {
        if (this._watch.turnId !== turnId) void this._checkTransition(this._watch, this._threadId, turnId);
      } else this._discardWatch();
    }
    return new Promise(resolve => {
      const job: Job = {
        input,
        turnId,
        usedWindows: false,
        finish: result => {
          signal.removeEventListener('abort', abort);
          resolve(result);
        },
      };
      const abort = () => {
        if (this._queue.delete(job)) job.finish(_error('INTERRUPTED', 'The queued call was canceled.'));
        else if (this._active === job) void this._interrupt('INTERRUPTED', 'The running call was canceled.');
      };
      signal.addEventListener('abort', abort, { once: true });
      this._queue.add(job);
      this._startNext();
    });
  }
  /** @description 실행 순서를 기다리지 않고 대화 상태 초기화 */
  async reset(): Promise<ToolResult> {
    await this._interrupt('INTERRUPTED', 'The conversation was reset.');
    return { content: [] };
  }
  /** @description 이후 호출을 받지 않고 실행 환경 종료 */
  close(): Promise<void> {
    this._closed = true;
    return this._interrupt('INTERRUPTED', 'The server shut down.');
  }


  /** @description 앞선 실행 환경 종료 후 다음 호출에 새 번호와 제한 시간 부여 */
  private _startNext(): void {
    if (this._active || this._stopping) return;
    if (this._watch && this._watch.turnId !== this._turnId) return;
    const job = this._queue.values().next().value;
    if (!job) return;
    this._queue.delete(job);
    this._active = job;
    const timeout = job.input.timeout_ms ?? 30_000;
    this._timer = setTimeout(() => {
      void this._interrupt('TIMEOUT', `Execution timed out after ${timeout} ms.`);
    }, timeout);
    this._worker ??= this._createWorker();
    this._worker.postMessage({ kind: 'run', generation: ++this._generation, code: job.input.code } satisfies ToWorker);
  }
  /** @description 표준 출력과 이전 호출의 메시지를 격리하는 JS 워커 */
  private _createWorker(): Worker {
    const worker = new Worker(new URL('./worker.js', import.meta.url), { stdout: true });
    worker.stdout.resume();
    worker.on('error', error => {
      if (this._worker === worker) void this._interrupt('JS_ERROR', error.message);
    });
    worker.on('exit', code => {
      if (this._worker === worker) void this._interrupt('JS_ERROR', `The JavaScript worker exited with code: ${code}.`);
    });
    worker.on('message', (message: FromWorker) => {
      if (this._worker !== worker || !this._active || message.generation !== this._generation) return;
      if (message.kind === 'watch') {
        const { generation, id, request } = message;
        void this._watchRequest(request, this._active.turnId).then(reply => {
          if (this._worker === worker && this._active && generation === this._generation) {
            worker.postMessage({ kind: 'watchReply', generation, id, reply } satisfies ToWorker);
          }
        });
      } else if (message.kind === 'request') {
        if (this._pending) {
          void this._interrupt('INVALID_ARGUMENT', 'Wait for the previous Windows request to finish before starting another.');
          return;
        }
        this._executor ??= this._createExecutor(worker);
        const { generation, id, request } = message;
        const started = this._executor.pid !== undefined;
        this._pending = { generation, id, operation: request.op, outcome: started && isInput(request.op) ? 'unknown' : 'none' };
        if (!started) return; // 기동 실패는 자식 프로세스의 error 이벤트에서 처리
        if (!this._active.usedWindows) {
          this._active.usedWindows = true;
          this._executor.stdin.write(JSON.stringify({ activity: true }) + '\n', 'utf8');
        }
        this._executor.stdin.write(JSON.stringify(request) + '\n', 'utf8');
      } else if (message.unfinished || this._pending) {
        // 워커의 미완료 보고와 Windows 응답이 서로 엇갈릴 수 있다.
        void this._stop(message.result);
      } else {
        if (message.result.isError) {
          this._discardWatch();
          this._watchContent.length = 0;
        } else if (this._active.turnId === this._turnId) {
          message.result.content.push(...this._watchContent.splice(0));
        }
        if (this._active.usedWindows) this._executor!.stdin.write(JSON.stringify({ activity: false }) + '\n', 'utf8');
        clearTimeout(this._timer);
        this._active.finish(message.result);
        this._active = undefined;
        this._startNext();
      }
    });
    return worker;
  }

  /** @description 전환 알림보다 호출이 먼저 도착하면 관찰 소유 턴의 후속 ID 조회 */
  private async _checkTransition(watch: Observation, threadId: string, turnId: string): Promise<void> {
    const source = watch.turnId;
    if (!source) return;
    const { lookupTransition } = await import('../../io-live/bridge.mjs');
    const transition = await lookupTransition(threadId, source);
    const successor = await transition?.successor;
    if (this._watch !== watch || watch.turnId !== source || this._turnId !== turnId) return;
    this._resolveTransition(watch, successor);
  }
  /** @description 호출 턴과 확인된 후속 턴이 일치할 때만 관찰을 인계하고 대기열 재개 */
  private _resolveTransition(watch: Observation, successor: string | null | undefined): void {
    if (successor && successor === this._turnId) watch.turnId = successor;
    else this._discardWatch();
    this._startNext();
  }
  /** @description 현재 턴의 관찰 요청 처리 */
  private async _watchRequest(request: WatchRequest, turnId?: string): Promise<WatchReply> {
    const { op } = request;
    const unavailable = (message: string): WatchReply => ({
      ok: false, error: { code: 'NOT_READY', message, operation: op, outcome: 'none' },
    });
    if (turnId !== this._turnId) return unavailable('This observation request belongs to a previous turn.');
    if (request.op === 'watch') {
      this._discardWatch();
      const controller = new AbortController();
      this._watch = { turnId, controller, ready: this._startWatch(request.args, this._threadId, turnId, controller.signal) };
    }
    if (op === 'stopWatch' && !this._watch?.handle) this._discardWatch();
    const watch = this._watch;
    if (!watch) return { ok: true, value: { running: false, sent: 0 } };
    try {
      watch.handle = await watch.ready;
    } catch (error) {
      if (watch === this._watch) this._discardWatch();
      return unavailable((error as Error).message);
    }
    if (op === 'stopWatch') watch.handle.stop();
    return { ok: true, value: op === 'waitForWatch' ? await watch.handle.wait() : watch.handle.status() };
  }
  /** @description 연결과 턴 확인을 마친 뒤 첫 캡처부터 전용 실행기 사용 */
  private async _startWatch(input: WatchInput, threadId: string | undefined, turnId: string | undefined, signal: AbortSignal): Promise<WatchHandle> {
    const { startWatch } = await import('../../io-live/watch.mjs');
    signal.throwIfAborted();
    const { window, region, ...options } = input;
    for (const key of Object.keys(options) as (keyof typeof options)[]) {
      if (options[key] === undefined) delete options[key];
    }
    let label = `Windows HWND=${window.id} PID=${window.pid}`;
    if (region) label += ` x=${region.x} y=${region.y} width=${region.width} height=${region.height}`;
    let source: ReturnType<typeof createWindowCapture> | undefined;
    let notifiedTurnId = turnId;
    const capture = (captureSignal: AbortSignal) => {
      captureSignal.throwIfAborted();
      if (!source) {
        source = createWindowCapture(window, region, () => {
          if (this._watch?.controller.signal !== signal) return;
          if (this._watch.turnId) this._interruptedTurns.add(this._watch.turnId);
          void this._interrupt('INTERRUPTED', 'Execution was interrupted by Escape.');
        });
        captureSignal.addEventListener('abort', source.close, { once: true });
      }
      return source.capture(captureSignal);
    };
    return startWatch({
      threadId: threadId && turnId ? threadId : undefined,
      turnId: threadId && turnId ? turnId : undefined,
      namespace: 'computer_io', label, signal, options, capture, waitForChange: capture,
      onFrame: (frameLabel, dataUrl) => {
        if (signal.aborted || this._watch?.controller.signal !== signal || this._watch.turnId !== this._turnId) return;
        this._watchContent.push(
          { type: 'text', text: frameLabel },
          { type: 'image', mimeType: 'image/png', data: dataUrl.slice(dataUrl.indexOf(',') + 1) },
        );
      },
      onTurn: nextTurnId => {
        const watch = this._watch;
        const source = notifiedTurnId;
        notifiedTurnId = nextTurnId;
        if (signal.aborted || watch?.controller.signal !== signal || watch.turnId !== source) return;
        if (this._turnId === source) this._turnId = nextTurnId;
        this._resolveTransition(watch, nextTurnId);
      },
    });
  }
  /** @description 연결이나 첫 캡처를 기다리는 관찰도 함께 취소 */
  private _discardWatch(): void {
    this._watch?.controller.abort();
    this._watch = undefined;
  }

  /** @description 한 번에 요청 한 건만 전달하고 해당 호출 번호로 응답 연결 */
  private _createExecutor(worker: Worker): Executor {
    const child = childProcess.spawn(executable, [], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { ...process.env, COMPUTER_IO_PARENT_PID: String(process.pid) },
    });
    const failed = (error: Error) => {
      if (this._executor === child) void this._interrupt('NATIVE_ERROR', error.message);
    };
    child.on('error', failed);
    child.stdin.on('error', failed);
    child.on('close', code => {
      if (this._executor !== child) return;
      this._executor = undefined;
      if (code === 27) {
        if (this._active?.turnId) this._interruptedTurns.add(this._active.turnId);
        void this._interrupt('INTERRUPTED', 'Execution was interrupted by Escape.');
        return;
      }
      void this._interrupt('NATIVE_ERROR', `The Windows process exited with code: ${code}.`);
    });
    let chunks: Buffer[] = [];
    let length = 0;
    child.stdout.on('error', failed);
    child.stdout.on('data', (chunk: Buffer) => {
      if (this._executor !== child) return;
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(0x0a, start);
        const end = newline === -1 ? chunk.length : newline;
        const part = chunk.subarray(start, end);
        if (part.length) {
          chunks.push(part);
          length += part.length;
        }
        if (newline === -1) return;

        const line = (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, length)).toString('utf8');
        chunks = [];
        length = 0;
        const pending = this._pending;
        if (pending) {
          let reply: NativeReply;
          try {
            reply = JSON.parse(line);
          } catch {
            void this._interrupt('NATIVE_ERROR', 'The Windows process returned invalid JSON.');
            return;
          }
          this._pending = undefined;
          worker.postMessage({ kind: 'reply', generation: pending.generation, id: pending.id, reply } satisfies ToWorker);
        }
        start = newline + 1;
      }
    });
    return child;
  }


  /** @description 중단 시점의 작업을 기준으로 실패 결과 생성 */
  private _interrupt(code: ErrorCode, message: string): Promise<void> {
    return this._stop(_error(code, message, this._pending));
  }
  /** @description 기존 호출을 즉시 무효화하고 두 실행 환경이 종료될 때까지 새 호출 보류 */
  private _stop(result: ToolResult): Promise<void> {
    this._discardWatch();
    this._watchContent.length = 0;
    for (const job of this._queue) job.finish(_error('INTERRUPTED', 'The queued call was interrupted.'));
    this._queue.clear();
    if (this._stopping) return this._stopping;

    const active = this._active;
    const worker = this._worker;
    const child = this._executor;
    clearTimeout(this._timer);
    this._active = undefined;
    this._pending = undefined;
    this._worker = undefined;
    this._executor = undefined;
    const closed = child && new Promise<void>(resolve => child.once('close', () => resolve()));
    child?.kill();
    this._stopping = Promise.all([closed, worker?.terminate()]).then(() => {
      active?.finish(result);
      this._stopping = undefined;
      this._startNext();
    });
    return this._stopping;
  }
}
