/** @description 활성 턴으로 화면 관찰 결과를 전달하는 동반 파이프 연결 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";

const RPC_TIMEOUT_MS = 10_000;
const LIVE_DESCRIPTOR = new URL("./.state/live.json", import.meta.url);

/** @description 동반 프로세스와 전용 파이프 경로 대조 */
async function _readDescriptor() {
  const descriptor = JSON.parse(await readFile(LIVE_DESCRIPTOR, "utf8"));
  const { pid, pipePath } = descriptor;
  const expectedPipe = /^\\\\\.\\pipe\\codex-companion-(\d+)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const match = typeof pipePath === "string" && expectedPipe.exec(pipePath);
  if (!Number.isSafeInteger(pid) || pid <= 0 || !match || match[1] !== String(pid)
      || descriptor.ioLive !== 1) {
    throw new Error("Invalid companion pipe information.");
  }

  return descriptor;
}

/** @description 동반 파이프의 요청, 알림 및 종료 처리 */
function _openPipe(pipePath, { signal, onMessage, onClose }) {
  const socket = createConnection(pipePath);
  const reader = createInterface({ input: socket, crlfDelay: Infinity });
  const pending = new Map();
  const connection = Promise.withResolvers();
  let ended = false;
  const connectTimer = setTimeout(() => _end(new Error("Companion pipe connection timed out.")), RPC_TIMEOUT_MS);

  /** @description 연결 종료 및 대기 요청 정리 */
  function _end(error, notify = true) {
    if (ended) return;
    ended = true;
    clearTimeout(connectTimer);
    signal?.removeEventListener("abort", _abort);
    reader.close();
    socket.destroy();
    const reason = error ?? new Error("Observation connection has closed.");
    connection.reject(reason);
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(reason);
    }
    pending.clear();
    onClose(error, notify);
  }

  /** @description 중단 신호에 따른 조용한 연결 종료 */
  function _abort() {
    _end(signal.reason, false);
  }

  /** @description 응답 대기 시간이 제한된 JSON-RPC 요청 */
  function _request(method, params) {
    if (ended) return Promise.reject(new Error("Observation connection has closed."));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        _end(new Error(`${method} response timed out.`));
      }, RPC_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  reader.on("line", (line) => {
    if (ended) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      _end(error);
      return;
    }
    const request = pending.get(message.id);
    if (request && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))) {
      pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) request.reject(new Error(`${message.error.code}: ${message.error.message}`));
      else request.resolve(message.result);
      return;
    }
    onMessage(message);
  });
  reader.on("error", _end);
  socket.on("error", _end);
  socket.on("close", () => _end(new Error("Companion pipe connection was lost.")));

  signal?.addEventListener("abort", _abort, { once: true });
  if (signal?.aborted) _abort();
  socket.once("connect", () => {
    if (ended) return;
    clearTimeout(connectTimer);
    connection.resolve();
  });

  return {
    connected: connection.promise,
    request: _request,
    end: _end,
    get ended() { return ended; },
  };
}


/** @description 중단 훅을 막지 않고 자동 재시작 결과만 별도 대기 */
export async function lookupTransition(threadId, turnId) {
  let descriptor;
  try {
    descriptor = await _readDescriptor();
  } catch {
    return null;
  }

  const successor = Promise.withResolvers();
  const pipe = _openPipe(descriptor.pipePath, {
    onMessage({ method, params }) {
      if (params?.threadId !== threadId) return;
      if (method === "thread/closed") pipe.end();
      if (method === "io/moved" && params.turnId === turnId) successor.resolve(params.nextTurnId);
    },
    onClose() { successor.resolve(null); },
  });
  let result;
  try {
    await pipe.connected;
    result = await pipe.request("io/transition", { threadId, turnId });
  } catch {
    pipe.end();
    return null;
  }
  if (result.unrelated === true) {
    pipe.end();
    return null;
  }
  if (!result.pending) {
    pipe.end();
    return result.nextTurnId === null ? null : { successor: Promise.resolve(result.nextTurnId) };
  }

  const timer = setTimeout(() => pipe.end(), RPC_TIMEOUT_MS);
  return {
    successor: successor.promise.finally(() => {
      clearTimeout(timer);
      pipe.end();
    }),
  };
}


/** @description 활성 턴의 관찰 결과 전송 연결 생성 */
export async function connectTurn({ threadId, turnId, namespace, signal, onEnd, onTurn, allowLocal = false }) {
  signal.throwIfAborted();
  let descriptor;
  try {
    descriptor = await _readDescriptor();
  } catch (error) {
    if (allowLocal && error.code === "ENOENT") {
      signal.throwIfAborted();
      return null;
    }
    throw error;
  }
  return _connectDescriptor(descriptor, {
    threadId, turnId, namespace, signal, onEnd, onTurn, allowLocal,
  });
}

/** @description 선택한 호스트의 활성 턴 연결 */
async function _connectDescriptor({ pipePath }, { threadId, turnId, namespace, signal, onEnd, onTurn, allowLocal }) {
  signal.throwIfAborted();
  let connected = false;
  let moving;

  /** @description 턴 전환을 기다리던 전송 재개 또는 종료 */
  function _finishMove() {
    if (!moving) return;
    clearTimeout(moving.timer);
    moving.resolve();
    moving = undefined;
  }

  const pipe = _openPipe(pipePath, {
    signal,
    onClose(error, notify) {
      _finishMove();
      if (notify && !(!connected && error?.code === "ENOENT")) onEnd(error);
    },
    onMessage({ method, params }) {
      if (params?.threadId !== threadId) return;
      if (params.turnId === turnId) {
        if (method === "io/moving" && !moving) {
          moving = Promise.withResolvers();
          moving.timer = setTimeout(() => pipe.end(new Error("Turn transition timed out.")), RPC_TIMEOUT_MS);
        }
        if (method === "io/moved" && moving) {
          const { nextTurnId } = params;
          if (!nextTurnId || (moving.started && moving.started !== nextTurnId)) {
            pipe.end();
            return;
          }
          turnId = nextTurnId;
          onTurn?.(turnId);
          _finishMove();
        }
      }
      if (method === "turn/completed") {
        if (moving ? params.turn.id === moving.started : params.turn.id === turnId) pipe.end();
      } else if (method === "turn/started" && params.turn.id !== turnId) {
        if (!moving || (moving.started && moving.started !== params.turn.id)) pipe.end();
        else moving.started = params.turn.id;
      } else if (method === "thread/closed") {
        pipe.end();
      }
    },
  });

  /** @description 대상 턴의 활성 상태 확인 */
  async function _verifyTurn() {
    const { active, unrelated } = await pipe.request("io/active", { threadId, turnId });
    if (pipe.ended) throw new Error("Observation connection has closed.");
    if (unrelated === true && active === false) return false;
    if (!active) {
      pipe.end();
      throw new Error("The target turn is no longer in progress.");
    }
    return true;
  }

  try {
    await pipe.connected;
    connected = true;
    if (!await _verifyTurn()) {
      pipe.end(undefined, false);
      if (allowLocal) return null;
      throw new Error("The target thread is unrelated to the live host.");
    }
  } catch (error) {
    pipe.end(error, false);
    if (allowLocal && !connected && error.code === "ENOENT") return null;
    throw error;
  }

  return {
    async send(label, dataUrl) {
      while (moving) await moving.promise;
      const source = turnId;
      const result = await pipe.request("io/observe", { threadId, turnId, namespace, label, dataUrl });
      if (pipe.ended) throw new Error("Observation connection has closed.");
      if (source === turnId && result.turnId !== turnId) {
        pipe.end();
        throw new Error("The turn transition could not be confirmed.");
      }
    },
    close() {
      pipe.end(undefined, false);
    },
  };
}
