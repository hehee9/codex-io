/** @description 기본 Codex 앱 서버의 입출력 중계 및 화면 관찰용 전용 파이프 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { constants } from 'node:os';
import { dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LiveTurns } from './turns.mjs';

const stockCli = process.env.CODEX_IO_STOCK_CLI;
if (!stockCli || !isAbsolute(stockCli)) throw new Error('CODEX_IO_STOCK_CLI must be the absolute path to the stock Codex CLI.');

const env = { ...process.env };
const launcherVariables = new Set(['CODEX_CLI_PATH', 'CODEX_APP_RUNTIME_CLI_PATH', 'CODEX_IO_STOCK_CLI', 'CODEX_IO_NODE']);
for (const key of Object.keys(env)) {
    if (launcherVariables.has(key.toUpperCase())) delete env[key];
}
env.CODEX_CLI_PATH = stockCli;
env.CODEX_APP_RUNTIME_CLI_PATH = stockCli;

const child = spawn(stockCli, process.argv.slice(2), { env, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
const statePath = fileURLToPath(new URL('./.state/live.json', import.meta.url));
const identity = randomUUID();
const pipePath = `\\\\.\\pipe\\codex-companion-${process.pid}-${identity}`;
const descriptor = `${JSON.stringify({ pid: process.pid, pipePath, ioLive: 1 })}\n`;
const temporaryPath = `${statePath}.${identity}.tmp`;
const privatePrefix = `codex-io:${randomUUID()}:`;
const escapedPrefix = `${privatePrefix}desktop:`;
const observationMethods = new Set(['io/active', 'io/observe', 'io/transition']);
const maxObserverBuffer = 8 * 1024 * 1024;
const observers = new Map();
const pending = new Map();
let privateSequence = 0;
let inputClosed = false;
let published = false;
let failed = false;


/** @description 줄 단위 중계 및 읽기 스트림의 역압 유지 */
async function* _lines(input) {
    input.setEncoding('utf8');
    let partial = '';
    for await (const chunk of input) {
        let start = 0;
        let end = chunk.indexOf('\n');
        while (end !== -1) {
            yield partial + chunk.slice(start, end);
            partial = '';
            start = end + 1;
            end = chunk.indexOf('\n', start);
        }
        partial += chunk.slice(start);
    }
    if (partial) yield partial;
}


/** @description 대상 스트림에 기록이 끝난 뒤 다음 일반 메시지 처리 */
function _writeLine(output, line) {
    return new Promise((resolve, reject) => {
        output.write(`${line}\n`, error => error ? reject(error) : resolve());
    });
}


/** @description 표준 입출력의 해석 불가 프레임은 내용 그대로 중계 */
function _readMessage(line) {
    try {
        return JSON.parse(line);
    } catch {
        return null;
    }
}
/** @description 메시지 객체 여부 확인 */
function _isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
/** @description 메시지에 요청이 아닌 응답의 형태가 있는지 확인 */
function _isReply(message) {
    return !Object.hasOwn(message, 'method') && (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'));
}


/** @description 정해진 시간 안에 돌아온 내부 응답을 데스크톱과 분리 */
function _request(method, params, timeoutMs = 10_000) {
    if (inputClosed) return Promise.reject(new Error('The Codex app-server connection has closed.'));

    const id = `${privatePrefix}${privateSequence++}`;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`${method} response timed out.`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        _writeLine(child.stdin, JSON.stringify({ jsonrpc: '2.0', id, method, params })).catch(error => {
            if (!pending.delete(id)) return;
            clearTimeout(timer);
            reject(error);
        });
    });
}


/** @description 관찰 결과를 읽지 않는 연결은 일반 입출력과 독립적으로 종료 */
function _sendObserver(socket, line) {
    if (socket.destroyed) return;
    socket.write(line);
    if (socket.writableLength > maxObserverBuffer) socket.destroy();
}
/** @description 관찰 연결이 요청한 스레드만 대상으로 알림 전송 */
function _broadcast(method, params) {
    const line = `${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`;
    for (const [socket, threads] of observers) {
        if (!threads.has(params.threadId)) continue;
        _sendObserver(socket, line);
        if (method === 'thread/closed') threads.delete(params.threadId);
    }
}


const turns = new LiveTurns({
    request: _request,
    broadcast(method, { threadId, turnId, nextTurnId }) {
        if (method === 'io/moving') _broadcast(method, { threadId, turnId });
        if (method === 'io/moved') _broadcast(method, { threadId, turnId, nextTurnId });
    },
});


/** @description 관찰 전용 요청만 처리하고 외부 RPC 중계 차단 */
async function _observeLine(socket, threads, line) {
    const send = value => _sendObserver(socket, `${JSON.stringify({ jsonrpc: '2.0', ...value })}\n`);
    const message = _readMessage(line);
    if (!_isRecord(message)) {
        send({ id: null, error: { code: -32600, message: 'Invalid observation request.' } });
        return;
    }
    const { id, method, params } = message;
    const validId = id === null || typeof id === 'string' || Number.isFinite(id);
    if (message.jsonrpc !== '2.0' || !validId || typeof method !== 'string') {
        send({ id: validId ? id : null, error: { code: -32600, message: 'Invalid observation request.' } });
        return;
    }
    if (!observationMethods.has(method)) {
        send({ id, error: { code: -32601, message: 'Observation method not found.' } });
        return;
    }
    if (!_isRecord(params) || typeof params.threadId !== 'string' || typeof params.turnId !== 'string') {
        send({ id, error: { code: -32602, message: 'An observation thread ID and turn ID are required.' } });
        return;
    }
    // 전환 중 발생하는 알림이 요청 응답보다 앞서 도착할 수 있음.
    threads.add(params.threadId);
    try {
        const result = await turns.handle(method, params);
        send({ id, result });
    } catch (error) {
        send({ id, error: { code: -32603, message: error.message } });
    }
}


const observerServer = createServer(async socket => {
    const threads = new Set();
    observers.set(socket, threads);
    try {
        for await (const line of _lines(socket)) void _observeLine(socket, threads, line);
    } catch {
        // 끊긴 관찰 연결의 입출력 오류는 다른 연결에 영향 없음.
    } finally {
        observers.delete(socket);
        socket.destroy();
    }
});


/** @description 비정상 종료한 이전 실행의 파일과 구분해 현재 정보 게시 */
function _publishDescriptor() {
    if (inputClosed) {
        observerServer.close();
        return;
    }
    try {
        mkdirSync(dirname(statePath), { recursive: true });
        writeFileSync(temporaryPath, descriptor, { flag: 'wx' });
        renameSync(temporaryPath, statePath);
        published = true;
    } catch (error) {
        process.stderr.write(`${error.name}\n${error.message}\n${error.stack}\n`);
        _removeDescriptor(temporaryPath);
        observerServer.close();
    }
}
/** @description 다른 실행이 게시한 연결 파일은 유지 */
function _removeDescriptor(path) {
    try {
        if (path === temporaryPath || readFileSync(path, 'utf8') === descriptor) unlinkSync(path);
    } catch (error) {
        if (error.code !== 'ENOENT') process.stderr.write(`${error.name}\n${error.message}\n${error.stack}\n`);
    }
}


/** @description 외부 응답은 원본 ID와 필드를 유지하고 내부 응답만 소비 */
async function _relayServer() {
    for await (const line of _lines(child.stdout)) {
        let message = _readMessage(line);
        let restoredId = false;
        if (_isRecord(message) && _isReply(message) && typeof message.id === 'string' && message.id.startsWith(privatePrefix)) {
            if (message.id.startsWith(escapedPrefix)) {
                message = { ...message, id: message.id.slice(escapedPrefix.length) };
                restoredId = true;
            } else {
                const request = pending.get(message.id);
                if (request) {
                    pending.delete(message.id);
                    clearTimeout(request.timer);
                    if (Object.hasOwn(message, 'error')) request.reject(new Error(message.error.message));
                    else request.resolve(message.result);
                }
                continue; // 시간 초과 뒤 도착한 응답도 데스크톱에 전달하지 않음.
            }
        }
        if (!inputClosed && _isRecord(message)) {
            const { method, params } = message;
            if (typeof params?.threadId === 'string') {
                const { threadId, turn } = params;
                if (method === 'thread/closed') _broadcast(method, { threadId });
                if ((method === 'turn/started' || method === 'turn/completed') && typeof turn?.id === 'string') {
                    _broadcast(method, { threadId, turn: { id: turn.id } });
                }
            }
            turns.observeServer(message);
        }
        await _writeLine(process.stdout, restoredId ? JSON.stringify(message) : line);
    }
}


/** @description 데스크톱 요청이 내부 응답 이름 공간을 사용하는 경우만 변환 */
function _forwardClient(message, original, line) {
    if (inputClosed) return;
    if (_isRecord(message) && typeof message.method === 'string' && typeof message.id === 'string' && message.id.startsWith(privatePrefix)) {
        message = { ...message, id: `${escapedPrefix}${message.id}` };
    }
    return _writeLine(child.stdin, message === original ? line : JSON.stringify(message));
}
/** @description 턴 전환에 대기하는 요청이 다음 입출력을 막지 않도록 분리 */
async function _relayClient() {
    for await (const line of _lines(process.stdin)) {
        if (inputClosed) return;
        const original = _readMessage(line);
        const next = _isRecord(original) ? turns.observeClient(original) : original;
        if (next instanceof Promise) {
            void next.then(
                message => _forwardClient(message, original, line),
                error => {
                    if (!inputClosed && Object.hasOwn(original, 'id')) {
                        return _writeLine(process.stdout, JSON.stringify({ jsonrpc: '2.0', id: original.id,
                            error: { code: -32603, message: error.message } }));
                    }
                },
            ).catch(_stopOnInputError);
        } else {
            await _forwardClient(next, original, line);
        }
    }
}


/** @description 관찰 파이프, 전환 대기 및 앱 서버 입력 종료 */
function _closeInput() {
    if (inputClosed) return;
    inputClosed = true;
    if (observerServer.listening) observerServer.close();
    if (published) _removeDescriptor(statePath);
    for (const socket of observers.keys()) socket.destroy();
    turns.reset();
    for (const request of pending.values()) {
        clearTimeout(request.timer);
        request.reject(new Error('The Codex app-server connection has closed.'));
    }
    pending.clear();
    process.stdin.destroy();
    child.stdin.end();
}
/** @description 앱 서버가 먼저 종료한 경우에는 그 종료 코드를 유지 */
function _stopOnInputError(error) {
    if (inputClosed) return;
    if (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED') _closeInput();
    else _fail(error);
}
/** @description 표준 입출력의 복구 불가능한 오류가 있으면 프로세스 종료 */
function _fail(error) {
    if (failed) return;
    failed = true;
    process.stderr.write(`${error.name}\n${error.message}\n${error.stack}\n`);
    _closeInput();
    child.kill();
}


observerServer.on('error', error => process.stderr.write(`${error.name}\n${error.message}\n${error.stack}\n`));
observerServer.listen(pipePath, _publishDescriptor);

const closed = new Promise(resolve => child.once('close', (code, signal) => {
    _closeInput();
    resolve({ code, signal });
}));
child.on('error', _fail);
child.stdin.on('error', _stopOnInputError);
process.stdout.on('error', _fail);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
    process.on(signal, () => {
        _closeInput();
        child.kill(signal);
    });
}

const output = _relayServer().catch(_fail);
void _relayClient().then(_closeInput, _stopOnInputError);
const { code, signal } = await closed;
await output;
process.exitCode = failed ? 1 : (code ?? 128 + constants.signals[signal]);
