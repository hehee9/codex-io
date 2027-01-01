/** @description Chrome IO 탭 중계의 대상 연결과 요청 수명 테스트 */
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

test('Codex 대상 연결, 탭 응답, 재연결과 프로세스 종료', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'chrome-tabs-test-'));
    const original = {
        argv: process.argv,
        kill: process.kill,
        exit: process.exit,
        WebSocket: globalThis.WebSocket,
        fetch: globalThis.fetch,
        setTimeout: globalThis.setTimeout,
    };
    const sockets = [];
    const timers = [];
    const state = { running: true, exitCode: undefined, lists: 0, closedWires: 0 };
    const targets = [
        { id: 'codex', type: 'page', url: 'app://-/index.html', webSocketDebuggerUrl: 'ws://codex' },
        { id: 'other', type: 'page', url: 'app://other/index.html', webSocketDebuggerUrl: 'ws://other' },
        { id: 'worker', type: 'worker', url: 'app://-/index.html', webSocketDebuggerUrl: 'ws://worker' },
    ];
    class FakeSocket {
        static OPEN = 1;

        constructor(url) {
            this.url = url;
            this.readyState = 1;
            this.listeners = {};
            this.sent = [];
            sockets.push(this);
        }
        addEventListener(name, callback) {
            this.listeners[name] = callback;
        }
        send(value) {
            this.sent.push(JSON.parse(value));
        }
        close() {
            this.readyState = 3;
            this.listeners.close();
        }
        emit(name, value = {}) {
            this.listeners[name](value);
        }
    }
    try {
        await mkdir(join(directory, 'io-live'));
        await mkdir(join(directory, 'chrome-io', 'dist'), { recursive: true });
        await writeFile(join(directory, 'package.json'), '{"type":"module"}');
        await copyFile(new URL('../chrome-tabs.mjs', import.meta.url), join(directory, 'io-live', 'chrome-tabs.mjs'));
        await copyFile(new URL('../../chrome-io/dist/mention-tabs.js', import.meta.url), join(directory, 'chrome-io', 'dist', 'mention-tabs.js'));
        await writeFile(join(directory, 'io-live', 'chrome-mentions.mjs'),
            'export function installChromeMentions(binding, filter, uri) { window.binding = binding; window.filter = filter; window.uri = uri; }');
        await writeFile(join(directory, 'chrome-io', 'dist', 'wire.js'), `
            export async function discover() { return ['profile']; }
            export async function connect() {
                return {
                    async call() {
                        globalThis.chromeTabsTestState.lists++;
                        return [
                            { id: 4, title: 'A', url: 'https://example.com', lastAccessed: 5 },
                            { id: 5, url: 'chrome://settings' },
                            { id: 6, title: 'Missing URL' },
                            { id: 7, title: 'Recent', url: 'https://recent.example', lastAccessed: 10 },
                        ];
                    },
                    close() { globalThis.chromeTabsTestState.closedWires++; },
                };
            }
        `);
        globalThis.chromeTabsTestState = state;
        process.argv = ['node', 'script', '9222', '42'];
        process.kill = () => {
            if (!state.running) {
                const error = new Error();
                error.code = 'ESRCH';
                throw error;
            }
        };
        process.exit = (code) => { state.exitCode = code; };
        globalThis.WebSocket = FakeSocket;
        globalThis.fetch = async () => ({ ok: true, json: async () => targets });
        globalThis.setTimeout = (callback) => { timers.push(callback); };

        const { filterMentionTabs, tabMentionUri } = await import(pathToFileURL(join(directory, 'chrome-io', 'dist', 'mention-tabs.js')).href);
        await import(pathToFileURL(join(directory, 'io-live', 'chrome-tabs.mjs')).href);
        await new Promise(setImmediate);
        assert.equal(sockets.length, 1);
        sockets[0].emit('open');
        assert.deepEqual(sockets[0].sent.map((command) => command.method), [
            'Page.enable', 'Runtime.enable', 'Runtime.addBinding', 'Page.addScriptToEvaluateOnNewDocument', 'Runtime.evaluate',
        ]);
        assert.deepEqual(sockets[0].sent.map((command) => command.id), [1, 2, 3, 4, 5]);
        assert.match(sockets[0].sent[3].params.source, /location\.origin === "app:\/\/-" && window === window\.top/);
        assert.ok(sockets[0].sent[3].params.source.includes(filterMentionTabs.toString()));
        assert.ok(sockets[0].sent[3].params.source.includes(tabMentionUri.toString()));
        const window = {};
        window.top = window;
        runInNewContext(sockets[0].sent[3].params.source, { location: { origin: 'app://-' }, window, URLSearchParams });
        assert.equal(window.binding, '__codexChromeIOTabsSignal');
        const requestId = '01234567-89ab-cdef-0123-456789abcdef';
        sockets[0].emit('message', { data: JSON.stringify({
            method: 'Runtime.bindingCalled',
            params: { name: '__codexChromeIOTabsSignal', payload: requestId },
        }) });
        await new Promise(setImmediate);
        assert.equal(state.lists, 1);
        assert.equal(state.closedWires, 1);
        const expected = {
            requestId,
            tabs: [
                { browserId: 'profile', tabId: '7', title: 'Recent', url: 'https://recent.example', lastAccessed: 10 },
                { browserId: 'profile', tabId: '4', title: 'A', url: 'https://example.com', lastAccessed: 5 },
            ],
        };
        assert.ok(sockets[0].sent[5].params.expression.includes(JSON.stringify(expected)));
        const extraTabs = [
            ...expected.tabs,
            { browserId: 'profile', tabId: '8', title: 'Another', url: 'https://other.example', lastAccessed: 2 },
            { browserId: 'profile', tabId: '9', title: 'Fourth', url: 'https://fourth.example', lastAccessed: 1 },
        ];
        assert.deepEqual(filterMentionTabs(extraTabs, '  '), extraTabs.slice(0, 3));
        assert.deepEqual(filterMentionTabs(extraTabs, 'ReCeNt EXAMPLE'), [extraTabs[0]]);
        assert.deepEqual(filterMentionTabs(extraTabs, 'example'), extraTabs);
        assert.deepEqual(Array.from(window.filter(extraTabs, 'recent EXAMPLE')), [extraTabs[0]]);
        const specialTab = { browserId: 'profile +', tabId: '42', title: '한글 & title', url: 'https://example.com/?a=1&b=2', lastAccessed: 0 };
        assert.equal(tabMentionUri(specialTab), 'plugin://chrome-io@chrome-io-local?mention=tab-v1&browserId=profile+%2B&tabId=42&title=%ED%95%9C%EA%B8%80+%26+title&url=https%3A%2F%2Fexample.com%2F%3Fa%3D1%26b%3D2');
        assert.equal(window.uri(specialTab), tabMentionUri(specialTab));
        sockets[0].close();
        timers.shift()();
        await new Promise(setImmediate);
        assert.equal(sockets.length, 2);
        state.running = false;
        timers.shift()();
        await new Promise(setImmediate);
        assert.equal(sockets[1].readyState, 3);
        assert.equal(state.exitCode, 0);
    } finally {
        process.argv = original.argv;
        process.kill = original.kill;
        process.exit = original.exit;
        globalThis.WebSocket = original.WebSocket;
        globalThis.fetch = original.fetch;
        globalThis.setTimeout = original.setTimeout;
        delete globalThis.chromeTabsTestState;
        await rm(directory, { recursive: true, force: true });
    }
});
