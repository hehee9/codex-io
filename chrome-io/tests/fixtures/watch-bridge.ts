/** @description 감시 전송과 턴 인계를 실제 동반 파이프에서 격리 */
import { register } from 'node:module';

register('./watch-loader.mjs', import.meta.url);

export const connections: { threadId: string; turnId: string; namespace: string; signal: AbortSignal }[] = [];
export const frames: { label: string; url: string }[] = [];
export const transitions = new Map<string, Map<string, Promise<string | null>>>();

/** @description 감시 엔진의 연결 인수와 전송 결과 기록 */
export async function connectTurn(connection: typeof connections[number]) {
  connections.push(connection);
  return {
    async send(label: string, url: string) { frames.push({ label, url }); },
    close() {},
  };
}

/** @description 요청한 스레드와 이전 턴에 등록된 인계만 반환 */
export async function lookupTransition(threadId: string, turnId: string) {
  const successor = transitions.get(threadId)?.get(turnId);
  return successor ? { successor } : null;
}
