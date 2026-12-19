/** @description 관찰 전용 Windows 실행기와 화면 캡처 수명 관리 */
import childProcess from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { Rect, WindowRef } from './computer-api.js';
import type { NativeReply } from './protocol.js';

const executable = fileURLToPath(new URL('./computer-io.exe', import.meta.url));

/** @description 기존 실행기와 화면 기준을 공유하지 않는 관찰 캡처 생성 */
export function createWindowCapture(window: WindowRef, region: Rect | undefined, onEscape: () => void): {
  capture(signal: AbortSignal): Promise<string>;
  close(): void;
} {
  const child = childProcess.spawn(executable, [], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, COMPUTER_IO_PARENT_PID: String(process.pid) },
  });
  const lines = createInterface({ input: child.stdout });
  let closed = false;
  let terminationRequested = false;
  let failure: Error | undefined;
  let pending: { resolve: (url: string) => void; reject: (error: Error) => void; signal: AbortSignal; abort: () => void } | undefined;

  const finish = (error?: Error, url?: string) => {
    if (!pending) return;
    const current = pending;
    pending = undefined;
    current.signal.removeEventListener('abort', current.abort);
    if (error) current.reject(error);
    else current.resolve(url!);
  };
  const _terminateChild = () => {
    if (terminationRequested) return;
    terminationRequested = true;
    child.kill();
  };
  const fail = (error: Error) => {
    failure ??= error;
    finish(failure);
    _terminateChild();
  };
  const close = () => {
    if (closed) return;
    closed = true;
    finish(new Error('Screen observation was stopped.'));
    lines.close();
    _terminateChild();
  };

  child.on('error', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  lines.on('error', fail);
  child.on('close', code => {
    if (closed) return;
    if (code === 27) onEscape();
    failure ??= new Error(code === 27 ? 'Screen observation was interrupted by Escape.' : `The Windows process exited with code: ${code}.`);
    finish(failure);
  });
  lines.on('line', line => {
    if (!pending) return;
    let reply: NativeReply;
    try {
      reply = JSON.parse(line) as NativeReply;
    } catch {
      fail(new Error('The Windows process returned invalid JSON.'));
      return;
    }
    if (!reply.ok) {
      finish(Object.assign(new Error(reply.error.message), reply.error));
      return;
    }
    finish(undefined, reply.value as string);
  });
  child.stdin.write(JSON.stringify({ activity: true }) + '\n');

  return {
    capture(signal) {
      if (failure) return Promise.reject(failure);
      if (closed || signal.aborted) {
        close();
        return Promise.reject(new Error('Screen observation was stopped.'));
      }
      return new Promise<string>((resolve, reject) => {
        const abort = () => close();
        pending = { resolve, reject, signal, abort };
        signal.addEventListener('abort', abort, { once: true });
        const args = { window, ...(region ? { region } : {}) };
        child.stdin.write(JSON.stringify({ op: 'watch_frame', args }) + '\n');
      });
    },
    close,
  };
}
