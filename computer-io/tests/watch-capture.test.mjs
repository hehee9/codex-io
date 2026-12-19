/** @description 데스크톱에 접근하지 않는 대체 실행기로 관찰 캡처 통신과 종료 검증 */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { on, once } from 'node:events';
import test from 'node:test';
import { createWindowCapture } from '../dist/watch-capture.js';

const spawn = childProcess.spawn;
const window = { id: 123, pid: 456, app: 'lab.exe', title: '테스트 창' };
const native = String.raw`
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    process.send(JSON.parse(line));
  });
  process.on('message', reply => {
    if (typeof reply === 'number') process.exit(reply);
    console.log(reply);
  });
`;

/** @description 실행기 요청 수신과 응답 시점을 테스트에서 제어 */
function _fixture(t, region) {
  let child;
  t.mock.method(childProcess, 'spawn', (file, args, options) => {
    assert.match(file, /[\\/]computer-io\.exe$/);
    assert.equal(options.windowsHide, true);
    assert.equal(options.env.COMPUTER_IO_PARENT_PID, String(process.pid));
    child = spawn(process.execPath, ['-e', native], { ...options, stdio: [...options.stdio, 'ipc'] });
    return child;
  });
  const escape = t.mock.fn();
  const source = createWindowCapture(window, region, escape);
  const requests = on(child, 'message');
  const closed = once(child, 'close');
  t.after(() => {
    source.close();
    return requests.return();
  });
  return { source, child, escape, closed, request: async () => (await requests.next()).value[0] };
}


test('기준 화면과 각 변경 화면을 한 번의 명령으로 받음', async t => {
  const region = { x: 180, y: 40, width: 260, height: 140 };
  const { source, child, request, closed, escape } = _fixture(t, region);
  assert.deepEqual(await request(), { activity: true });
  const signal = new AbortController().signal;
  for (const frame of [
    'data:image/png;base64,AA==',
    'data:image/png;base64,AQ==',
    'data:image/png;base64,Ag==',
  ]) {
    const capture = source.capture(signal);
    assert.deepEqual(await request(), { op: 'watch_frame', args: { window, region } });
    child.send(JSON.stringify({ ok: true, value: frame }));
    assert.equal(await capture, frame);
  }
  source.close();
  await closed;
  assert.equal(escape.mock.callCount(), 0);
});

test('전체 창 캡처도 화면 정보를 재검증하지 않고 직접 반환', async t => {
  const { source, child, request } = _fixture(t);
  await request();
  const signal = new AbortController().signal;
  const capture = source.capture(signal);
  assert.deepEqual(await request(), { op: 'watch_frame', args: { window } });
  const frame = 'data:image/png;base64,AA==';
  child.send(JSON.stringify({ ok: true, value: frame }));
  assert.equal(await capture, frame);
});

test('전체 창 요청에서 영역 생략 및 실행기 오류 정보 보존', async t => {
  const { source, child, request } = _fixture(t);
  await request();
  const frame = source.capture(new AbortController().signal);
  assert.deepEqual(await request(), { op: 'watch_frame', args: { window } });
  const error = { code: 'NO_WINDOW', message: '창 없음', operation: 'watch_frame', outcome: 'none' };
  child.send(JSON.stringify({ ok: false, error }));
  await assert.rejects(frame, error);
});

test('표준 출력 오류가 캡처 대기 중 발생하면 거절하고 실행기를 종료', async t => {
  const { source, child, request, closed } = _fixture(t);
  await request();
  const frame = source.capture(new AbortController().signal);
  await request();
  const error = new Error('synthetic stdout error');
  child.stdout.emit('error', error);
  await assert.rejects(frame, { message: error.message });
  await closed;
});

test('응답 대기 중 취소하면 실행기를 종료하고 이후 캡처도 거절', async t => {
  const { source, child, request, closed, escape } = _fixture(t);
  const controller = new AbortController();
  await request();
  const first = source.capture(controller.signal);
  await request();
  child.send(JSON.stringify({ ok: true, value: 'data:image/png;base64,AA==' }));
  await first;
  const frame = source.capture(controller.signal);
  assert.equal((await request()).op, 'watch_frame');
  controller.abort();
  await assert.rejects(frame, /Screen observation was stopped/);
  await closed;
  await assert.rejects(source.capture(new AbortController().signal), /Screen observation was stopped/);
  assert.equal(escape.mock.callCount(), 0);
});

for (const [reply, expected] of [[27, /Escape/], [1, /exited with code: 1/], ['{', /JSON/]]) {
  test('실행기 종료 또는 잘못된 응답 후 실패 유지: ' + reply, async t => {
    const { source, child, request, closed, escape } = _fixture(t);
    await request();
    const signal = new AbortController().signal;
    const frame = source.capture(signal);
    await request();
    child.send(reply);
    await assert.rejects(frame, expected);
    await closed;
    await assert.rejects(source.capture(signal), expected);
    assert.equal(escape.mock.callCount(), reply === 27 ? 1 : 0);
  });
}
