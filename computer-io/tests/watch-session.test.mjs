/** @description 실제 JS 워커와 관찰 엔진에 가상 Windows 실행기와 전송 연결만 사용 */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { register } from 'node:module';
import { PassThrough } from 'node:stream';
import { describe, test } from 'node:test';
import { Session } from '../dist/session.js';

const bridge = `
  export const connectTurn = args => globalThis.connectTestTurn(args);
  export const lookupTransition = (threadId, turnId) => globalThis.lookupTestTransition(threadId, turnId);
`;
const loader = `
  export function resolve(specifier, context, nextResolve) {
    if (specifier === './bridge.mjs' || specifier === '../../io-live/bridge.mjs') {
      return { shortCircuit: true, url: 'data:text/javascript,${encodeURIComponent(bridge)}' };
    }
    return nextResolve(specifier, context);
  }
`;
register('data:text/javascript,' + encodeURIComponent(loader));

const window = { id: 4294967297, pid: 22, app: 'app', title: '신뢰하지 않는 제목' };
const region = { x: 4, y: 6, width: 24, height: 18 };
const input = JSON.stringify({ window, region, interval_ms: 10 });
const start = `await nodeRepl.watch(${input})`;
const status = 'nodeRepl.write(await nodeRepl.watchStatus())';
const idle = { running: false, sent: 0 };

/** @description 실제 화면을 읽지 않고 요청 대상과 관찰 종료 시점 기록 */
function _fixture(t, threadId = 'thread') {
  const session = new Session(threadId === null ? undefined : threadId);
  const fixture = {
    session, children: [], turns: [], frames: [], pendingFrame: undefined,
    lookups: [], lookupStarted: Promise.withResolvers(),
    baseline: Promise.withResolvers(), watching: Promise.withResolvers(), input: Promise.withResolvers(), sent: Promise.withResolvers(),
    run(code, { turn = 'turn', signal = new AbortController().signal, timeout_ms } = {}) {
      return session.run({ code, timeout_ms }, signal, turn);
    },
  };
  let currentFrame = 'AA==';
  Object.defineProperty(fixture, 'frame', {
    get: () => currentFrame,
    set: value => {
      currentFrame = value;
      const pending = fixture.pendingFrame;
      if (pending && currentFrame !== pending.frame) {
        fixture.pendingFrame = undefined;
        pending.send();
      }
    },
  });
  globalThis.lookupTestTransition = async (threadId, turnId) => {
    fixture.lookups.push([threadId, turnId]);
    fixture.lookupStarted.resolve();
    return fixture.transition ?? null;
  };
  globalThis.connectTestTurn = async turn => {
    if (fixture.offline) throw new Error('동반 파이프 연결 실패');
    fixture.turns.push(turn);
    return {
      send: async (label, url) => {
        fixture.frames.push({ label, url });
        fixture.sent.resolve();
      },
      close() {},
    };
  };
  t.after(async () => {
    await session.close();
    delete globalThis.connectTestTurn;
    delete globalThis.lookupTestTransition;
  });
  t.mock.method(childProcess, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), pid: 100, killed: false, requests: [],
      kill() {
        this.killed = true;
        queueMicrotask(() => this.emit('close', null));
      },
    });
    let lastFrame;
    child.stdin.on('data', chunk => {
      const request = JSON.parse(chunk);
      if (request.activity !== undefined) return;
      child.requests.push(request);
      let value;
      if (request.op === 'watch_frame') {
        fixture.baseline.resolve();
        if (fixture.hold) return;
        const sendFrame = () => {
          lastFrame = fixture.frame;
          child.stdout.write(JSON.stringify({ ok: true, value: 'data:image/png;base64,' + fixture.frame }) + '\n');
        };
        if (lastFrame === undefined || lastFrame !== fixture.frame) sendFrame();
        else {
          const pendingFrame = { frame: fixture.frame, send: sendFrame };
          fixture.pendingFrame = pendingFrame;
          fixture.watching.resolve();
          child.once('close', () => {
            if (fixture.pendingFrame === pendingFrame) fixture.pendingFrame = undefined;
          });
        }
        return;
      } else if (request.op === 'launch_app') {
        fixture.input.resolve();
        return;
      } else {
        assert.equal(request.op, 'list_windows');
        value = [window];
      }
      child.stdout.write(JSON.stringify({ ok: true, value }) + '\n');
    });
    fixture.children.push(child);
    return child;
  });
  return fixture;
}

/** @description JS 출력 한 건의 JSON 값 */
function _value(result) {
  assert.equal(result.isError, undefined, JSON.stringify(result));
  return JSON.parse(result.content[0].text);
}

/** @description 호출 오류 코드 확인 */
function _failure(result, code) {
  assert.equal(result.isError, true);
  const failure = JSON.parse(result.content.at(-1).text);
  assert.equal(failure.code, code);
  return failure;
}

describe('세션 화면 관찰', { timeout: 5000 }, () => {
  test('기준 화면 이후 JS 호출 없이 변경 전달, 일반 명령과 대기 응답 분리', async t => {
    const f = _fixture(t);
    assert.deepEqual(_value(await f.run(status)), idle);
    const result = await f.run(`
      const target = ${input};
      const opening = nodeRepl.watch(target);
      target.window.id = 1;
      target.region.x = 2;
      nodeRepl.write(await opening);
    `);
    assert.deepEqual(_value(result), { running: true, sent: 0 });
    const [{ threadId, turnId, namespace }] = f.turns;
    assert.deepEqual([threadId, turnId, namespace], ['thread', 'turn', 'computer_io']);
    f.frame = 'AQ==';
    await f.sent.promise;
    assert.equal(f.frames.length, 1);
    assert.match(f.frames[0].label, /^Windows HWND=4294967297 PID=22 x=4 y=6 width=24 height=18 #1 /);
    assert.ok(!f.frames[0].label.includes(window.title));
    assert.equal(f.frames[0].url, 'data:image/png;base64,AQ==');
    for (const { args } of f.children[0].requests) {
      assert.deepEqual(args.window, window);
      assert.deepEqual(args.region, region);
    }
    const both = await f.run('nodeRepl.write(await Promise.all([sky.list_windows(), nodeRepl.waitForWatch()]))');
    assert.deepEqual(_value(both), [[window], { running: true, sent: 1 }]);
    assert.equal(f.children.length, 2);
    assert.deepEqual(_value(await f.run('nodeRepl.write(await nodeRepl.stopWatch())')), {
      running: false, sent: 1, reason: 'stopped',
    });
    assert.equal(f.children[0].killed, true);
    assert.equal(f.children[1].killed, false);
  });

  test('자동 재시작 뒤에도 같은 캡처, REPL과 전송 상태 유지', async t => {
    const f = _fixture(t);
    await f.run(`const saved = 7; ${start}`);
    const capture = f.children[0];
    f.frame = 'AQ==';
    await f.sent.promise;
    assert.equal(f.frames.length, 1);
    f.sent = Promise.withResolvers();

    f.turns[0].onTurn('replacement');
    assert.deepEqual(_value(await f.run(
      'nodeRepl.write([saved, await nodeRepl.watchStatus()])', { turn: 'replacement' },
    )), [7, { running: true, sent: 1 }]);
    assert.equal(f.children.length, 1);
    assert.equal(f.children[0], capture);
    assert.equal(capture.killed, false);

    f.frame = 'Ag==';
    await f.sent.promise;
    assert.equal(f.frames.length, 2);
    assert.equal(f.frames[1].url, 'data:image/png;base64,Ag==');
    assert.deepEqual(_value(await f.run('nodeRepl.write(await nodeRepl.watchStatus())', { turn: 'replacement' })), {
      running: true, sent: 2,
    });
    assert.equal(f.children[0], capture);
    assert.equal(capture.killed, false);
  });

  test('전환 알림보다 이른 호출도 확인된 후속 턴에서 관찰과 호출 순서 유지', async t => {
    const f = _fixture(t);
    await f.run(`let marker = 7; ${start}`);
    f.frame = 'AQ==';
    await f.sent.promise;
    const successor = Promise.withResolvers();
    f.transition = { successor: successor.promise };
    const turn = 'replacement';
    const first = f.run('nodeRepl.write([marker++, await nodeRepl.waitForWatch()])', { turn });
    const controller = new AbortController();
    const skipped = f.run('marker = 0', { turn, signal: controller.signal });
    const next = f.run('nodeRepl.write(marker)', { turn });
    await f.lookupStarted.promise;
    controller.abort();
    _failure(await skipped, 'INTERRUPTED');
    successor.resolve(turn);
    assert.deepEqual(_value(await first), [7, { running: true, sent: 1 }]);
    assert.equal(_value(await next), 8);
    assert.deepEqual(f.lookups, [['thread', 'turn']]);
    assert.equal(f.children[0].killed, false);

    f.children[0].emit('close', 27);
    _failure(await f.run(status, { turn }), 'INTERRUPTED');
    assert.deepEqual(_value(await f.run(status)), idle);
  });

  test('다른 도구가 시작한 전환도 조회 도중 알림이 오면 즉시 인계하고 늦은 조회 결과 무시', async t => {
    const f = _fixture(t);
    await f.run(start);
    const lookup = Promise.withResolvers();
    f.transition = lookup.promise;
    const turn = 'replacement';
    const first = f.run(status, { turn });
    await f.lookupStarted.promise;
    f.turns[0].onTurn(turn);
    assert.deepEqual(_value(await first), { running: true, sent: 0 });
    lookup.resolve(null);
    assert.deepEqual(_value(await f.run(status, { turn })), { running: true, sent: 0 });
    assert.equal(f.children[0].killed, false);
  });

  test('조회로 확인한 후속 턴과 실제 호출 턴이 다르면 관찰 정리', async t => {
    const f = _fixture(t);
    await f.run(start);
    f.transition = { successor: Promise.resolve('replacement') };
    assert.deepEqual(_value(await f.run(status, { turn: 'unrelated' })), idle);
    assert.equal(f.children[0].killed, true);
  });

  test('전환 조회 중 초기화는 대기 호출을 취소하고 늦은 알림과 조회가 새 관찰에 영향 없음', async t => {
    const f = _fixture(t);
    await f.run(start);
    const successor = Promise.withResolvers();
    f.transition = { successor: successor.promise };
    const turn = 'replacement';
    const first = f.run(status, { turn });
    await f.lookupStarted.promise;
    await f.session.reset();
    _failure(await first, 'INTERRUPTED');
    assert.equal(f.children[0].killed, true);
    await f.run(start, { turn });
    f.turns[0].onTurn('other');
    successor.resolve(null);
    assert.deepEqual(_value(await f.run(status, { turn })), { running: true, sent: 0 });
    assert.equal(f.children[1].killed, false);
  });

  test('자동 재시작 뒤에도 관련 없는 턴은 기존 관찰을 정리', async t => {
    const f = _fixture(t);
    await f.run(start);
    const capture = f.children[0];
    f.turns[0].onTurn('replacement');

    assert.deepEqual(_value(await f.run(status, { turn: 'unrelated' })), idle);
    assert.equal(capture.killed, true);
  });

  test('교체, 턴 종료, 새 턴의 상태 격리와 이전 턴의 뒤늦은 시작 거부', async t => {
    const f = _fixture(t);
    assert.deepEqual(await f.run(start), { content: [] });
    assert.deepEqual(await f.run(start), { content: [] });
    assert.equal(f.children[0].killed, true);
    f.turns[1].onEnd();
    assert.equal(f.children[1].killed, true);
    assert.deepEqual(_value(await f.run('nodeRepl.write(await nodeRepl.waitForWatch())')), {
      ...idle, reason: 'turn_ended',
    });
    await f.run(start);
    const stale = f.run(start);
    const next = f.run(status, { turn: 'next' });
    _failure(await stale, 'NOT_READY');
    assert.deepEqual(_value(await next), idle);
    assert.equal(f.children[2].killed, true);
    assert.equal(f.turns.length, 3);
  });

  test('관찰 실행기의 Escape로 진행 중인 입력과 같은 턴의 후속 작업 중단', async t => {
    const f = _fixture(t);
    await f.run(start);
    const active = f.run('await sky.launch_app({app:"입력"})');
    await f.input.promise;
    f.children[0].emit('close', 27);
    assert.equal(_failure(await active, 'INTERRUPTED').outcome, 'unknown');
    _failure(await f.run(status), 'INTERRUPTED');
    assert.deepEqual(_value(await f.run(status, { turn: 'next' })), idle);
  });

  test('JS 반환 후 유휴 상태의 Escape도 해당 턴 차단', async t => {
    const f = _fixture(t);
    await f.run(start);
    f.children[0].emit('close', 27);
    _failure(await f.run(status), 'INTERRUPTED');
    assert.deepEqual(_value(await f.run(status, { turn: 'next' })), idle);
  });

  test('자동 재시작 뒤 Escape는 교체된 턴을 차단하고 이전 턴은 차단하지 않음', async t => {
    const f = _fixture(t);
    await f.run(start);
    const capture = f.children[0];
    f.turns[0].onTurn('replacement');
    capture.emit('close', 27);

    _failure(await f.run(status, { turn: 'replacement' }), 'INTERRUPTED');
    assert.deepEqual(_value(await f.run(status, { turn: 'turn' })), idle);
  });

  test('첫 캡처 대기 중 호출 취소와 이후 일반 입력 분리', async t => {
    const f = _fixture(t);
    f.hold = true;
    const controller = new AbortController();
    const pending = f.run(start, { signal: controller.signal });
    await f.baseline.promise;
    controller.abort();
    _failure(await pending, 'INTERRUPTED');
    assert.equal(f.children[0].killed, true);
    assert.equal(f.turns[0].signal.aborted, true);
    assert.deepEqual(_value(await f.run('nodeRepl.write(await sky.list_windows())')), [window]);
  });

  test('JS 예외, 제한 시간 초과, 초기화와 서버 종료 때 실행기 정리', async t => {
    const f = _fixture(t);
    await f.run(start);
    _failure(await f.run('throw new Error("오류")'), 'JS_ERROR');
    assert.equal(f.children[0].killed, true);
    await f.run(start);
    _failure(await f.run('await nodeRepl.waitForWatch()', { timeout_ms: 100 }), 'TIMEOUT');
    assert.equal(f.children[1].killed, true);
    await f.run(start);
    await f.session.reset();
    assert.equal(f.children[2].killed, true);
    await f.run(start);
    await f.session.close();
    assert.equal(f.children[3].killed, true);
  });

  test('검증 실패, 이전 호출의 지연 콜백과 기다리지 않은 요청은 관찰을 남기지 않음', async t => {
    const f = _fixture(t);
    for (const extra of ['duration_ms:0', 'max_frames:1.5', 'interval_ms:-1', 'turnId:"다른 턴"',
      'region:{x:-1,y:0,width:5,height:3}', 'window:{id:1,pid:0,app:"",title:""}', 'capture:()=>1']) {
      _failure(await f.run(`await nodeRepl.watch({...${input}, ${extra}})`), 'INVALID_ARGUMENT');
    }
    await f.run(`let resume; new Promise(done => resume = done).then(async () => { ${start} }); void 0`);
    assert.deepEqual(_value(await f.run(`resume(); await Promise.resolve(); ${status}`)), idle);
    assert.equal(f.turns.length, 0);
    f.hold = true;
    _failure(await f.run(`void nodeRepl.watch(${input})`), 'INVALID_ARGUMENT');
    assert.ok(f.turns.every(turn => turn.signal.aborted));
    assert.ok(f.children.every(child => child.killed));
    assert.deepEqual(_value(await f.run(status)), idle);
  });

  test('같은 호출에서 로컬 화면 변경을 기다리고 레이블과 이미지를 한 번 반환', async t => {
    const f = _fixture(t);
    const pending = f.session.run({ code: `${start}; await sky.list_windows(); nodeRepl.write(await nodeRepl.waitForWatch())` }, new AbortController().signal);
    await f.watching.promise;
    f.frame = 'AQ==';
    const result = await pending;
    assert.deepEqual(JSON.parse(result.content[0].text), { running: true, sent: 1, delivery: 'local' });
    assert.match(result.content[1].text, /^Windows HWND=4294967297 PID=22 x=4 y=6 width=24 height=18 #1 /);
    assert.deepEqual(result.content[2], { type: 'image', mimeType: 'image/png', data: 'AQ==' });
    assert.deepEqual((await f.session.run({ code: status }, new AbortController().signal)).content.length, 1);
    assert.equal(f.turns.length, 0);
  });

  test('호출 사이 변경과 자연 종료 후 다음 호출에 한 번만 전달', async t => {
    const f = _fixture(t, null);
    const run = code => f.session.run({ code }, new AbortController().signal);
    assert.deepEqual(_value(await run(`nodeRepl.write(await nodeRepl.watch({...${input}, max_frames: 1}))`)), {
      running: true, sent: 0, delivery: 'local',
    });
    await f.watching.promise;
    f.frame = 'AQ==';
    const result = await run('nodeRepl.write(await nodeRepl.waitForWatch())');
    assert.deepEqual(JSON.parse(result.content[0].text), { running: false, sent: 1, reason: 'max_frames', delivery: 'local' });
    assert.equal(result.content[2].data, 'AQ==');
    assert.equal((await run(status)).content.length, 1);
    assert.equal(f.turns.length, 0);
  });

  test('로컬 관찰 프레임은 턴 전환과 JS 오류 뒤 다른 호출로 넘어가지 않음', async t => {
    const f = _fixture(t, null);
    const run = (code, turn) => f.session.run({ code }, new AbortController().signal, turn);
    await run(start, 'first');
    await f.watching.promise;
    f.watching = Promise.withResolvers();
    f.frame = 'AQ==';
    await f.watching.promise;
    const next = await run(status, 'second');
    assert.deepEqual(_value(next), idle);
    assert.equal(next.content.length, 1);
    f.watching = Promise.withResolvers();
    await run(start, 'second');
    await f.watching.promise;
    f.watching = Promise.withResolvers();
    f.frame = 'Ag==';
    await f.watching.promise;
    _failure(await run('throw new Error("오류")', 'second'), 'JS_ERROR');
    assert.equal((await run(status, 'second')).content.length, 1);
  });

  test('로컬 관찰 교체와 명시적 중지에도 대기 중인 프레임 보존', async t => {
    const f = _fixture(t, null);
    const run = code => f.session.run({ code }, new AbortController().signal);
    await run(start);
    await f.watching.promise;
    f.watching = Promise.withResolvers();
    f.frame = 'AQ==';
    await f.watching.promise;
    f.watching = Promise.withResolvers();
    const replacement = await run(start);
    assert.equal(replacement.content[1].data, 'AQ==');
    await f.watching.promise;
    f.watching = Promise.withResolvers();
    f.frame = 'Ag==';
    await f.watching.promise;
    const stopped = await run('nodeRepl.write(await nodeRepl.stopWatch())');
    assert.equal(stopped.content[2].data, 'Ag==');
    assert.equal((await run(status)).content.length, 1);
  });

  test('연결이 없어도 일반 작업과 JS 바인딩 유지', async t => {
    const f = _fixture(t);
    f.offline = true;
    _failure(await f.run(`const saved = 7; ${start}`), 'NOT_READY');
    assert.equal(f.children.length, 0);
    assert.deepEqual(_value(await f.run('nodeRepl.write([saved, await sky.list_windows()])')), [7, [window]]);
  });
});
