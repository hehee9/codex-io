/** @description 독립 데스크톱 중계와 관찰 파이프의 프로세스 통합 테스트 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const stockFixture = fileURLToPath(new URL('./desktop-stock.mjs', import.meta.url));
const args = ['app-server', '--listen', 'stdio://', '공백 있는 값'];
const threadId = 'fixture-thread';
const turnId = 'fixture-turn';
const nextTurnId = 'fixture-next-turn';
const unrelated = { threadId: 'other-thread', turnId: 'other-turn' };
const dataUrl = 'data:image/png;base64,AA==';
const frame = { threadId, turnId, namespace: 'chrome_io', label: 'Frame', dataUrl };
const reasoning = {
    method: 'item/reasoning/summaryTextDelta',
    params: { threadId, turnId, itemId: 'reasoning', summaryIndex: 0, delta: 'thinking' },
};


/** @description 수신 순서와 각 JSON-RPC 메시지를 검사하는 테스트 통신 방식 */
function _messages(input, output) {
    const received = [];
    const reader = createInterface({ input, crlfDelay: Infinity });
    let changed = Promise.withResolvers();
    let closed = false;
    reader.on('line', line => {
        received.push(JSON.parse(line));
        changed.resolve();
        changed = Promise.withResolvers();
    });
    reader.once('close', () => {
        closed = true;
        changed.resolve();
    });
    return {
        received,
        send(message) { output.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); },
        async find(matches) {
            for (;;) {
                const message = received.find(matches);
                if (message) return message;
                if (closed) assert.fail('The RPC stream closed before the expected message arrived.');
                await changed.promise;
            }
        },
        async request(id, method, params) {
            this.send({ id, method, params });
            return this.find(message => message.id === id && !Object.hasOwn(message, 'method'));
        },
    };
}


/** @description 배포 모듈 사본, 전용 상태 경로 및 대체 앱 서버로 격리 실행 */
async function _fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'codex io relay '));
    const desktop = join(root, 'desktop.mjs');
    const state = join(root, '.state');
    const statePath = join(state, 'live.json');
    const sockets = [];
    let child;
    let exited;
    t.after(async () => {
        for (const socket of sockets) socket.destroy();
        if (child && child.exitCode === null && child.signalCode === null) child.kill();
        await exited;
        await rm(root, { recursive: true, force: true });
    });
    await mkdir(state);
    await Promise.all(['desktop.mjs', 'turns.mjs'].map(name => copyFile(new URL(`../${name}`, import.meta.url), join(root, name))));
    child = spawn(process.execPath, [desktop, stockFixture, ...args], {
        cwd: root,
        env: {
            ...process.env,
            CODEX_CLI_PATH: 'replace-me.exe', CODEX_APP_RUNTIME_CLI_PATH: 'launcher.exe',
            CODEX_IO_STOCK_CLI: process.execPath, CODEX_IO_NODE: process.execPath,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
    });
    exited = once(child, 'close');
    const stderr = [];
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => stderr.push(chunk));
    const rpc = _messages(child.stdout, child.stdin);
    assert.ok((await rpc.request('ready', 'fixture/info')).result);
    let descriptor;
    for (let attempts = 0; attempts < 100; attempts++) {
        try {
            descriptor = JSON.parse(await readFile(statePath, 'utf8'));
            break;
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            await delay(10);
        }
    }
    assert.deepEqual(descriptor, { pid: child.pid, ioLive: 1, pipePath: descriptor?.pipePath });
    assert.match(descriptor.pipePath, /^\\\\\.\\pipe\\codex-companion-\d+-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    assert.equal(descriptor.pipePath.split('-')[2], String(descriptor.pid));
    return {
        child, root, statePath, descriptor, exited, stderr, rpc,
        async connect() {
            const socket = createConnection(descriptor.pipePath);
            sockets.push(socket);
            await once(socket, 'connect');
            return { socket, ..._messages(socket, socket) };
        },
    };
}


/** @description 테스트용 턴 정보에 관찰 연결에 노출되면 안 되는 필드 포함 */
function _turnEvent(method, threadId, turnId, status) {
    return { method, params: { threadId, turn: { id: turnId, status, items: [{ text: 'desktop only' }] } } };
}


/** @description 현재 턴에서 실행 중인 코드 셀이 없는 앱 서버 스레드 상태 준비 */
async function _directInput(root) {
    const path = join(root, 'rollout.jsonl');
    const taskStarted = { type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } };
    await writeFile(path, `${JSON.stringify(taskStarted)}\n`);
    return { thread: { path, id: threadId, canAcceptDirectInput: true, status: { type: 'active', activeFlags: [] } } };
}


test('앱 서버 실행 인수, 작업 폴더, 양방향 메시지, 표준 오류 및 종료 코드 보존', { timeout: 10_000 }, async t => {
    const { rpc, child, root, exited, stderr, statePath } = await _fixture(t);
    assert.deepEqual((await rpc.find(message => message.id === 'ready')).result, {
        argv: args, cwd: root, cli: process.execPath, runtimeCli: process.execPath, launcherVariables: [],
    });

    const text = '한글'.repeat(30_000);
    const encoded = Buffer.from(`${JSON.stringify({ id: 7, method: 'fixture/echo', params: { text } })}\n`);
    const split = encoded.indexOf(Buffer.from('한')) + 1;
    child.stdin.write(encoded.subarray(0, split));
    child.stdin.write(encoded.subarray(split));
    assert.deepEqual(await rpc.find(message => message.id === 7), { jsonrpc: '2.0', id: 7, result: { text } });

    rpc.send({ id: 'same-both-ways', method: 'fixture/duplex', params: { prompt: 'approve' } });
    assert.deepEqual(await rpc.find(message => message.method === 'fixture/serverRequest'), {
        jsonrpc: '2.0', id: 'same-both-ways', method: 'fixture/serverRequest', params: { prompt: 'approve' },
    });
    rpc.send({ id: 'same-both-ways', result: { approved: true } });
    const reply = await rpc.find(message => message.id === 'same-both-ways' && Object.hasOwn(message, 'result'));
    assert.deepEqual(reply.result, { approved: true });

    await rpc.request('exit', 'fixture/exit', { code: 17 });
    assert.deepEqual(await exited, [17, null]);
    assert.equal(stderr.join(''), 'fixture stderr\n');
    await assert.rejects(readFile(statePath), { code: 'ENOENT' });
});


test('관찰 전환 중 데스크톱 중계 유지, 응답 격리 및 스레드별 수명 알림', { timeout: 10_000 }, async t => {
    const fixture = await _fixture(t);
    const { rpc, child, exited, statePath } = fixture;
    const directInput = await _directInput(fixture.root);
    const observer = await fixture.connect();
    const otherObserver = await fixture.connect();
    const observerClosed = once(observer.socket, 'close');
    const emit = (id, ...messages) => rpc.request(id, 'fixture/emit', { messages });
    const privateRequest = method => rpc.find(message => message.method === 'fixture/internal' && message.params.method === method)
        .then(message => message.params);
    await emit('start', _turnEvent('turn/started', threadId, turnId, 'inProgress'),
        _turnEvent('turn/started', unrelated.threadId, unrelated.turnId, 'inProgress'), reasoning);
    assert.equal((await observer.request('active', 'io/active', { threadId, turnId })).result.active, true);
    assert.equal((await otherObserver.request('other', 'io/active', unrelated)).result.active, true);
    const denied = await observer.request('denied', 'turn/interrupt', { threadId, turnId });
    assert.equal(denied.error.code, -32601);

    const observation = observer.request('observe', 'io/observe', frame);
    const read = await privateRequest('thread/read');
    assert.deepEqual(read.params, { threadId, includeTurns: false });
    assert.deepEqual((await rpc.request(read.id, 'fixture/echo', { public: true })).result, { public: true });
    await emit('allow', { id: read.id, result: directInput });

    const interrupt = await privateRequest('turn/interrupt');
    assert.deepEqual(interrupt.params, { threadId, turnId });
    await observer.find(message => message.method === 'io/moving');
    const transition = await fixture.connect();
    assert.equal((await transition.request('pending', 'io/transition', { threadId, turnId })).result.pending, true);
    const steered = rpc.request('steer', 'turn/steer', { threadId, expectedTurnId: turnId, input: [{ type: 'text', text: 'Go on' }] });
    assert.equal((await rpc.request('not-blocked', 'fixture/echo', { continued: true })).result.continued, true);
    assert.equal(rpc.received.some(message => message.id === 'steer'), false);

    await emit('interrupted', _turnEvent('turn/completed', threadId, turnId, 'interrupted'), { id: interrupt.id, result: {} });
    const restart = await privateRequest('turn/start');
    assert.equal(restart.params.threadId, threadId);
    assert.deepEqual(restart.params.input, []);
    assert.match(JSON.stringify(restart.params.toolOutput), /Frame/);
    assert.ok(JSON.stringify(restart.params.toolOutput).includes(dataUrl));
    await emit('resumed', _turnEvent('turn/started', threadId, nextTurnId, 'inProgress'), {
        id: restart.id, result: { turn: { id: nextTurnId, status: 'inProgress' } },
    });
    assert.equal((await observation).result.turnId, nextTurnId);
    assert.equal((await steered).result.expectedTurnId, nextTurnId);
    await transition.find(message => message.method === 'io/moved');
    await emit('thread-closed', { method: 'thread/closed', params: { threadId, ignored: true } });
    await observer.find(message => message.method === 'thread/closed');

    const visible = observer.received.filter(message => Object.hasOwn(message, 'method')).map(({ method, params }) => [method, params]);
    assert.deepEqual(visible, [
        ['io/moving', { threadId, turnId }],
        ['turn/completed', { threadId, turn: { id: turnId } }],
        ['turn/started', { threadId, turn: { id: nextTurnId } }],
        ['io/moved', { threadId, turnId, nextTurnId }],
        ['thread/closed', { threadId }],
    ]);
    assert.equal(otherObserver.received.some(message => Object.hasOwn(message, 'method')), false);
    for (const id of [read.id, interrupt.id, restart.id]) {
        const replies = rpc.received.filter(message => message.id === id);
        assert.deepEqual(replies, id === read.id ? [{ jsonrpc: '2.0', id, result: { public: true } }] : []);
    }
    assert.ok(rpc.received.some(message => message.method === 'turn/started' && message.params.turn.items[0].text === 'desktop only'));

    const replacement = JSON.stringify({ pid: 1, pipePath: `\\\\.\\pipe\\codex-companion-1-${randomUUID()}`, ioLive: 1 });
    await writeFile(statePath, replacement);
    child.stdin.end();
    await observerClosed;
    assert.deepEqual(await exited, [0, null]);
    assert.equal(await readFile(statePath, 'utf8'), replacement);
});


test('전환이 취소된 경우 대기 중인 데스크톱 입력에 JSON-RPC 오류 반환', { timeout: 10_000 }, async t => {
    const fixture = await _fixture(t);
    const { rpc, child, exited } = fixture;
    const directInput = await _directInput(fixture.root);
    const observer = await fixture.connect();
    const emit = (id, ...messages) => rpc.request(id, 'fixture/emit', { messages });
    await emit('start', _turnEvent('turn/started', threadId, turnId, 'inProgress'), reasoning);
    const observation = observer.request('observe', 'io/observe', frame);
    const read = await rpc.find(message => message.method === 'fixture/internal' && message.params.method === 'thread/read');
    await emit('allow', { id: read.params.id, result: directInput });
    const interrupt = await rpc.find(message => message.method === 'fixture/internal' && message.params.method === 'turn/interrupt');
    const steered = rpc.request('steer', 'turn/steer', { threadId, expectedTurnId: turnId, input: [{ type: 'text', text: 'Go on' }] });
    await emit('completed', _turnEvent('turn/completed', threadId, turnId, 'completed'), { id: interrupt.params.id, result: {} });

    const error = (await steered).error;
    assert.equal(error.code, -32603);
    assert.match(error.message, /target turn ended/i);
    const observeReply = await observation;
    assert.equal(observeReply.error.code, -32603);
    assert.equal((await rpc.request('alive', 'fixture/echo', { continued: true })).result.continued, true);
    child.stdin.end();
    assert.deepEqual(await exited, [0, null]);
});
