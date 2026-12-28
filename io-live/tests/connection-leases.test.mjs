/** @description 빌드된 IO 서버의 MCP 연결별 실행 환경 격리와 종료 검증 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const version = '2026-07-28';
const extension = 'codex/connection-lease';
const threadId = 'same-thread';


/** @description 요청 ID로 동시 호출의 응답 구분 및 표준 입력 종료 후 정상 종료 확인 */
async function _connect(t, project) {
    const entry = new URL(`../../${project}/dist/server.js`, import.meta.url);
    const child = spawn(process.execPath, [fileURLToPath(entry)], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    });
    const closed = once(child, 'close');
    t.after(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
    });
    const pending = new Map();
    let nextId = 0;
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
        const { id, result, error } = JSON.parse(line);
        const call = pending.get(id);
        pending.delete(id);
        if (error) call.reject(new Error(`${call.method}: ${error.message}`));
        else call.resolve(result);
    });
    lines.on('close', () => {
        for (const call of pending.values()) call.reject(new Error('응답 전 서버 종료'));
    });

    const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    const rpc = (method, params) => {
        const id = ++nextId;
        const call = Promise.withResolvers();
        pending.set(id, { method, resolve: call.resolve, reject: call.reject });
        send({ id, method, params });
        return call.promise;
    };
    const request = (method, params = {}, meta = {}) => {
        const _meta = {
            'io.modelcontextprotocol/protocolVersion': version,
            'io.modelcontextprotocol/clientCapabilities': { extensions: { [extension]: {} } },
            ...meta,
        };
        return rpc(method, { ...params, _meta });
    };
    const discovery = await request('server/discover');
    assert.ok(discovery.supportedVersions.includes(version));
    assert.deepEqual(discovery.capabilities.extensions[extension], {});
    if (project === 'chrome-io') {
        assert.deepEqual(discovery.capabilities.extensions['openai/mentions'], {
            searchTool: 'search_tabs', searchHint: 'Open Chrome tabs',
        });
    }
    return {
        rpc, send,
        open: leaseId => request('codex/connection/open', { leaseId }),
        release: leaseId => request('codex/connection/release', { leaseId }),
        call: (leaseId, name, args, meta = { threadId }) => request('tools/call', { name, arguments: args }, {
            ...meta, 'codex/connectionLease': leaseId,
        }),
        async shutdown() {
            child.stdin.end();
            assert.deepEqual(await closed, [0, null]);
        },
    };
}


test('chrome-io: JS 실행 없이 턴 종료 훅만 호출한 연결 해제', { timeout: 15_000 }, async t => {
    const server = await _connect(t, 'chrome-io');
    await server.open('hook');
    const hook = () => server.call('hook', 'turn_ended', {
        session_id: threadId, turn_id: 'turn', hook_event_name: 'Stop',
    });
    assert.deepEqual((await hook()).content, []);
    await server.release('hook');
    assert.equal((await hook()).isError, true);
    await server.shutdown();
});

test('chrome-io: 다른 연결의 부모만 SubagentStop으로 자식 타이머를 정리하고 변수는 유지', { timeout: 15_000 }, async t => {
    const server = await _connect(t, 'chrome-io');
    await server.open('sender');
    await server.open('worker');
    const child = code => server.call('worker', 'js', { code }, {
        threadId: 'child',
        'x-codex-turn-metadata': { thread_id: 'child', turn_id: 'child-turn', parent_thread_id: 'parent' },
    });
    const stop = sender => server.call('sender', 'turn_ended', {
        session_id: 'child', turn_id: 'child-turn', hook_event_name: 'SubagentStop',
    }, { threadId: sender });
    const stopped = 'let snapshot = ticks; await new Promise(r => setTimeout(r, 40)); nodeRepl.write(ticks === snapshot)';
    await child('let ticks = 0; setInterval(() => ++ticks, 5)');
    assert.deepEqual((await stop('unrelated')).content, []);
    assert.equal((await child(stopped)).content[0].text, 'false');
    assert.deepEqual((await stop('parent')).content, []);
    assert.equal((await child(stopped)).content[0].text, 'true');
    await server.shutdown();
});

for (const project of ['chrome-io', 'computer-io']) {
    test(`${project}: 최신 버전 조회 후 같은 연결에서 이전 버전 초기화와 도구 조회`, { timeout: 15_000 }, async t => {
        const server = await _connect(t, project);
        const protocolVersion = '2025-11-25';
        const initialized = await server.rpc('initialize', {
            protocolVersion, capabilities: {}, clientInfo: { name: 'io-test', version: '1' },
        });
        assert.equal(initialized.protocolVersion, protocolVersion);
        server.send({ method: 'notifications/initialized' });
        const { tools } = await server.rpc('tools/list', {});
        if (project === 'chrome-io') {
            assert.deepEqual(initialized.capabilities.extensions['openai/mentions'], {
                searchTool: 'search_tabs', searchHint: 'Open Chrome tabs',
            });
        }
        const expected = project === 'chrome-io' ? ['js', 'js_reset', 'search_tabs', 'turn_ended'] : ['js', 'js_reset'];
        assert.deepEqual(tools.map(tool => tool.name).sort(), expected);
        await server.shutdown();
    });

    test(`${project}: 같은 스레드의 연결별 상태 격리, 실행 중 해제와 서버 종료`, { timeout: 20_000 }, async t => {
        const server = await _connect(t, project);
        const js = (lease, code) => server.call(lease, 'js', { code });
        const read = async (lease, code, expected) => {
            const result = await js(lease, code);
            assert.deepEqual(result.content, [{ type: 'text', text: expected }]);
        };
        await server.open('a');
        await server.open('b');
        await read('a', 'let marker = 1; nodeRepl.write(marker)', '1');
        await read('b', 'nodeRepl.write(typeof marker)', 'undefined');
        await read('b', 'let marker = 2; nodeRepl.write(marker)', '2');

        const running = js('a', 'await new Promise(() => {})');
        await read('b', 'nodeRepl.write(marker)', '2');
        await server.release('a');
        const interrupted = await running;
        assert.equal(interrupted.isError, true);
        assert.match(interrupted.content[0].text, /shut down/i);
        const stale = await js('a', 'nodeRepl.write(3)');
        assert.equal(stale.isError, true);
        assert.match(stale.content[0].text, /released connection lease/i);
        await read('b', 'nodeRepl.write(marker)', '2');

        await server.open('a');
        await read('a', 'nodeRepl.write(typeof marker)', 'undefined');
        await server.shutdown();
    });
}
