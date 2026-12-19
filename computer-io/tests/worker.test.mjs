/** @description 실제 데스크톱 대신 워커 메시지로 JavaScript 실행 경계 검증 */
import assert from 'node:assert/strict';
import { on } from 'node:events';
import { finished } from 'node:stream/promises';
import test from 'node:test';
import { Worker } from 'node:worker_threads';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+VQM8VwAAAABJRU5ErkJggg==';

/** @description 요청 순서와 호출 번호를 확인하는 가상 Windows 실행기 */
function _worker(t) {
  const worker = new Worker(new URL('../dist/worker.js', import.meta.url));
  const messages = on(worker, 'message', { signal: t.signal });
  t.after(() => worker.terminate());
  let generation = 0;
  const run = async (code, handle) => {
    worker.postMessage({ kind: 'run', code, generation: ++generation });
    for (;;) {
      const { value: [message] } = await messages.next();
      assert.equal(message.generation, generation);
      if (message.kind === 'result') return message;
      assert.ok(handle, '예상하지 않은 요청: ' + message.request.op);
      handle(message.request, (reply, ids) => worker.postMessage({
        kind: 'reply', id: message.id, generation, reply, ...ids,
      }), message.id);
    }
  };
  return { worker, run };
}

test('호출 사이에 워커 전체 메모리 정리가 일어나도 VM과 바인딩 유지', async t => {
  const { worker, run } = _worker(t);
  await run('const w = {title: "테스트 창"};');
  // 힙 스냅샷 직전 전체 가비지 컬렉션 유도. 스냅샷은 파일로 남기지 않음
  await finished((await worker.getHeapSnapshot()).resume());
  const { result } = await run('nodeRepl.write(w.title);');
  assert.deepEqual(result, { content: [{ type: 'text', text: '테스트 창' }] });
});

test('최상위 await, 변수와 함수 유지, 재선언, 명시적 출력 순서', async t => {
  const { run } = _worker(t);
  const first = await run(`
    let n = await Promise.resolve(2);
    function report(value) { nodeRepl.write(value); }
    n * 10
  `);
  assert.deepEqual(first.result, { content: [] });
  const second = await run(`
    report({ n });
    await nodeRepl.emitImage('data:image/png;base64,${png}');
    report(new TypeError('오류'));
  `);
  assert.deepEqual(second.result.content, [
    { type: 'text', text: '{"n":2}' },
    { type: 'image', mimeType: 'image/png', data: png },
    { type: 'text', text: 'TypeError: 오류' },
  ]);
  assert.deepEqual((await run('let n = 3; report(n);')).result.content, [{ type: 'text', text: '3' }]);
});

test('출력 인수 오류와 JS 예외에서도 앞선 출력 유지', async t => {
  const { run } = _worker(t);
  for (const [code, expected] of [
    ['nodeRepl.write(undefined)', 'INVALID_ARGUMENT'],
    ['const cycle = {}; cycle.self = cycle; nodeRepl.write(cycle)', 'INVALID_ARGUMENT'],
    ['await nodeRepl.emitImage("data:image/jpeg;base64,QQ==")', 'INVALID_ARGUMENT'],
    ['await nodeRepl.emitImage("data:image/png;base64,iVBORw0KGgoA")', 'INVALID_ARGUMENT'],
    ['await nodeRepl.emitImage("data:image/png;base64,iVBORw0KGgoAA?==")', 'INVALID_ARGUMENT'],
    ['await nodeRepl.emitImage("data:image/png;base64,iVBORw0KGgoAA===")', 'INVALID_ARGUMENT'],
    ['throw new Error("사용자 오류")', 'JS_ERROR'],
  ]) {
    const { result } = await run('nodeRepl.write("앞"); ' + code);
    assert.equal(result.isError, true);
    assert.deepEqual(result.content[0], { type: 'text', text: '앞' });
    assert.equal(JSON.parse(result.content[1].text).code, expected);
  }
});

test('한 번에 한 요청만 전달하고 다른 호출 번호와 요청 번호의 응답 무시', async t => {
  const { run } = _worker(t);
  const { result } = await run(`
    const first = sky.list_windows();
    try { await sky.list_apps(); } catch (e) { nodeRepl.write([e.code, e.operation]); }
    nodeRepl.write(await first);
  `, (request, reply, id) => {
    assert.equal(request.op, 'list_windows');
    reply({ ok: true, value: ['다른 호출'] }, { generation: 0 });
    reply({ ok: true, value: ['다른 요청'] }, { id: id + 1 });
    reply({ ok: true, value: [] });
  });
  assert.deepEqual(result.content, [
    { type: 'text', text: '["INVALID_ARGUMENT","list_apps"]' },
    { type: 'text', text: '[]' },
  ]);
});

test('잡은 Windows 오류와 다시 던진 오류에서 네 필드 유지', async t => {
  const { run } = _worker(t);
  const failure = { code: 'BLOCKED', message: '입력 실패', operation: 'click', outcome: 'unknown' };
  const { result } = await run(`
    try { await sky.click({window: {id: 4, pid: 8, app: 'test', title: ''}, x: 1, y: 2}); }
    catch (e) {
      const {code, message, operation, outcome} = e;
      nodeRepl.write({code, message, operation, outcome});
      throw e;
    }
  `, (request, reply) => reply({ ok: false, error: failure }));
  assert.equal(result.isError, true);
  assert.deepEqual(result.content.map(block => JSON.parse(block.text)), [failure, failure]);
});

test('이전 호출의 타이머 취소와 지연된 Promise의 출력 및 입력 폐기', async t => {
  const { run } = _worker(t);
  await run(`
    let fired = false, resume;
    setTimeout(() => { fired = true }, 5);
    setInterval(() => { fired = true }, 5);
    new Promise(resolve => { resume = resolve }).then(() => {
      nodeRepl.write('이전');
      sky.list_windows();
    });
  `);
  const { result } = await run(`
    resume();
    await new Promise(resolve => setTimeout(resolve, 30));
    nodeRepl.write(fired);
  `);
  assert.deepEqual(result, { content: [{ type: 'text', text: 'false' }] });
});

test('진행 중인 Windows 요청을 남긴 경우 미완료 표시', async t => {
  const { run } = _worker(t);
  const { result, unfinished } = await run('sky.list_windows();', request => {
    assert.equal(request.op, 'list_windows');
  });
  assert.equal(unfinished, true);
  assert.equal(result.isError, true);
  const failure = JSON.parse(result.content[0].text);
  assert.equal(failure.code, 'INVALID_ARGUMENT');
  assert.equal(failure.outcome, 'none');
});
