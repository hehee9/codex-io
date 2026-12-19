/** @description 브라우저와 동반 파이프 없이 실제 JS 워커의 턴 인계 순서 검증 */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { lookupTransition, transitions } from './fixtures/watch-bridge.js';

const bridge = await import(new URL('../../io-live/bridge.mjs', import.meta.url).href);
assert.equal(bridge.lookupTransition, lookupTransition);
const { RuntimeThread } = await import('../src/runtime-thread.js');

/** @description 인계 확정 시점과 워커의 예약 작업을 독립적으로 제어 */
async function _fixture(t: TestContext) {
  const thread = new RuntimeThread(undefined, 'chrome');
  let confirm!: (turnId: string | null) => void;
  const successor = new Promise<string | null>(resolve => { confirm = resolve; });
  const handoffs = new Map([['old', successor]]);
  transitions.set('chrome', handoffs);
  t.after(async () => {
    confirm(null);
    transitions.delete('chrome');
    await thread.close();
  });
  const js = (turnId: string | undefined, code: string) => thread.run({ type: 'js', code }, turnId, t.signal);
  await js('old', 'cua.marker = "saved"; let ticks = 0; setInterval(() => ++ticks, 5)');
  async function check(turnId: string | undefined, ticking: boolean) {
    const result = await js(turnId, `
      let before = ticks;
      await new Promise(resolve => setTimeout(resolve, 40));
      nodeRepl.write([cua.marker, ticks > before]);
    `);
    assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(['saved', ticking]) }]);
  }
  return { thread, confirm, handoffs, check };
}

test('자동 Interrupt 훅은 인계 확정 전에 응답하고 후속 호출까지 타이머 유지', { timeout: 5000 }, async t => {
  const { thread, confirm, handoffs, check } = await _fixture(t);
  await thread.endTurn('old', true);
  handoffs.clear();
  const next = check('next', true);
  confirm('next');
  await next;
  await thread.endTurn('old', true);
  await check('next', true);
  await thread.endTurn('next', false);
  await check('next', false);
});

test('인계 확정 전에 접수한 후속 Stop은 추가 JS 호출 없이도 정리', { timeout: 5000 }, async t => {
  const { thread, confirm, check } = await _fixture(t);
  await thread.endTurn('old', true);
  const stop = thread.endTurn('next', false);
  confirm('next');
  await stop;
  await check('next', false);
});

test('자동 인계가 취소되면 원래 턴 정리', { timeout: 5000 }, async t => {
  const { thread, confirm, check } = await _fixture(t);
  await thread.endTurn('old', true);
  confirm(null);
  await check('old', false);
});

test('자동 인계 기록이 없는 유휴 Interrupt는 즉시 정리', async t => {
  const { thread, handoffs, check } = await _fixture(t);
  handoffs.clear();
  await thread.endTurn('old', true);
  await check('old', false);
});

test('이전 훅보다 먼저 도착한 JS는 확인된 후속 턴에만 예약 작업 인계', async t => {
  const { thread, confirm, check } = await _fixture(t);
  confirm('next');
  await check('next', true);
  await thread.endTurn('old', true);
  await check('next', true);
});

test('확인된 후속 턴과 다른 JS 요청은 기존 작업 정리', async t => {
  const { confirm, check } = await _fixture(t);
  confirm('next');
  await check('unrelated', false);
});

test('턴 정보가 사라지거나 다시 생기면 이전 예약 작업 정리', async t => {
  const { thread, check } = await _fixture(t);
  await check(undefined, false);
  await thread.run({ type: 'js', code: 'setInterval(() => ++ticks, 5)' }, undefined, t.signal);
  await check(undefined, true);
  await check('old', false);
});
