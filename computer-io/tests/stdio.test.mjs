/** @description 실제 stdio MCP 연결에서 도구 계약과 대화별 실행 경계 검증 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const first = { 'x-codex-turn-metadata': { session_id: 'root', turn_id: '1' } };
const next = { 'x-codex-turn-metadata': JSON.stringify({ thread_id: 'root', session_id: 'root', turn_id: '2' }) };
const child = { threadId: 'child', 'x-codex-turn-metadata': { session_id: 'root', parent_thread_id: 'root', turn_id: '2' } };

/** @description 빌드한 서버에 연결한 MCP 클라이언트와 도구 호출 */
async function _connect(t) {
  const client = new Client({ name: 'computer-io-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../dist/server.js', import.meta.url))],
  }));
  const call = (name, args, _meta, signal) =>
    client.callTool({ name, arguments: args, _meta }, undefined, { signal, timeout: 10_000 });
  const js = (code, meta, signal) => call('js', { code }, meta, signal);
  return { client, call, js };
}
/** @description 단일 텍스트 출력 */
function _text(text) {
  return { content: [{ type: 'text', text }] };
}


test('공개 도구 두 개의 입력 형식과 허용되지 않은 인수 거부', async t => {
  const { client, call } = await _connect(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['js', 'js_reset']);
  const schemas = Object.fromEntries(tools.map(tool => [tool.name, tool.inputSchema]));
  assert.deepEqual(Object.keys(schemas.js.properties).sort(), ['code', 'timeout_ms', 'title']);
  assert.deepEqual(schemas.js.required, ['code']);
  assert.deepEqual(schemas.js_reset.properties, {});
  assert.equal(schemas.js.additionalProperties, false);
  assert.equal(schemas.js_reset.additionalProperties, false);
  for (const args of [{}, { code: 0 }, { code: '', title: 1 }, { code: '', session_id: 'root' },
    { code: '', timeout_ms: 0 }, { code: '', timeout_ms: 1.5 }, { code: '', timeout_ms: 2_147_483_648 }]) {
    assert.equal((await call('js', args)).isError, true, JSON.stringify(args));
  }
  assert.equal((await call('js_reset', { code: '' })).isError, true);
  assert.deepEqual(await call('js', { code: 'nodeRepl.write(1)', title: '입력 확인', timeout_ms: 2_147_483_647 }), _text('1'));
});

test('Codex 턴 사이의 변수와 함수 유지, 하위 대화와 메타데이터 없는 연결 격리', async t => {
  const { js } = await _connect(t);
  assert.deepEqual(await js('let n = await Promise.resolve(7); function add(x) { return n + x }', first), { content: [] });
  assert.deepEqual(await js('nodeRepl.write(typeof n)', child), _text('undefined'));
  assert.deepEqual(await js('let n = 3', child), { content: [] });
  assert.deepEqual(await js('nodeRepl.write(typeof add)'), _text('undefined'));
  assert.deepEqual(await js('nodeRepl.write(add(await Promise.resolve(2)))', next), _text('9'));
  const childTurn = { 'x-codex-turn-metadata': { thread_id: 'child', session_id: 'root', turn_id: '3' } };
  assert.deepEqual(await js('nodeRepl.write(n)', childTurn), _text('3'));
});

test('초기화 시 해당 대화의 실행과 대기 요청만 중단', async t => {
  const { call, js } = await _connect(t);
  assert.deepEqual(await js('let old = 1', first), { content: [] });
  const active = js('await new Promise(() => {})', first);
  const queued = js('let stale = 2', next);
  // 별도 대화의 응답으로 앞선 두 요청의 서버 도착 확인
  assert.deepEqual(await js('let kept = 3', child), { content: [] });
  assert.deepEqual(await call('js_reset', {}, next), { content: [] });
  for (const result of await Promise.all([active, queued])) {
    assert.equal(result.isError, true);
    assert.equal(JSON.parse(result.content[0].text).code, 'INTERRUPTED');
  }
  assert.deepEqual(await js('nodeRepl.write([typeof old, typeof stale])', first), _text('["undefined","undefined"]'));
  assert.deepEqual(await js('nodeRepl.write(kept)', child), _text('3'));
});

test('MCP 취소 신호로 실행 중단 후 같은 연결에서 새 실행 환경 사용', async t => {
  const { js } = await _connect(t);
  const controller = new AbortController();
  assert.deepEqual(await js('let old = 1', first), { content: [] });
  const active = js('await new Promise(() => {})', first, controller.signal);
  assert.deepEqual(await js('nodeRepl.write("도착")', child), _text('도착'));
  controller.abort('실행 중단 요청');
  await assert.rejects(active, /실행 중단 요청/);
  assert.deepEqual(await js('nodeRepl.write(typeof old)', next), _text('undefined'));
});
