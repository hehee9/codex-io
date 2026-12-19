/** @description 하나의 Codex 스레드에 속한 브라우저 연결과 REPL 관리 */

import { parentPort } from 'node:worker_threads';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createSession } from './session.js';
import { Runtime } from './runtime.js';
import type { Command } from './runtime-thread.js';

const runtime = new Runtime();
const session = createSession(runtime.output);
await runtime.reset(session.cua);

/** @description 메인 스레드에서 직렬화한 명령을 순서대로 처리 */
async function _execute(command: Command): Promise<CallToolResult> {
  switch (command.type) {
    case 'js':
      return runtime.evaluate(command.code, command.meta, command.identity);
    case 'js_reset':
      await runtime.reset(session.cua);
      break;
    case 'turn_ended':
      runtime.clearTimers();
      await session.endTurn();
      break;
    case 'close':
      runtime.close();
      await session.close();
      break;
  }
  return { content: [] };
}

parentPort!.on('message', (command: Command) => {
  _execute(command).then(
    result => parentPort!.postMessage({ result }),
    (error: Error) => parentPort!.postMessage({ error }),
  );
});
