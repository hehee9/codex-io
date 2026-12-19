/** @description 실제 JS 워커와 데스크톱에 접근하지 않는 대체 실행기로 세션 경계 검증 */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import test from 'node:test';
import { Session } from '../dist/session.js';

const spawn = childProcess.spawn;
const native = String.raw`
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { op, args, activity } = JSON.parse(line);
    if (activity !== undefined) {
      process.send({ activity });
      return;
    }
    if (op === 'launch_app') {
      if (args.app === 'ESC') {
        process.exit(27);
        return;
      }
      process.send(args.app);
      return;
    }
    if (op === 'get_window') {
      if (args.id === 27) {
        console.log(JSON.stringify({ ok: true, value: {} }));
        setTimeout(() => process.exit(27), 30);
        return;
      }
      const error = { code: 'NO_WINDOW', message: '창 없음', operation: op, outcome: 'none' };
      if (args.id === 999) {
        const bytes = Buffer.from(JSON.stringify({ ok: false, error }) + '\n');
        const split = bytes.indexOf(Buffer.from('창 없음')) + 1;
        process.stdout.write(bytes.subarray(0, split));
        setTimeout(() => process.stdout.write(bytes.subarray(split)), 10);
      } else {
        console.log(JSON.stringify({ ok: false, error }));
      }
      return;
    }
    console.log(JSON.stringify({ ok: true, value: [{ title: '테스트 창' }] }));
  });
`;

/** @description 실행기 한 개의 기동과 입력 요청 도착 관찰 */
function _fixture(t) {
  const session = new Session();
  t.after(() => session.close());
  const input = Promise.withResolvers();
  const children = [];
  const activities = [];
  const fourActivities = Promise.withResolvers();
  t.mock.method(childProcess, 'spawn', (file, args, options) => {
    assert.match(file, /[\\/]computer-io\.exe$/);
    assert.equal(options.windowsHide, true);
    assert.equal(options.env.COMPUTER_IO_PARENT_PID, String(process.pid));
    const child = spawn(process.execPath, ['-e', native], { ...options, stdio: [...options.stdio, 'ipc'] });
    child.on('message', message => {
      if (typeof message === 'object') {
        activities.push(message.activity);
        if (activities.length === 4) fourActivities.resolve();
      } else input.resolve(message);
    });
    children.push(child);
    return child;
  });
  const run = (code, signal = new AbortController().signal, timeout_ms, turnId) => session.run({ code, timeout_ms }, signal, turnId);
  return { session, run, children, activities, fourActivities: fourActivities.promise, input: input.promise };
}
/** @description 호출의 마지막 오류 블록 확인 */
function _failure(result, code) {
  assert.equal(result.isError, true);
  const failure = JSON.parse(result.content.at(-1).text);
  assert.equal(failure.code, code);
  return failure;
}


test('호출 순서와 개별 대기 취소, Windows 실행기 지연 시작 및 재사용', async t => {
  const { run, children } = _fixture(t);
  const controller = new AbortController();
  const first = run('let n = 7');
  const skipped = run('n = 0', controller.signal);
  const next = run('nodeRepl.write(n)');
  controller.abort();
  _failure(await skipped, 'INTERRUPTED');
  assert.deepEqual(await first, { content: [] });
  assert.deepEqual(await next, { content: [{ type: 'text', text: '7' }] });
  assert.equal(children.length, 0);
  const result = await run('nodeRepl.write((await sky.list_windows())[0].title); await sky.get_window({ id: 1 })');
  assert.equal(result.content[0].text, '테스트 창');
  assert.deepEqual(_failure(result, 'NO_WINDOW'), { code: 'NO_WINDOW', message: '창 없음', operation: 'get_window', outcome: 'none' });
  assert.deepEqual(await run('nodeRepl.write((await sky.list_windows()).length)'), { content: [{ type: 'text', text: '1' }] });
  assert.equal(children.length, 1);
});

test('Windows 호출에서만 활동 시작과 종료를 한 번씩 알림', async t => {
  const { run, children, activities, fourActivities } = _fixture(t);
  await run('nodeRepl.write(1)');
  assert.equal(children.length, 0);
  await run('await sky.list_windows(); await sky.list_windows()');
  await run('await sky.list_windows()');
  await fourActivities;
  assert.deepEqual(activities, [true, false, true, false]);
});

test('Escape는 진행 중인 입력과 대기열을 중단하고 같은 턴만 차단', async t => {
  const { run } = _fixture(t);
  const current = run('await sky.launch_app({ app: "ESC" })', undefined, 5000, 'turn-a');
  const queued = run('nodeRepl.write(1)', undefined, 5000, 'turn-a');
  const failure = _failure(await current, 'INTERRUPTED');
  assert.equal(failure.operation, 'launch_app');
  assert.equal(failure.outcome, 'unknown');
  _failure(await queued, 'INTERRUPTED');
  _failure(await run('nodeRepl.write(2)', undefined, 5000, 'turn-a'), 'INTERRUPTED');
  assert.equal((await run('nodeRepl.write(3)', undefined, 5000, 'turn-b')).content[0].text, '3');
});

test('Windows 응답 후 JS 대기 중 Escape도 진행 중인 호출을 중단', async t => {
  const { run } = _fixture(t);
  const result = await run('await sky.get_window({ id: 27 }); await new Promise(resolve => setTimeout(resolve, 1000))', undefined, 5000, 'turn-delay');
  const failure = _failure(result, 'INTERRUPTED');
  assert.equal(failure.operation, 'js');
  assert.equal(failure.outcome, 'none');
  _failure(await run('nodeRepl.write(1)', undefined, 5000, 'turn-delay'), 'INTERRUPTED');
});

test('UTF-8 문자의 바이트 중간에 나뉜 응답 뒤에도 다음 응답을 처리', async t => {
  const { run } = _fixture(t);
  const failure = _failure(await run('await sky.get_window({ id: 999 })'), 'NO_WINDOW');
  assert.equal(failure.message, '창 없음');
  assert.deepEqual(await run('nodeRepl.write((await sky.list_windows())[0].title)'), {
    content: [{ type: 'text', text: '테스트 창' }],
  });
});

test('실행 기한 초과와 초기화는 무한 루프와 대기열을 함께 중단', async t => {
  const { session, run } = _fixture(t);
  await run('let old = 1');
  const looping = run('while (true) {}', undefined, 100);
  const queued = run('await sky.list_apps()');
  _failure(await looping, 'TIMEOUT');
  _failure(await queued, 'INTERRUPTED');
  assert.equal((await run('nodeRepl.write(typeof old)')).content[0].text, 'undefined');
  const waiting = run('await new Promise(() => {})');
  const skipped = run('let stale = 1');
  const reset = session.reset();
  const fresh = run('nodeRepl.write(typeof stale)');
  assert.deepEqual(await reset, { content: [] });
  _failure(await waiting, 'INTERRUPTED');
  _failure(await skipped, 'INTERRUPTED');
  assert.equal((await fresh).content[0].text, 'undefined');
});

test('입력 전송 후 취소하면 실행기 종료, 입력 결과 미확정, 후속 호출 폐기', async t => {
  const { run, children, input, session } = _fixture(t);
  const controller = new AbortController();
  const current = run('await sky.launch_app({ app: "가상 앱" })', controller.signal, 5000);
  const queued = run('await sky.list_apps()');
  assert.equal(await Promise.race([input, current]), '가상 앱');
  controller.abort();
  const failure = _failure(await current, 'INTERRUPTED');
  assert.equal(failure.operation, 'launch_app');
  assert.equal(failure.outcome, 'unknown');
  _failure(await queued, 'INTERRUPTED');
  assert.equal(children.length, 1);
  assert.equal(children[0].killed, true);
  await session.close();
  _failure(await run('nodeRepl.write(1)'), 'INTERRUPTED');
});

test('기다리지 않은 입력은 앞선 출력만 보존하고 워커와 실행기를 폐기', async t => {
  const { run, children } = _fixture(t);
  const result = await run('let old = 1; nodeRepl.write(old); void sky.launch_app({ app: "가상 앱" })');
  assert.equal(result.content[0].text, '1');
  assert.equal(_failure(result, 'INVALID_ARGUMENT').outcome, 'unknown');
  assert.equal(children[0].killed, true);
  assert.equal((await run('nodeRepl.write(typeof old)')).content[0].text, 'undefined');
});

test('실행기 시작 실패는 아직 입력을 보내지 않은 상태로 보고', async t => {
  const session = new Session();
  t.after(() => session.close());
  t.mock.method(childProcess, 'spawn', (file, args, options) => spawn(file + '-absent', args, options));
  const result = await session.run({ code: 'await sky.launch_app({ app: "가상 앱" })' }, new AbortController().signal);
  const failure = _failure(result, 'NATIVE_ERROR');
  assert.equal(failure.operation, 'launch_app');
  assert.equal(failure.outcome, 'none');
});
