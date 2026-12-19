/** @description 대화별 실행기, 워커와 검증된 Windows 요청의 경계 */
import type { ComputerIO, Failure, ToolResult, WatchInput, WatchStatus } from './computer-api.js';

export type Operation = Exclude<keyof ComputerIO, 'target' | 'wait_for_pixels' | 'find_on_site'>;
export type NativeRequest = { op: Operation; args: Record<string, unknown> };
export type NativeReply = { ok: true; value: unknown } | { ok: false; error: Failure };
export type Invoke = (request: NativeRequest) => Promise<unknown>;
export type WatchRequest = { op: 'watch'; args: WatchInput } | { op: 'watchStatus' | 'waitForWatch' | 'stopWatch' };
export type WatchReply = { ok: true; value: WatchStatus } | { ok: false; error: Failure };
export type ToWorker = { kind: 'run'; generation: number; code: string }
  | { kind: 'watchReply'; generation: number; id: number; reply: WatchReply }
  | { kind: 'reply'; generation: number; id: number; reply: NativeReply };
export type FromWorker = { kind: 'request'; generation: number; id: number; request: NativeRequest }
  | { kind: 'watch'; generation: number; id: number; request: WatchRequest }
  | { kind: 'result'; generation: number; result: ToolResult; unfinished?: true };

/** @description 실행이 중단됐을 때 앱 상태를 다시 확인해야 하는 요청 */
export function isInput(op: Operation): boolean {
  return !['list_windows', 'get_window', 'list_apps', 'get_window_state', 'read_pixels', 'wait_for', 'wait_for_change'].includes(op);
}
