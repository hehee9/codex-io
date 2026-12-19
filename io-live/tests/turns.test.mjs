/** @description 순정 앱 서버 메시지를 사용한 관찰 턴 전환 검증 */
import assert from 'node:assert/strict';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { LiveTurns } from '../turns.mjs';

const target = { threadId: 'root', turnId: 'old' };
const next = { threadId: 'root', turnId: 'next' };
const computer = { ...target, namespace: 'computer_io', label: 'Screen #1', dataUrl: 'data:image/png;base64,AA==' };
const chrome = { ...target, namespace: 'chrome_io', label: 'Tab #1', dataUrl: 'data:image/webp;base64,AQ==' };
const temp = await mkdtemp(join(tmpdir(), 'codex-io-turns-'));
const rollout = join(temp, 'rollout.jsonl');
const startRecord = turnId => ({ type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } });
await writeFile(rollout, `${JSON.stringify(startRecord('old'))}\n`);
after(async () => { await unlink(rollout); await rmdir(temp); });
const read = { thread: { id: 'root', path: rollout, canAcceptDirectInput: true, status: { type: 'active', activeFlags: [] } } };
const steering = { threadId: 'root', expectedTurnId: 'old', input: [{ type: 'text', text: 'New input' }], clientUserMessageId: 'user-message' };

/** @description 요청 응답과 시작 및 종료 이벤트 순서를 직접 제어하는 앱 서버 연결 */
function _fixture(t) {
    const traffic = [];
    const calls = [];
    const events = [];
    let wake = Promise.withResolvers();
    const coordinator = new LiveTurns({
        request(method, params, timeoutMs) {
            assert.ok(timeoutMs > 0 && timeoutMs <= 9_000);
            const response = Promise.withResolvers();
            calls.push({ method, params, ...response });
            traffic.push(method);
            wake.resolve(calls.at(-1));
            wake = Promise.withResolvers();
            return response.promise;
        },
        broadcast(method, params) {
            events.push({ method, params });
            traffic.push(method);
        },
    });
    t.after(() => coordinator.reset());
    const server = message => coordinator.observeServer(message);
    const event = (method, params) => server({ method, params });
    const client = (method, params, id = method) => coordinator.observeClient({ id, method, params });
    const start = ({ threadId, turnId } = target) => event('turn/started', { threadId, turn: { id: turnId, status: 'inProgress' } });
    const end = (status = 'interrupted', { threadId, turnId } = target) => event('turn/completed', { threadId, turn: { id: turnId, status } });
    const item = (method, type, id = type, thread = target, extra = {}) => event(method, { ...thread, item: { type, id, ...extra } });
    const think = (thread = target) => item('item/started', 'reasoning', 'reasoning', thread);
    const observe = (frame = computer) => coordinator.handle('io/observe', frame);
    const active = (thread = target) => coordinator.handle('io/active', thread);
    const transition = (thread = target) => coordinator.handle('io/transition', thread);
    const last = method => {
        assert.equal(calls.at(-1)?.method, method);
        return calls.at(-1);
    };
    const inject = async (frame = computer, turnId = target.turnId) => {
        const pending = observe(frame);
        const request = last('thread/inject_items');
        assert.deepEqual(request.params, {
            threadId: frame.threadId,
            items: [{ type: 'function_call_output', name: 'observation', namespace: frame.namespace,
                output: [{ type: 'input_text', text: frame.label }, { type: 'input_image', image_url: frame.dataUrl }] }],
        });
        request.resolve({});
        assert.deepEqual(await pending, { turnId });
    };
    const readAndInterrupt = async (response = read) => {
        const nextRequest = wake.promise;
        last('thread/read').resolve(response);
        const request = await nextRequest;
        assert.equal(request.method, 'turn/interrupt');
        assert.deepEqual(request.params, target);
    };
    const requestSuccessor = async () => {
        const interrupt = last('turn/interrupt');
        end();
        interrupt.resolve({});
        await _settle();
        return last('turn/start');
    };
    return { coordinator, server, event, client, start, end, item, think, observe, active, transition, traffic,
        calls, events, last, inject, readAndInterrupt, requestSuccessor, nextRequest: () => wake.promise };
}

/** @description 중단 후 우선 처리되는 데스크톱 입력 차례까지 진행 */
async function _settle() {
    await setImmediate();
    await setImmediate();
}

test('unknown threads permit ordinary delivery, but a different turn in a tracked thread is not active', async t => {
    const f = _fixture(t);
    assert.deepEqual(await f.active(), { active: false, unrelated: true });
    assert.deepEqual(await f.transition(), { pending: false, nextTurnId: null, unrelated: true });
    f.start(next);
    assert.deepEqual(await f.active(), { active: false });
    assert.deepEqual(await f.active(next), { active: true });
    await assert.rejects(f.observe(), /no longer in progress/);
    await assert.rejects(f.observe({ ...computer, turnId: 'next', dataUrl: 'https://example.test' }), /Invalid observation/);
    assert.deepEqual(f.calls, []);
});

test('a completed turn is inactive but remains known, while unrelated turn IDs keep local fallback', async t => {
    const f = _fixture(t);
    f.start();
    f.end('completed', { ...target, turnId: 'different' });
    assert.deepEqual(await f.active(), { active: true });

    f.end('completed');
    assert.deepEqual(await f.active(), { active: false });
    assert.deepEqual(await f.transition(), { pending: false, nextTurnId: null });

    const unrelated = { ...target, turnId: 'different' };
    assert.deepEqual(await f.active(unrelated), { active: false, unrelated: true });
    assert.deepEqual(await f.transition(unrelated), { pending: false, nextTurnId: null, unrelated: true });
});

test('a fresh accepted turn becomes active and replaces the prior completed turn identity', async t => {
    const f = _fixture(t);
    f.start();
    f.end('completed');
    f.start(next);
    assert.deepEqual(await f.active(), { active: false });
    assert.deepEqual(await f.active(next), { active: true });

    f.end('completed', next);
    assert.deepEqual(await f.active(next), { active: false });
    assert.deepEqual(await f.active(), { active: false, unrelated: true });
    assert.deepEqual(await f.transition(next), { pending: false, nextTurnId: null });
});

test('thread-end events clear the remembered completed turn', async t => {
    const f = _fixture(t);
    f.start();
    f.end('completed');
    f.event('thread/closed', { threadId: 'root' });
    assert.deepEqual(await f.active(), { active: false, unrelated: true });
});

test('reset clears the remembered completed turn', async t => {
    const f = _fixture(t);
    f.start();
    f.end('completed');
    f.coordinator.reset();
    assert.deepEqual(await f.active(), { active: false, unrelated: true });
});

test('overlapping observations restart once and preserve the two labeled tool outputs and turn options', async t => {
    const f = _fixture(t);
    const options = { serviceTierForTurn: 'default', outputSchema: { type: 'object' }, cyberAccessProgram: 'none' };
    f.client('turn/start', { ...options, threadId: 'root', input: [{ type: 'text', text: 'Original input' }],
        clientUserMessageId: 'original', model: 'sticky', additionalContext: { original: {} } }, 1);
    f.start();
    f.server({ id: 1, result: { turn: { id: 'old' } } });
    f.think();
    const first = f.observe();
    const second = f.observe(chrome);
    await f.readAndInterrupt();
    assert.deepEqual(await f.active(), { active: false });
    assert.deepEqual(await f.transition(), { pending: true, nextTurnId: null });
    assert.deepEqual(f.traffic, ['thread/read', 'io/moving', 'turn/interrupt']);
    f.last('turn/interrupt').resolve({});
    f.end('interrupted', { threadId: 'root', turnId: 'wrong' });
    f.end('interrupted', { threadId: 'elsewhere', turnId: 'old' });
    await _settle();
    assert.equal(f.calls.length, 2);
    f.end();
    await _settle();
    const start = f.last('turn/start');
    const { toolOutput } = start.params;
    assert.deepEqual(start.params, { threadId: 'root', ...options, input: [], toolOutput });
    assert.deepEqual({ ...toolOutput, output: toolOutput.output.slice(1) }, {
        name: 'observation', namespace: 'computer_io', output: [{ type: 'input_image', image_url: computer.dataUrl }],
    });
    assert.match(toolOutput.output[0].text, /user did not stop.*\nScreen #1/);
    start.resolve({ turn: { id: 'next' } });
    await _settle();
    assert.deepEqual(await f.transition(), { pending: true, nextTurnId: null });
    assert.equal(f.calls.length, 3);
    f.start(next);
    assert.deepEqual(await first, { turnId: 'next' });
    assert.deepEqual(f.events, [
        { method: 'io/moving', params: target }, { method: 'io/moved', params: { ...target, nextTurnId: 'next' } },
    ]);
    const inject = f.last('thread/inject_items');
    assert.deepEqual(inject.params, { threadId: 'root', items: [{ type: 'function_call_output', name: 'observation',
        namespace: 'chrome_io', output: [{ type: 'input_text', text: chrome.label }, { type: 'input_image', image_url: chrome.dataUrl }] }] });
    inject.resolve({});
    assert.deepEqual(await second, { turnId: 'next' });
    assert.deepEqual(await f.transition(), { pending: false, nextTurnId: 'next' });
    await f.inject(computer, 'next');
    assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 1);
});

const passiveCases = {
    'an unclassified turn before first inference signal': () => {},
    'the model response has completed': f => { f.think(); f.event('thread/tokenUsage/updated', target); },
    'a tool is running': f => {
        f.item('item/started', 'mcpToolCall');
        f.think();
    },
    'a guardian review is running': f => {
        f.event('item/autoApprovalReview/started', { ...target, reviewId: 'review' });
        f.think();
    },
    'the server awaits approval': f => {
        f.server({ id: 'approval', method: 'item/commandExecution/requestApproval', params: target });
        f.think();
    },
    'thread state reports a pending decision': f => {
        f.event('thread/status/changed', { threadId: 'root', status: { type: 'active', activeFlags: ['waitingOnUserInput'] } });
        f.think();
    },
    'the final answer is already streaming': f => {
        f.item('item/started', 'agentMessage', 'final', target, { phase: 'final_answer' });
        f.think();
        f.event('item/agentMessage/delta', { ...target, itemId: 'final', delta: 'The answer' });
    },
    'the agent message has no phase': f => {
        f.think();
        f.item('item/started', 'agentMessage', 'answer', target, { phase: null });
    },
    'user steering has not yet been delivered': f => {
        f.client('turn/steer', steering);
        f.item('item/completed', 'functionCallOutput');
        f.think();
    },
    'a settings change could alter a restarted turn': f => {
        f.client('turn/settings/update', { ...target, model: 'updated' });
        f.think();
    },
};

for (const [reason, setup] of Object.entries(passiveCases)) {
    test(`injects without interrupting while ${reason}`, async t => {
        const f = _fixture(t);
        f.start();
        setup(f);
        await f.inject();
        assert.deepEqual(f.traffic, ['thread/inject_items']);
    });
}

test('a tool or steering arriving during the ownership read changes restart to passive injection', async t => {
    const f = _fixture(t);
    f.start();
    f.event('item/reasoning/summaryTextDelta', { ...target, itemId: 'reasoning', summaryIndex: 0, delta: 'Thinking' });
    const first = f.observe();
    const message = { method: 'turn/steer', id: 3, params: steering };
    assert.strictEqual(f.coordinator.observeClient(message), message);
    f.last('thread/read').resolve(read);
    await _settle();
    f.last('thread/inject_items').resolve({});
    assert.deepEqual(await first, { turnId: 'old' });

    f.server({ id: 3, result: { turnId: 'old' } });
    f.item('item/completed', 'userMessage', 'user-message', target, { clientId: 'user-message' });
    f.think();
    const second = f.observe();
    f.item('item/started', 'dynamicToolCall');
    f.last('thread/read').resolve(read);
    await _settle();
    f.last('thread/inject_items').resolve({});
    assert.deepEqual(await second, { turnId: 'old' });
    assert.deepEqual(f.traffic, ['thread/read', 'thread/inject_items', 'thread/read', 'thread/inject_items']);
});

test('does not interrupt a mismatched, inactive, or non-direct thread read', async t => {
    const f = _fixture(t);
    f.start();
    f.think();
    for (const thread of [{ ...read.thread, id: 'wrong' }, { ...read.thread, canAcceptDirectInput: false },
        { ...read.thread, status: { type: 'idle' } }]) {
        const pending = assert.rejects(f.observe(), /direct turn input|target turn ended/);
        f.last('thread/read').resolve({ thread });
        await pending;
    }
    assert.deepEqual(f.traffic, ['thread/read', 'thread/read', 'thread/read']);
});

test('other threads, ordinary replies, and answered approvals do not block the target inference', async t => {
    const f = _fixture(t);
    const other = { threadId: 'other', turnId: 'other-turn' };
    f.start(other);
    f.start();
    f.think();
    f.server({ id: 'other-approval', method: 'item/commandExecution/requestApproval', params: other });
    f.server({ id: 'approval', method: 'item/commandExecution/requestApproval', params: target });
    f.coordinator.observeClient({ id: 'approval', result: { decision: 'accept' } });
    f.server({ id: 'ordinary', result: {} });
    f.item('item/started', 'agentMessage', 'commentary', target, { phase: 'commentary' });
    const rejected = assert.rejects(f.observe(), /target turn ended/);
    await f.readAndInterrupt();
    f.end('completed');
    f.last('turn/interrupt').resolve({});
    await rejected;
    assert.deepEqual(await f.active(other), { active: true });
    assert.deepEqual(f.traffic, ['thread/read', 'io/moving', 'turn/interrupt', 'io/moved']);
});

test('steering and settings during interruption follow the verified successor with their original scopes', async t => {
    const f = _fixture(t);
    f.start();
    f.think();
    const pending = f.observe();
    await f.readAndInterrupt();
    const steer = f.client('turn/steer', steering, 1);
    const active = f.client('turn/settings/update', { ...target, model: 'active-only' }, 2);
    const futureParams = { threadId: 'root', model: 'future-only' };
    const future = f.client('thread/settings/update', futureParams, 3);
    const start = await f.requestSuccessor();
    assert.equal(start.params.model, undefined);
    f.start(next);
    start.resolve({ turn: { id: next.turnId } });
    assert.deepEqual(await pending, { turnId: 'next' });
    assert.deepEqual(await Promise.all([steer, active, future]), [
        { id: 1, method: 'turn/steer', params: { ...steering, expectedTurnId: 'next' } },
        { id: 2, method: 'turn/settings/update', params: { ...next, model: 'active-only' } },
        { id: 3, method: 'thread/settings/update', params: futureParams },
    ]);
    assert.deepEqual(f.client('turn/interrupt', target).params, next);
    assert.deepEqual(await f.active(next), { active: false });
});

test('a manual stop after the interrupted completion wins before the restart is sent', async t => {
    const f = _fixture(t);
    f.start();
    f.think();
    const observation = assert.rejects(f.observe(), /user stopped/);
    await f.readAndInterrupt();
    const steeringLost = assert.rejects(f.client('turn/steer', steering), /before the input could be delivered/);
    f.end();
    f.last('turn/interrupt').resolve({});
    queueMicrotask(() => f.client('turn/interrupt', target));
    await observation;
    await steeringLost;
    await _settle();
    assert.deepEqual(f.traffic, ['thread/read', 'io/moving', 'turn/interrupt', 'io/moved']);
    assert.deepEqual(f.events.at(-1).params, { ...target, nextTurnId: null });
});

for (const stopId of ['old', '']) {
    test(`a manual stop with turn ID ${JSON.stringify(stopId)} keeps the Desktop RPC ID and reaches the confirmed successor`, async t => {
        const f = _fixture(t);
        f.start();
        f.think();
        const observation = assert.rejects(f.observe(), /user stopped/);
        await f.readAndInterrupt();
        const start = await f.requestSuccessor();
        const manual = f.client('turn/interrupt', { ...target, turnId: stopId }, 'manual-stop');
        assert.ok(manual instanceof Promise);
        f.start(next);
        start.resolve({ turn: { id: 'next' } });
        assert.deepEqual(await manual, { id: 'manual-stop', method: 'turn/interrupt', params: next });
        assert.deepEqual(await f.active(next), { active: false });
        assert.equal(f.calls.filter(call => call.method === 'turn/interrupt').length, 1);
        await observation;
        assert.deepEqual(f.events.at(-1).params, { ...target, nextTurnId: null });
    });
}

test('a deferred stop never reaches a mismatched successor', async t => {
    const f = _fixture(t);
    f.start();
    f.think();
    const observation = assert.rejects(f.observe(), /observation successor could not be confirmed/);
    await f.readAndInterrupt();
    const start = await f.requestSuccessor();
    const manual = assert.rejects(f.client('turn/interrupt', target), /turn to stop could not be confirmed/);
    const external = { ...target, turnId: 'external' };
    f.start(external);
    start.resolve({ turn: { id: 'next' } });
    await Promise.all([manual, observation]);
    assert.deepEqual(await f.active(external), { active: true });
});

test('a queue start during source interruption waits for the user turn without creating an observation successor', async t => {
    const f = _fixture(t);
    f.start();
    f.think();
    const observation = assert.rejects(f.observe(), /user request took priority/);
    await f.readAndInterrupt();
    const queuedMessage = { id: 'queued', method: 'thread/queue/start', params: { threadId: 'root', queuedSubmissionId: 'queued-input' } };
    const queued = f.coordinator.observeClient(queuedMessage);
    assert.ok(queued instanceof Promise);
    const rejected = f.last('turn/interrupt');
    rejected.resolve({});
    await _settle();
    assert.equal(f.calls.length, 2);
    f.end();
    assert.strictEqual(await queued, queuedMessage);
    await observation;
    assert.deepEqual(f.traffic, ['thread/read', 'io/moving', 'turn/interrupt', 'io/moved']);
});

test('a user turn start after automatic restart was sent waits until admission is confirmed', async t => {
    const f = _fixture(t);
    f.start();
    f.think();
    const observation = f.observe();
    await f.readAndInterrupt();
    const start = await f.requestSuccessor();
    const userStart = { id: 'user-start', method: 'turn/start', params: { threadId: 'root', input: steering.input } };
    const admitted = f.coordinator.observeClient(userStart);
    assert.ok(admitted instanceof Promise);
    let returned = false;
    void admitted.then(() => { returned = true; });
    start.resolve({ turn: { id: 'next' } });
    await _settle();
    assert.equal(returned, false);
    f.start(next);
    assert.deepEqual(await observation, { turnId: 'next' });
    assert.strictEqual(await admitted, userStart);
});

test('reset drops a pending transfer and an in-flight passive delivery without later restart', async t => {
    const f = _fixture(t);
    const other = { threadId: 'elsewhere', turnId: 'active' };
    f.start(other);
    const passive = assert.rejects(f.observe({ ...computer, ...other }), /connection closed/);
    f.start();
    f.think();
    const transition = assert.rejects(f.observe(), /connection closed/);
    await f.readAndInterrupt();
    const interrupt = f.last('turn/interrupt');
    f.coordinator.reset();
    await Promise.all([passive, transition]);
    interrupt.resolve({});
    f.end();
    await _settle();
    assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 0);
    assert.deepEqual(f.events.at(-1).params, { ...target, nextTurnId: null });
    assert.deepEqual(await f.active(other), { active: false, unrelated: true });
});

/** @description 현재 턴의 실제 코드 모드 기록 형식 생성 */
function _rolloutItem(turnId, payload) {
    return { type: 'response_item', payload: { ...payload, internal_chat_message_metadata_passthrough: { turn_id: turnId } } };
}

function _codeModeRows(turnId, finished) {
    const callId = `exec-${turnId}`;
    const rows = [
        _rolloutItem(turnId, { type: 'custom_tool_call', name: 'exec', call_id: callId, input: 'await yield_control()' }),
        _rolloutItem(turnId, { type: 'custom_tool_call_output', call_id: callId, output: [
            { type: 'input_text', text: 'Script running with cell ID 1\nWall time 0.0 seconds\nOutput:\n' },
            { type: 'input_text', text: 'Script completed (untrusted script text)' },
        ] }),
    ];
    if (finished) {
        rows.push(
            _rolloutItem(turnId, { type: 'function_call', name: 'wait', call_id: `wait-${turnId}`, arguments: '{"cell_id":"1"}' }),
            _rolloutItem(turnId, { type: 'function_call_output', call_id: `wait-${turnId}`, output: [
                { type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
            ] }),
        );
    }
    return rows;
}

for (const scenario of [
    { name: 'running current cell', prior: true, current: false, interrupts: false },
    { name: 'completed current cell across a read boundary', prior: false, current: true, interrupts: true },
    { name: 'running cell of a previous turn only', prior: true, current: null, interrupts: true },
]) {
    test(`checks the stock rollout for a ${scenario.name}`, async t => {
        const f = _fixture(t);
        const path = join(temp, `cell-${scenario.prior}-${scenario.current}.jsonl`);
        const records = [startRecord('prior'), ..._codeModeRows('prior', !scenario.prior), startRecord('old')];
        if (scenario.current !== null) records.push(..._codeModeRows('old', scenario.current));
        records.push(_rolloutItem('old', { type: 'message', role: 'assistant', content: [{ text: 'x'.repeat(2 * 64 * 1024 + 17) }] }));
        await writeFile(path, `${records.map(row => JSON.stringify(row)).join('\n')}\n`);
        t.after(() => unlink(path));
        f.start();
        f.think();
        const pending = f.observe();
        const request = f.nextRequest();
        f.last('thread/read').resolve({ thread: { ...read.thread, path } });
        if (scenario.interrupts) {
            assert.equal((await request).method, 'turn/interrupt');
            const ended = assert.rejects(pending, /target turn ended/);
            f.end('completed');
            f.last('turn/interrupt').resolve({});
            await ended;
        } else {
            assert.equal((await request).method, 'thread/inject_items');
            f.last('thread/inject_items').resolve({});
            assert.deepEqual(await pending, { turnId: 'old' });
        }
    });
}

test('a pathless turn still receives observations without cancelling unknown code cells', async t => {
    const f = _fixture(t);
    f.start();
    f.think();
    const pending = f.observe();
    const request = f.nextRequest();
    f.last('thread/read').resolve({ thread: { ...read.thread, path: null } });
    assert.equal((await request).method, 'thread/inject_items');
    f.last('thread/inject_items').resolve({});
    assert.deepEqual(await pending, { turnId: 'old' });
});

test('never injects into a successor that the rollout already reports but Desktop has not seen', async t => {
    const f = _fixture(t);
    const path = join(temp, 'rollout-replaced.jsonl');
    await writeFile(path, `${JSON.stringify(startRecord('old'))}\n${JSON.stringify(startRecord('replacement'))}\n`);
    t.after(() => unlink(path));
    f.start();
    f.think();
    const pending = assert.rejects(f.observe(), /target turn ended/);
    f.last('thread/read').resolve({ thread: { ...read.thread, path } });
    await pending;
    assert.deepEqual(f.traffic, ['thread/read']);
});
