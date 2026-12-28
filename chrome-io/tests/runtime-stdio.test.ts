import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema, type RequestMeta } from '@modelcontextprotocol/sdk/types.js';

test('실제 stdio 연결에서 스레드 격리, 턴 종료, 초기화와 강제 중단', async t => {
  const client = new Client({ name: 'chrome-io-test', version: '1' });
  const errors: Error[] = [];
  client.onerror = error => errors.push(error);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      '--import', 'tsx', '--import', new URL('./fixtures/watch-bridge.ts', import.meta.url).href,
      fileURLToPath(new URL('../src/server.ts', import.meta.url)),
    ],
    env: { LOCALAPPDATA: join(tmpdir(), randomUUID()) },
  });
  await client.connect(transport);
  t.after(() => client.close());
  const call = (name: string, args: Record<string, unknown>, _meta?: RequestMeta, signal?: AbortSignal) =>
    client.request({ method: 'tools/call', params: { name, arguments: args, _meta } }, CallToolResultSchema, { signal });
  const js = (code: string, meta?: RequestMeta) => call('js', { code }, meta);
  const hook = (session_id: string, turn_id: string, hook_event_name: string, meta?: RequestMeta) =>
    call('turn_ended', { session_id, turn_id, hook_event_name }, meta);
  const first = { 'x-codex-turn-metadata': { session_id: 'a', turn_id: '1' } };
  const second = { threadId: 'a', 'x-codex-turn-metadata': JSON.stringify({ session_id: 'root', turn_id: '2' }) };
  const other = { threadId: 'b', 'x-codex-turn-metadata': { thread_id: 'b', session_id: 'root', turn_id: '2', parent_thread_id: 'a' } };
  const text = (value: string) => ({ content: [{ type: 'text', text: value }] });

  assert.deepEqual(client.getServerCapabilities()?.extensions?.['openai/mentions'], {
    searchTool: 'search_tabs', searchHint: 'Open Chrome tabs',
  });
  assert.equal(client.getServerVersion()?.title, 'Chrome IO Tabs');
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['js', 'js_reset', 'search_tabs', 'turn_ended']);
  assert.equal(tools.find(tool => tool.name === 'search_tabs')?.annotations?.readOnlyHint, true);
  assert.equal(tools.find(tool => tool.name === 'search_tabs')?.title, 'Open Chrome tabs');
  assert.deepEqual(await call('search_tabs', { query: '' }), { content: [], structuredContent: { items: [] } });
  assert.deepEqual(await js('console.log("stdio"); let n = 7; await cua.getState()', first),
    text('{"apps":[],"browsers":[]}'));
  assert.deepEqual(await js('nodeRepl.write(typeof n)', other), text('undefined'));
  assert.deepEqual(await js('nodeRepl.write(n); cua.marker = 42', second), text('7'));
  assert.deepEqual(await js('let n = 99; nodeRepl.write(n)'), text('99'));
  assert.equal((await call('js', { code: 'n=0', session_id: 'a' })).isError, true);
  assert.deepEqual(await js('nodeRepl.write(n)', second), text('7'));
  await call('js_reset', {}, second);
  assert.deepEqual(await js('nodeRepl.write([typeof n,cua.marker])', second), text('["undefined",42]'));
  assert.deepEqual(await js('nodeRepl.write(n)'), text('99'));

  const longCall = call('js', { code: 'await new Promise(r => setTimeout(r, 300)); nodeRepl.write("완료");' }, second);
  await delay(20);
  await Promise.all([hook('a', '1', 'Interrupt'), hook('a', '2', 'Interrupt', other)]);
  assert.deepEqual(await longCall, text('완료'));
  const startTimer = 'let ticks = 0; setInterval(() => ++ticks, 5);';
  const stopped = 'let snapshot = ticks; await new Promise(r => setTimeout(r, 40)); nodeRepl.write(ticks === snapshot)';
  await Promise.all([js(startTimer, second), js(startTimer, other)]);
  await hook('a', '2', 'Stop');
  await hook('b', '2', 'SubagentStop', second);
  assert.deepEqual(await js(stopped, second), text('true'));
  assert.deepEqual(await js(stopped, other), text('true'));
  const subagent = js('while(true) {}', other);
  await delay(30);
  await hook('b', '2', 'Interrupt', other);
  assert.equal((await subagent).isError, true);

  const timeout = await call('js', { code: 'while (true) {}', timeout_ms: 100 });
  assert.equal(timeout.isError, true);
  assert.equal(timeout.content[0].type, 'text');
  assert.match(timeout.content[0].text, /100 ms execution timeout/);
  assert.deepEqual(await js('nodeRepl.write(typeof n)'), text('undefined'));
  const controller = new AbortController();
  const pending = call('js', { code: 'await new Promise(r => setTimeout(r, 30000))' }, undefined, controller.signal);
  await delay(30);
  controller.abort();
  await assert.rejects(pending);
  assert.deepEqual(await js('nodeRepl.write("재개")'), text('재개'));
  assert.deepEqual(errors, []);
});
