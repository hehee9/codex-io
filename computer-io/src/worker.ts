/** @description 대화별 JavaScript 바인딩 유지와 호출별 Windows 요청 및 출력 관리 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { Session, type Runtime } from 'node:inspector/promises';
import { types } from 'node:util';
import { createContext } from 'node:vm';
import { parentPort } from 'node:worker_threads';
import type { ComputerGlobals, Failure, ToolResult, WatchStatus } from './computer-api.js';
import { isInput, type FromWorker, type Invoke, type Operation, type ToWorker, type WatchRequest } from './protocol.js';
import { createSky, watchInput } from './sky.js';

type Pending = {
  id: number;
  op: Operation;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};
type Invocation = {
  generation: number;
  result: ToolResult;
  timers: Map<number, NodeJS.Timeout>;
  watches: Map<number, {
    op: WatchRequest['op'];
    resolve: (status: WatchStatus) => void;
    reject: (error: Error) => void;
  }>;
  pending?: Pending;
};

const port = parentPort!;
const inspector = new Session();
const owner = new AsyncLocalStorage<number>();
let active: Invocation | undefined;
let nextId = 0;

/** @description 이전 호출에서 등록한 Promise 콜백과 현재 호출 구분 */
function _current(): Invocation | undefined {
  return active?.generation === owner.getStore() ? active : undefined;
}
/** @description JS에서 처리할 수 있는 인수 오류 */
function _invalid(operation: string, message: string): Error & Failure {
  return Object.assign(new Error(message), { code: 'INVALID_ARGUMENT', operation, outcome: 'none' } as const);
}

/** @description Windows 입력과 독립적으로 현재 호출의 관찰 요청만 전달 */
async function _invokeWatch(op: WatchRequest['op'], args: unknown[]): Promise<WatchStatus> {
  const call = _current();
  if (!call) return new Promise(() => {});
  let request: WatchRequest;
  if (op === 'watch') {
    const parsed = watchInput.safeParse(args[0]);
    if (args.length !== 1 || !parsed.success) throw _invalid(op, 'Invalid arguments for nodeRepl.watch.');
    request = { op, args: parsed.data };
  } else {
    if (args.length) throw _invalid(op, `nodeRepl.${op} does not accept arguments.`);
    request = { op };
  }
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    call.watches.set(id, { op, resolve, reject });
    port.postMessage({ kind: 'watch', generation: call.generation, id, request } satisfies FromWorker);
  });
}

const nodeRepl: ComputerGlobals['nodeRepl'] = {
  watch: (...args) => _invokeWatch('watch', args),
  watchStatus: (...args) => _invokeWatch('watchStatus', args),
  waitForWatch: (...args) => _invokeWatch('waitForWatch', args),
  stopWatch: (...args) => _invokeWatch('stopWatch', args),
  write(value) {
    const call = _current();
    if (!call) return;
    let text: string | undefined;
    if (typeof value === 'string') text = value;
    else if (types.isNativeError(value)) text = `${value.name}: ${value.message}`;
    else {
      try {
        text = JSON.stringify(value);
      } catch {
        throw _invalid('nodeRepl.write', 'The value could not be serialized as JSON.');
      }
    }
    if (text === undefined) throw _invalid('nodeRepl.write', 'The value cannot be represented as text.');
    call.result.content.push({ type: 'text', text });
  },
  async emitImage(url) {
    const call = _current();
    if (!call) return;
    const prefix = 'data:image/png;base64,';
    const data = typeof url === 'string' && url.startsWith(prefix) ? url.slice(prefix.length) : '';
    const base64Prefix = 'iVBORw0KGgo';
    let hasBase64Data = false;
    let paddingLength = 0;
    if (data.length % 4 !== 0 || !data.startsWith(base64Prefix)) {
      throw _invalid('nodeRepl.emitImage', 'A PNG data URL is required.');
    }
    for (let index = base64Prefix.length; index < data.length; index++) {
      const character = data.charCodeAt(index);
      if ((character >= 65 && character <= 90)
        || (character >= 97 && character <= 122)
        || (character >= 48 && character <= 57)
        || character === 43 || character === 47) {
        if (paddingLength !== 0) {
          throw _invalid('nodeRepl.emitImage', 'A PNG data URL is required.');
        }
        hasBase64Data = true;
      } else if (character === 61 && hasBase64Data && paddingLength < 2) {
        paddingLength++;
      } else {
        throw _invalid('nodeRepl.emitImage', 'A PNG data URL is required.');
      }
    }
    if (!hasBase64Data) throw _invalid('nodeRepl.emitImage', 'A PNG data URL is required.');
    const bytes = Buffer.from(data, 'base64');
    if (bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
      throw _invalid('nodeRepl.emitImage', 'A PNG data URL is required.');
    }
    let offset = 8;
    let hasImageData = false;
    let hasTerminalEnd = false;
    while (offset < bytes.length) {
      if (bytes.length - offset < 12) {
        throw _invalid('nodeRepl.emitImage', 'A PNG data URL is required.');
      }
      const length = bytes.readUInt32BE(offset);
      if (length > bytes.length - offset - 12) {
        throw _invalid('nodeRepl.emitImage', 'A PNG data URL is required.');
      }
      const type = bytes.toString('latin1', offset + 4, offset + 8);
      const end = offset + 12 + length;
      if (offset === 8) {
        if (type !== 'IHDR' || length !== 13) {
          throw _invalid('nodeRepl.emitImage', 'A PNG data URL is required.');
        }
      } else if (type === 'IHDR') {
        throw _invalid('nodeRepl.emitImage', 'A PNG data URL is required.');
      }
      if (type === 'IDAT') hasImageData = true;
      if (type === 'IEND') {
        if (length !== 0 || !hasImageData || end !== bytes.length) {
          throw _invalid('nodeRepl.emitImage', 'A PNG data URL is required.');
        }
        hasTerminalEnd = true;
        break;
      }
      offset = end;
    }
    if (!hasTerminalEnd) throw _invalid('nodeRepl.emitImage', 'A PNG data URL is required.');
    call.result.content.push({ type: 'image', mimeType: 'image/png', data });
  },
};

/** @description 응답을 기다리는 동안 새 요청 거절. 만료된 콜백의 후속 작업은 재개하지 않음 */
const _invoke: Invoke = async request => {
  const call = _current();
  if (!call) return new Promise(() => {});
  if (call.pending) throw _invalid(request.op, 'Wait for the previous Windows request to finish before calling this again.');
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    call.pending = { id, op: request.op, resolve, reject };
    port.postMessage({ kind: 'request', generation: call.generation, id, request } satisfies FromWorker);
  });
};

/** @description 호출이 끝날 때 함께 취소할 타이머 등록 */
function _schedule(repeat: boolean, callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) {
  const call = _current();
  if (!call) return;
  const schedule = repeat ? setInterval : setTimeout;
  const timer = schedule(() => {
    if (!repeat) call.timers.delete(id);
    callback(...args);
  }, ms);
  const id = Number(timer);
  call.timers.set(id, timer);
  return id;
}
/** @description 현재 호출이 등록한 타이머 해제 */
function _clear(id: number) {
  const timers = _current()?.timers;
  if (timers?.delete(id)) clearTimeout(id);
}

/**
 * @description 인스펙터의 원격 오류 객체에서 공개 실패 필드 복원
 * @note 일반 JS 예외와 구문 오류는 JS_ERROR로 반환
 */
async function _failure(error: Runtime.RemoteObject): Promise<Failure> {
  if (error.subtype === 'error' && error.objectId) {
    const { result } = await inspector.post('Runtime.getProperties', { objectId: error.objectId, ownProperties: true });
    const fields = Object.fromEntries(result.map(property => [property.name, property.value?.value]));
    if (fields.code && fields.operation && fields.outcome) {
      const { code, message, operation, outcome } = fields;
      return { code, message, operation, outcome };
    }
  }
  return { code: 'JS_ERROR', message: error.description ?? String(error.value), operation: 'js', outcome: 'none' };
}

/** @description 최상위 await와 재선언을 지원하는 REPL에서 한 호출 실행 */
async function _run(generation: number, code: string) {
  const call: Invocation = { generation, result: { content: [] }, timers: new Map(), watches: new Map() };
  active = call;
  const params: Runtime.EvaluateParameterType & { replMode: boolean } = {
    contextId: runtime.contextId, expression: code, objectGroup: 'call', awaitPromise: true, replMode: true, silent: true,
  };
  const response = await owner.run(generation, () => inspector.post('Runtime.evaluate', params));
  active = undefined;
  for (const timer of call.timers.values()) clearTimeout(timer);
  const { result, pending } = call;
  const watch = call.watches.values().next().value;
  let failure: Failure | undefined;
  if (pending) {
    failure = {
      code: 'INVALID_ARGUMENT', message: 'The script ended before awaiting the Windows request.',
      operation: pending.op, outcome: isInput(pending.op) ? 'unknown' : 'none',
    };
  } else if (watch) {
    failure = {
      code: 'INVALID_ARGUMENT', message: 'The script ended before awaiting the screen observation request.',
      operation: watch.op, outcome: 'none',
    };
  } else if (response.exceptionDetails) {
    failure = await _failure(response.result);
  }
  if (failure) {
    result.isError = true;
    result.content.push({ type: 'text', text: JSON.stringify(failure) });
  }
  await inspector.post('Runtime.releaseObjectGroup', { objectGroup: 'call' });
  await inspector.post('Runtime.discardConsoleEntries');
  port.postMessage({ kind: 'result', generation, result, unfinished: pending || watch ? true : undefined } satisfies FromWorker);
}

inspector.connect();
let contextId!: number;
inspector.on('Runtime.executionContextCreated', ({ params: { context } }) => {
  if (context.name === 'computer-io') contextId = context.id;
});
await inspector.post('Runtime.enable');
const context = createContext({
  sky: createSky(_invoke, nodeRepl.emitImage), nodeRepl,
  setTimeout: _schedule.bind(null, false), setInterval: _schedule.bind(null, true),
  clearTimeout: _clear, clearInterval: _clear,
}, { name: 'computer-io' });
// 인스펙터의 ID만으로는 유휴 시간에 VM이 수거되므로 워커가 두 값을 함께 보유
const runtime = { context, contextId };

port.on('message', (message: ToWorker) => {
  if (message.kind === 'run') {
    void _run(message.generation, message.code);
    return;
  }
  if (active?.generation !== message.generation) return;
  if (message.kind === 'watchReply') {
    const watch = active.watches.get(message.id);
    if (!watch) return;
    active.watches.delete(message.id);
    const { reply } = message;
    if (reply.ok) watch.resolve(reply.value);
    else watch.reject(Object.assign(new Error(reply.error.message), reply.error));
    return;
  }
  if (active.pending?.id !== message.id) return;
  const pending = active.pending;
  active.pending = undefined;
  const { reply } = message;
  if (reply.ok) pending.resolve(reply.value);
  else pending.reject(Object.assign(new Error(reply.error.message), reply.error));
});
