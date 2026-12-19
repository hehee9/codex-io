/** @description 격리된 동반 파이프 기반 화면 감시 통합 테스트 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const threadId = 'test-thread';
const turnId = 'test-turn';
const active = { id: turnId, status: 'inProgress' };
const baseline = 'data:image/png;base64,AA==';
const changed = 'data:image/png;base64,AQ==';
const verify = {
    method: 'io/active',
    params: { threadId, turnId },
};


/** @description 테스트별 감시 모듈 사본과 전용 동반 파이프 준비 */
async function _fixture(t, { missingPipe = false, descriptor = 'live' } = {}) {
    const root = await mkdtemp(join(tmpdir(), 'io-live-'));
    const modules = join(root, 'io-live');
    const pipePath = `\\\\.\\pipe\\codex-companion-${process.pid}-${randomUUID()}`;
    const controller = new AbortController();
    const server = createServer();
    const requests = [];
    let socket;
    t.after(async () => {
        controller.abort();
        socket?.destroy();
        if (server.listening) server.close();
        await rm(root, { recursive: true });
    });
    await mkdir(modules);
    if (descriptor === 'live') {
        await mkdir(join(modules, '.state'));
        await writeFile(join(modules, '.state', 'live.json'), JSON.stringify({ pid: process.pid, pipePath, ioLive: 1 }));
    }
    for (const file of ['watch.mjs', 'bridge.mjs']) {
        await copyFile(new URL(`../${file}`, import.meta.url), join(modules, file));
    }
    const { startWatch } = await import(pathToFileURL(join(modules, 'watch.mjs')));
    const { connectTurn, lookupTransition } = await import(pathToFileURL(join(modules, 'bridge.mjs')));
    const fixture = {
        controller, requests, turn: active, afterActive: [],
        lookup: () => lookupTransition(threadId, turnId),
        connect: args => connectTurn({
            threadId, turnId, namespace: 'chrome_io', signal: controller.signal, ...args,
        }),
        start: (args = {}) => startWatch({
            threadId, turnId, namespace: 'computer_io', label: '화면', signal: controller.signal,
            capture: async () => baseline, options: { interval_ms: 1 }, ...args,
        }),
        send: (...messages) => socket.write(messages.map(message => JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n').join('')),
        disconnect: () => socket.end(),
    };
    server.once('connection', client => {
        socket = client;
        fixture.closed = once(client, 'close');
        createInterface({ input: client }).on('line', line => {
            const { id, method, params } = JSON.parse(line);
            requests.push({ method, params });
            if (method === 'io/active') {
                fixture.send({ id, result: fixture.activeResult ?? { active: fixture.turn === active } }, ...fixture.afterActive);
            } else if (method === 'io/observe') {
                if (fixture.onObserve) fixture.onObserve(id);
                else fixture.send({ id, result: { turnId: params.turnId } });
            } else if (method === 'io/transition') {
                fixture.onTransition(id);
            } else {
                assert.fail(method);
            }
        });
    });
    if (!missingPipe) {
        server.listen(pipePath);
        await once(server, 'listening');
    }
    return fixture;
}


describe('로컬 화면 감시', { timeout: 5000 }, () => {
    for (const mode of ['no descriptor', 'no metadata']) {
        test(`${mode}: 중복 제외 및 최대 프레임에서 대기 해제`, async t => {
            const pipe = await _fixture(t, { descriptor: 'none' });
            const frames = [baseline, baseline, changed, changed, baseline];
            const delivered = [];
            const handle = await pipe.start({
                ...(mode === 'no metadata' ? { threadId: undefined, turnId: undefined } : {}),
                capture: async () => frames.shift(),
                onFrame: (label, dataUrl) => delivered.push({ label, dataUrl }),
                options: { interval_ms: 1, max_frames: 2 },
            });
            assert.deepEqual(await handle.wait(), { running: true, sent: 1, delivery: 'local' });
            while (handle.status().running) await new Promise(resolve => setTimeout(resolve, 1));
            assert.deepEqual(handle.status(), { running: false, sent: 2, delivery: 'local', reason: 'max_frames' });
            assert.deepEqual(delivered.map(frame => frame.dataUrl), [changed, baseline]);
            for (const [index, frame] of delivered.entries()) {
                const timestamp = frame.label.split(' ').at(-1);
                assert.equal(frame.label, `화면 #${index + 1} ${new Date(timestamp).toISOString()}`);
            }
            assert.equal(frames.length, 0);
            assert.deepEqual(pipe.requests, []);
        });
    }

    for (const reason of ['stopped', 'timeout', 'aborted']) {
        test(`로컬 감시 ${reason} 시 첫 전송 대기 해제`, async t => {
            const pipe = await _fixture(t, { descriptor: 'none' });
            const delivered = [];
            const handle = await pipe.start({ onFrame: (...frame) => delivered.push(frame), options: { duration_ms: 20 } });
            const waiting = handle.wait();
            if (reason === 'stopped') handle.stop();
            if (reason === 'aborted') pipe.controller.abort();
            assert.deepEqual(await waiting, { running: false, sent: 0, delivery: 'local', reason });
            assert.deepEqual(delivered, []);
        });
    }

    test('빈 턴 식별자나 일부만 제공된 식별자는 로컬 콜백이 있어도 거부', async t => {
        const pipe = await _fixture(t, { descriptor: 'none' });
        for (const ids of [{ threadId: '', turnId }, { threadId, turnId: ' ' }, { threadId, turnId: undefined }]) {
            await assert.rejects(pipe.start({ ...ids, onFrame() {} }), /non-empty strings/);
        }
    });

    test('새 명시적 기술자에서 라이브 연결과 턴 전환을 사용', async t => {
        const pipe = await _fixture(t);
        const frames = [baseline, changed, baseline];
        const turns = [];
        const local = [];
        pipe.onObserve = id => {
            pipe.send(moving, completed, started, moved, { id, result: { turnId: next } });
            pipe.onObserve = nextId => pipe.send({ id: nextId, result: { turnId: next } });
        };
        const handle = await pipe.start({
            capture: async () => frames.shift(), onFrame: (...frame) => local.push(frame),
            onTurn: id => turns.push(id), options: { interval_ms: 1, max_frames: 2 },
        });
        await pipe.closed;
        assert.deepEqual(handle.status(), { running: false, sent: 2, reason: 'max_frames' });
        assert.deepEqual(turns, [next]);
        assert.deepEqual(local, []);
        assert.deepEqual(pipe.requests.map(request => request.method), ['io/active', 'io/observe', 'io/observe']);
    });

    test('연결된 호스트에서 알려진 턴이 유효하지 않으면 로컬로 전환하지 않음', async t => {
        const inactive = await _fixture(t);
        inactive.turn = null;
        const local = t.mock.fn();
        await assert.rejects(inactive.start({ onFrame: local }), /turn_ended|no longer in progress/);
        assert.equal(local.mock.callCount(), 0);
    });

    test('파이프가 없는 호스트는 로컬로 전달', async t => {
        const missing = await _fixture(t, { missingPipe: true });
        const local = t.mock.fn();
        const frames = [baseline, changed];
        const handle = await missing.start({ capture: async () => frames.shift(), onFrame: local, options: { interval_ms: 1, max_frames: 1 } });
        assert.deepEqual(await handle.wait(), { running: false, sent: 1, delivery: 'local', reason: 'max_frames' });
        assert.equal(local.mock.callCount(), 1);
    });

    test('관련 없는 호스트는 로컬로 전달', async t => {
        const pipe = await _fixture(t);
        pipe.activeResult = { active: false, unrelated: true };
        const local = t.mock.fn();
        const frames = [baseline, changed];
        const handle = await pipe.start({ capture: async () => frames.shift(), onFrame: local, options: { interval_ms: 1, max_frames: 1 } });
        assert.deepEqual(await handle.wait(), { running: false, sent: 1, delivery: 'local', reason: 'max_frames' });
        assert.equal(local.mock.callCount(), 1);
        assert.deepEqual(pipe.requests, [verify]);
    });
});


describe('화면 감시와 동반 파이프', { timeout: 5000 }, () => {
    for (const allowLocal of [false, true]) {
        test(`관련 없는 호스트 처리: allowLocal=${allowLocal}`, async t => {
            const pipe = await _fixture(t);
            pipe.activeResult = { active: false, unrelated: true };
            const onEnd = t.mock.fn();
            if (allowLocal) assert.equal(await pipe.connect({ allowLocal, onEnd }), null);
            else await assert.rejects(pipe.connect({ allowLocal, onEnd }), /unrelated/);
            assert.deepEqual(pipe.requests, [verify]);
            assert.equal(onEnd.mock.callCount(), 0);
            await pipe.closed;
        });
    }

    test('없는 동반 파이프에서 시작 거부', async t => {
        const pipe = await _fixture(t, { missingPipe: true });
        await assert.rejects(pipe.start());
    });

    for (const namespace of ['computer_io', 'chrome_io']) {
        test(`${namespace}: 중복 제외, 첫 전송 확인 대기, 도구 이미지 형식과 한도 종료`, async t => {
            const pipe = await _fixture(t);
            const frames = [baseline, baseline, changed, changed, baseline];
            const first = Promise.withResolvers();
            pipe.onObserve = first.resolve;
            const handle = await pipe.start({
                namespace, capture: async () => frames.shift(), options: { interval_ms: 1, max_frames: 2 },
            });
            let resolved = false;
            const waiting = handle.wait().then(status => {
                resolved = true;
                return status;
            });
            const id = await first.promise;
            assert.equal(resolved, false);
            assert.deepEqual(handle.status(), { running: true, sent: 0 });
            pipe.onObserve = undefined;
            pipe.send({ id, result: { turnId } });
            assert.deepEqual(await waiting, { running: true, sent: 1 });
            await pipe.closed;
            assert.deepEqual(handle.status(), { running: false, sent: 2, reason: 'max_frames' });
            assert.equal(frames.length, 0);
            assert.equal(pipe.requests.length, 3);
            assert.deepEqual(pipe.requests[0], verify);
            for (const [index, image] of [changed, baseline].entries()) {
                const injection = pipe.requests[index + 1];
                const text = injection.params.label;
                const timestamp = text.split(' ').at(-1);
                assert.equal(text, `화면 #${index + 1} ${new Date(timestamp).toISOString()}`);
                assert.deepEqual(injection, {
                    method: 'io/observe',
                    params: { threadId, turnId, namespace, label: text, dataUrl: image },
                });
            }
        });
    }

    for (const [method, id] of [['turn/completed', turnId], ['turn/started', 'next'], ['thread/closed']]) {
        test(`무관한 알림 무시 후 대상 종료: ${method}`, async t => {
            const pipe = await _fixture(t);
            let frame = baseline;
            const handle = await pipe.start({ capture: async () => frame });
            pipe.send({ method, params: { threadId: 'other', turn: { id } } });
            pipe.send({ method: 'turn/completed', params: { threadId, turn: { id: 'previous' } } });
            pipe.send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
            frame = changed;
            assert.deepEqual(await handle.wait(), { running: true, sent: 1 });
            pipe.send({ method, params: id ? { threadId, turn: { id } } : { threadId } });
            await pipe.closed;
            assert.deepEqual(handle.status(), { running: false, sent: 1, reason: 'turn_ended' });
        });
    }

    test('캡처 도중 취소하면 늦게 도착한 화면 무시', async t => {
        const pipe = await _fixture(t);
        const pending = Promise.withResolvers();
        const capturing = Promise.withResolvers();
        let initial = true;
        const handle = await pipe.start({ capture: async signal => {
            if (initial) {
                initial = false;
                return baseline;
            }
            capturing.resolve(signal);
            return pending.promise;
        } });
        const waiting = handle.wait();
        const signal = await capturing.promise;
        pipe.controller.abort();
        assert.equal(signal.aborted, true);
        pending.resolve(changed);
        assert.deepEqual(await waiting, { running: false, sent: 0, reason: 'aborted' });
        await pipe.closed;
        assert.deepEqual(pipe.requests, [verify]);
    });

    test('이벤트 대기는 기준 캡처 직후 시작하고 프레임 한도에서 종료', async t => {
        const pipe = await _fixture(t);
        const calls = [];
        const callWaiters = [];
        const waitForCalls = count => calls.length >= count
            ? Promise.resolve()
            : new Promise(resolve => callWaiters.push({ count, resolve }));
        const waitForChange = signal => {
            const event = Promise.withResolvers();
            const onAbort = () => event.reject(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
            calls.push({ ...event, signal });
            for (const waiter of callWaiters.splice(0)) {
                if (calls.length >= waiter.count) waiter.resolve();
                else callWaiters.push(waiter);
            }
            return event.promise.finally(() => signal.removeEventListener('abort', onAbort));
        };
        const injected = Promise.withResolvers();
        pipe.onObserve = injected.resolve;
        const handle = await pipe.start({
            waitForChange, options: { interval_ms: 20, max_frames: 1 },
        });
        assert.equal(calls.length, 1);
        const waiting = handle.wait();
        calls[0].resolve(baseline);
        await waitForCalls(2);
        assert.deepEqual(pipe.requests, [verify]);
        calls[1].resolve(changed);
        const id = await injected.promise;
        assert.equal(calls.length, 2);
        pipe.onObserve = undefined;
        pipe.send({ id, result: { turnId } });
        assert.deepEqual(await waiting, { running: false, sent: 1, reason: 'max_frames' });
        assert.equal(calls[0].signal.aborted, true);
        await pipe.closed;
        assert.equal(pipe.requests.length, 2);
    });

    test('이벤트 간격은 전송 사이에만 남은 시간만 적용', async t => {
        const pipe = await _fixture(t);
        const calls = [];
        const callWaiters = [];
        const waitForCalls = count => calls.length >= count
            ? Promise.resolve()
            : new Promise(resolve => callWaiters.push({ count, resolve }));
        const waitForChange = signal => {
            const event = Promise.withResolvers();
            const onAbort = () => event.reject(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
            calls.push({ ...event, signal, calledAt: performance.now() });
            for (const waiter of callWaiters.splice(0)) {
                if (calls.length >= waiter.count) waiter.resolve();
                else callWaiters.push(waiter);
            }
            return event.promise.finally(() => signal.removeEventListener('abort', onAbort));
        };
        const injections = [Promise.withResolvers(), Promise.withResolvers()];
        let injectionIndex = 0;
        pipe.onObserve = id => injections[injectionIndex++].resolve({ id, calledAt: performance.now() });
        const handle = await pipe.start({
            waitForChange, options: { interval_ms: 120, max_frames: 3 },
        });
        calls[0].resolve(changed);
        const firstInjection = await injections[0].promise;
        pipe.send({ id: firstInjection.id, result: { turnId } });
        await waitForCalls(2);
        assert.ok(calls[1].calledAt - firstInjection.calledAt >= 100);

        calls[1].resolve(baseline);
        const secondInjection = await injections[1].promise;
        await new Promise(resolve => setTimeout(resolve, 200));
        const acknowledgedAt = performance.now();
        pipe.send({ id: secondInjection.id, result: { turnId } });
        await waitForCalls(3);
        assert.ok(calls[2].calledAt - acknowledgedAt < 100);
        handle.stop();
        await pipe.closed;
    });

    for (const reason of ['aborted', 'timeout']) {
        test(`이벤트 대기 중 ${reason === 'aborted' ? '외부 취소' : '시간 제한'} 시 대기 해제`, async t => {
            const pipe = await _fixture(t);
            const waitingSignal = Promise.withResolvers();
            const handle = await pipe.start({
                waitForChange: signal => {
                    waitingSignal.resolve(signal);
                    return new Promise((_, reject) => {
                        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                    });
                },
                options: { duration_ms: reason === 'timeout' ? 20 : 1000 },
            });
            const signal = await waitingSignal.promise;
            if (reason === 'aborted') pipe.controller.abort();
            assert.deepEqual(await handle.wait(), { running: false, sent: 0, reason });
            assert.equal(signal.aborted, true);
            await pipe.closed;
            assert.deepEqual(pipe.requests, [verify]);
        });
    }

    test('전송 응답 전 연결 종료 시 대기 해제 및 실패 보고', async t => {
        const pipe = await _fixture(t);
        pipe.onObserve = pipe.disconnect;
        let frame = baseline;
        const handle = await pipe.start({ capture: async () => frame });
        frame = changed;
        const status = await handle.wait();
        assert.equal(status.reason, 'disconnected');
        assert.equal(status.running, false);
        assert.equal(status.sent, 0);
        assert.match(status.error, /Companion pipe connection was lost/);
    });

    for (const reason of ['stopped', 'timeout']) {
        test(`화면 변경 없이 종료해도 대기 해제 및 종료 상태 유지: ${reason}`, async t => {
            const pipe = await _fixture(t);
            const handle = await pipe.start({ options: { duration_ms: 20 } });
            const waiting = handle.wait();
            if (reason === 'stopped') handle.stop();
            const expected = { running: false, sent: 0, reason };
            assert.deepEqual(await waiting, expected);
            handle.stop();
            assert.deepEqual(await handle.wait(), expected);
            await pipe.closed;
            assert.deepEqual(pipe.requests, [verify]);
        });
    }
});

test('max_frames가 1이면 첫 프레임 대기가 최종 종료 상태로 해제', async t => {
    const pipe = await _fixture(t);
    const first = Promise.withResolvers();
    pipe.onObserve = first.resolve;
    const frames = [baseline, changed];
    const handle = await pipe.start({
        capture: async () => frames.shift(), options: { interval_ms: 1, max_frames: 1 },
    });
    const waiting = handle.wait();
    const id = await first.promise;
    pipe.onObserve = undefined;
    pipe.send({ id, result: { turnId } });
    assert.deepEqual(await waiting, { running: false, sent: 1, reason: 'max_frames' });
    await pipe.closed;
    assert.deepEqual(handle.status(), { running: false, sent: 1, reason: 'max_frames' });
});


const next = 'next-turn';
const checkActive = { method: 'io/active', params: { threadId, turnId } };
const moving = { method: 'io/moving', params: { threadId, turnId } };
const completed = { method: 'turn/completed', params: { threadId, turn: { id: turnId } } };
const started = { method: 'turn/started', params: { threadId, turn: { id: next } } };
const moved = { method: 'io/moved', params: { threadId, turnId, nextTurnId: next } };
const cancelled = { method: 'io/moved', params: { threadId, turnId, nextTurnId: null } };

describe('자동 재시작과 감시 연결', { timeout: 5000 }, () => {
    test('비활성 턴에서 캡처 시작 거부', async t => {
        const pipe = await _fixture(t);
        pipe.turn = null;
        const capture = t.mock.fn();
        await assert.rejects(pipe.start({ capture }), /turn_ended|no longer in progress/);
        assert.equal(capture.mock.callCount(), 0);
        assert.deepEqual(pipe.requests, [checkActive]);
    });

    test('전환을 일으킨 전송과 이후 수동 주입 모두 확인 후에만 집계', async t => {
        const pipe = await _fixture(t);
        const frames = [baseline, changed, baseline];
        const turns = [];
        const first = Promise.withResolvers();
        pipe.onObserve = id => {
            pipe.send(moving, completed, started, moved);
            first.resolve(id);
        };
        const handle = await pipe.start({
            capture: async () => frames.shift(), onTurn: id => turns.push(id),
            options: { interval_ms: 1, max_frames: 2 },
        });
        const id = await first.promise;
        assert.deepEqual(handle.status(), { running: true, sent: 0 });
        pipe.onObserve = id => {
            assert.deepEqual(turns, [next]);
            pipe.send({ id, result: { turnId: next } });
        };
        pipe.send({ id, result: { turnId: next } });
        await pipe.closed;
        assert.deepEqual(handle.status(), { running: false, sent: 2, reason: 'max_frames' });
        assert.deepEqual(turns, [next]);
        assert.deepEqual(pipe.requests[0], checkActive);
        for (const [index, dataUrl] of [changed, baseline].entries()) {
            const request = pipe.requests[index + 1];
            const label = request.params.label;
            assert.equal(label, `화면 #${index + 1} ${new Date(label.split(' ').at(-1)).toISOString()}`);
            assert.deepEqual(request, {
                method: 'io/observe',
                params: { threadId, turnId: index === 0 ? turnId : next, namespace: 'computer_io', label, dataUrl },
            });
        }
        assert.equal(pipe.requests.length, 3);
    });

    test('다른 IO가 시작한 전환 중에는 전송 보류 후 확인된 후속 턴으로 전달', async t => {
        const pipe = await _fixture(t);
        pipe.afterActive = [moving, completed, started];
        const turns = [];
        const ended = Promise.withResolvers();
        const transport = await pipe.connect({ onTurn: id => turns.push(id), onEnd: ended.resolve });
        pipe.onObserve = id => {
            assert.deepEqual(turns, [next]);
            pipe.send({ id, result: { turnId: next } });
        };
        const sending = transport.send('탭', changed);
        pipe.send(
            { method: 'io/moved', params: { threadId: 'other', turnId, nextTurnId: 'unrelated' } },
            { method: 'io/moved', params: { threadId, turnId: 'other', nextTurnId: 'unrelated' } },
            moved, completed, started,
        );
        await sending;
        assert.deepEqual(pipe.requests, [checkActive, {
            method: 'io/observe', params: { threadId, turnId: next, namespace: 'chrome_io', label: '탭', dataUrl: changed },
        }]);
        pipe.send({ method: 'turn/completed', params: { threadId, turn: { id: next } } });
        assert.equal(await ended.promise, undefined);
        await pipe.closed;
    });

    for (const [reason, messages] of [
        ['재시작 취소', [cancelled]],
        ['다른 턴이 선점', [started, { method: 'io/moved', params: { threadId, turnId, nextTurnId: 'different' } }]],
        ['스레드 종료', [{ method: 'thread/closed', params: { threadId } }]],
    ]) {
        test(`${reason} 시 보류한 전송 취소`, async t => {
            const pipe = await _fixture(t);
            pipe.afterActive = [moving, completed];
            const ended = Promise.withResolvers();
            const transport = await pipe.connect({ onTurn: assert.fail, onEnd: ended.resolve });
            const sending = transport.send('탭', changed);
            pipe.send(...messages);
            await assert.rejects(sending, /closed/);
            assert.equal(await ended.promise, undefined);
            assert.deepEqual(pipe.requests, [checkActive]);
        });
    }

    test('전송하지 않는 감시도 전환 시간 초과 시 종료', async t => {
        const pipe = await _fixture(t);
        pipe.afterActive = [moving, completed];
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const ended = Promise.withResolvers();
        await pipe.connect({ onEnd: ended.resolve });
        t.mock.timers.tick(10_000);
        assert.match((await ended.promise).message, /Turn transition timed out/);
        await pipe.closed;
    });

    test('전환 도중 직접 종료하면 대기 해제, 후속 턴 통지 없음', async t => {
        const pipe = await _fixture(t);
        pipe.afterActive = [moving, completed];
        const transport = await pipe.connect({ onTurn: assert.fail, onEnd: assert.fail });
        const sending = transport.send('탭', changed);
        transport.close();
        await assert.rejects(sending, /closed/);
        await pipe.closed;
        assert.deepEqual(pipe.requests, [checkActive]);
    });

    test('관찰 요청 거절 시 프레임 미집계 및 감시 종료', async t => {
        const pipe = await _fixture(t);
        pipe.onObserve = id => pipe.send({ id, error: { code: -32000, message: 'stale' } });
        const frames = [baseline, changed];
        const onFrame = t.mock.fn();
        const handle = await pipe.start({ capture: async () => frames.shift(), onFrame });
        assert.deepEqual(await handle.wait(), { running: false, sent: 0, reason: 'send_error', error: '-32000: stale' });
        assert.equal(onFrame.mock.callCount(), 0);
        await pipe.closed;
    });

    test('다른 턴의 전환 알림은 수동 중단을 보류하지 않음', async t => {
        const pipe = await _fixture(t);
        const handle = await pipe.start();
        pipe.send({ method: 'io/moving', params: { threadId, turnId: 'other' } }, completed);
        assert.deepEqual(await handle.wait(), { running: false, sent: 0, reason: 'turn_ended' });
    });
});


describe('Chrome 중단 훅의 턴 전환 조회', { timeout: 5000 }, () => {
    test('기술자나 파이프가 없으면 전환 없음으로 처리', async t => {
        const absent = await _fixture(t, { descriptor: 'none' });
        assert.equal(await absent.lookup(), null);
        assert.deepEqual(absent.requests, []);
        const missing = await _fixture(t, { missingPipe: true });
        assert.equal(await missing.lookup(), null);
    });

    for (const nextTurnId of [null, next]) {
        test(`전환이 대기 중이 아니면 즉시 조회 종료: ${nextTurnId}`, async t => {
            const pipe = await _fixture(t);
            pipe.onTransition = id => pipe.send({ id, result: { pending: false, nextTurnId } });
            const transition = await pipe.lookup();
            if (nextTurnId === null) assert.equal(transition, null);
            else assert.equal(await transition.successor, nextTurnId);
            assert.deepEqual(pipe.requests, [{ method: 'io/transition', params: { threadId, turnId } }]);
            await pipe.closed;
        });
    }

    for (const outcome of ['확정', '취소', '연결 끊김', '시간 초과']) {
        test(`조회 후 별도 대기 중 ${outcome}`, async t => {
            const pipe = await _fixture(t);
            if (outcome === '시간 초과') t.mock.timers.enable({ apis: ['setTimeout'] });
            pipe.onTransition = id => pipe.send({ id, result: { pending: true, nextTurnId: null } });
            const transition = await pipe.lookup();
            if (outcome === '연결 끊김') pipe.disconnect();
            else if (outcome === '시간 초과') t.mock.timers.tick(10_000);
            else pipe.send(
                { method: 'io/moved', params: { threadId, turnId: 'other', nextTurnId: 'unrelated' } },
                outcome === '확정' ? moved : cancelled,
            );
            assert.equal(await transition.successor, outcome === '확정' ? next : null);
            await pipe.closed;
        });
    }

    test('응답과 확정 알림이 함께 도착해도 후속 턴 보존', async t => {
        const pipe = await _fixture(t);
        pipe.onTransition = id => pipe.send({ id, result: { pending: true, nextTurnId: null } }, moved);
        const transition = await pipe.lookup();
        assert.equal(await transition.successor, next);
        await pipe.closed;
    });
});
