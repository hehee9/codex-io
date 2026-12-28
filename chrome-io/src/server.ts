/** @description Codex 스레드별 Chrome JavaScript 실행 도구와 턴 종료 훅을 제공하는 stdio MCP 서버 */

import { McpServer, type RequestMeta } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { filterMentionTabs, listMentionTabs, tabMentionUri } from './mention-tabs.js';
import { RuntimeThread } from './runtime-thread.js';

const siteSearchInstructions = [
  'To open or show a document given only a site and topic, first call `const tab = await cua.findOnSite({site:siteUrl,query,sessionName,keep:true})`.',
  'Use a hostname or HTTP(S) URL, not a display name. Omit `keep` for temporary research tabs.',
  'The call prints the result automatically. Only a verified and kept result emits `kept:true`; no separate marking is needed. On `review`, inspect the returned temporary tab.',
  "Use a short session name in the user's language, starting with a relevant emoji.",
].join(' ');
const mentionInstructions = 'For Chrome tab @mentions, pass the full `plugin://chrome-io@chrome-io-local?mention=tab-v1&...` or `mcp-resource://chrome_io/...` link unchanged to `cua.getTab({mention: link})`. If the tab is stale, do not substitute another tab.';
const connection = Symbol('stdio');
type Threads = Map<string | symbol, RuntimeThread>;
const id = z.string().min(1);
const turnMetadata = z.object({
  thread_id: id.optional(), session_id: id.optional(), turn_id: id.optional(), parent_thread_id: id.nullish(),
});
const leaseParams = z.object({ leaseId: id });

/** @description 도구 인수가 아닌 Codex 요청 메타데이터에서 대화와 턴 식별 */
function _identity(meta?: RequestMeta) {
  const raw = meta?.['x-codex-turn-metadata'];
  const turn = turnMetadata.parse(typeof raw === 'string' ? JSON.parse(raw) : raw ?? {});
  const threadId = meta?.threadId ?? turn.thread_id ?? turn.session_id ?? meta?.sessionId;
  return {
    key: threadId === undefined ? connection : id.parse(threadId),
    turnId: turn.turn_id,
    parent: turn.parent_thread_id ?? undefined,
  };
}
function _threads(
  meta: RequestMeta | undefined,
  legacyThreads: Threads,
  leases: Map<string, Threads>,
): Threads {
  const lease = meta?.['codex/connectionLease'];
  if (lease === undefined) return legacyThreads;
  const leaseId = id.parse(lease);
  const threads = leases.get(leaseId);
  if (!threads) throw new Error('Unknown or released connection lease');
  return threads;
}
function _thread(
  meta: RequestMeta | undefined,
  legacyThreads: Threads,
  leases: Map<string, Threads>,
) {
  const threads = _threads(meta, legacyThreads, leases);
  const { key, turnId, parent } = _identity(meta);
  let thread = threads.get(key);
  if (!thread) {
    thread = new RuntimeThread(parent, typeof key === 'string' ? key : undefined);
    threads.set(key, thread);
  }
  return { thread, turnId };
}

function _createServer() {
  const legacyThreads: Threads = new Map();
  const leases = new Map<string, Threads>();
  const server = new McpServer({ name: 'chrome-io', title: 'Chrome IO Tabs', version: '1.2.4' }, {
    instructions: `${siteSearchInstructions} ${mentionInstructions}`,
    capabilities: { extensions: {
      'codex/connection-lease': {},
      'openai/mentions': { searchTool: 'search_tabs', searchHint: 'Open Chrome tabs' },
    } },
  });
  server.server.setRequestHandler('codex/connection/open', { params: leaseParams }, ({ leaseId }) => {
    if (leases.has(leaseId)) throw new Error('Connection lease already open');
    leases.set(leaseId, new Map());
    return {};
  });
  server.server.setRequestHandler('codex/connection/release', { params: leaseParams }, async ({ leaseId }) => {
    const threads = leases.get(leaseId);
    if (!threads) throw new Error('Unknown or released connection lease');
    leases.delete(leaseId);
    await Promise.all([...threads.values()].map(thread => thread.close()));
    return {};
  });

  server.registerTool('search_tabs', {
    title: 'Open Chrome tabs',
    description: 'Search open Chrome tabs for mentions.',
    annotations: { readOnlyHint: true },
    inputSchema: z.strictObject({ query: z.string() }),
  }, async ({ query }) => ({
    content: [],
    structuredContent: {
      items: filterMentionTabs(await listMentionTabs(), query).map(tab => ({
        type: 'resource_link', name: tab.title || tab.url, description: tab.url, uri: tabMentionUri(tab),
      })),
    },
  }));
  server.registerTool('js', {
    description: [
      'Persistent JavaScript environment for controlling Chrome.',
      siteSearchInstructions,
      mentionInstructions,
      'Keep the tab the user is viewing and interact within that tab. Work on independent tabs in parallel, and combine permitted actions and completion checks in a single call until the next decision or approval is needed.',
      'Top-level await is supported. Use cua.getState() when you need a list of browsers and tabs. Use nodeRepl.write(value), await nodeRepl.emitImage(image), and await nodeRepl.emitAudio(dataUrl) to output results.',
      'If you know which result element to verify, call await tab.goto(url, {waitUntil:"commit"}), then wait for that element in the same call and read only what you need to verify it. commit alone is not a completion criterion. waitUntil supports commit, domcontentloaded, and load, and defaults to load. Wait for known conditions using an element or URL.',
      'If you need to inspect the screen repeatedly or it may change while you are reasoning, set clip to the result area and call await nodeRepl.watch({tab,clip,max_frames:1}) before interacting. The call returns after capturing the baseline.',
      'If the returned status has delivery === "local", each changed JPEG is attached once to the current or next successful js result. After the action, await nodeRepl.waitForWatch() to include the first changed frame in that call if it arrives before the watch stops. Local delivery cannot interrupt inference.',
      'With the optional live launcher or a connected live host, changed frames arrive as tool results even between calls. They may interrupt inference and resume it in the same conversation, preserving the tab, JavaScript state and watch without cancelling running tools. Verify the outcome before repeating input. Manual interruption ends the watch. End early with await nodeRepl.stopWatch().',
    ].join(' '),
    inputSchema: z.strictObject({
      code: z.string(),
      timeout_ms: z.int().positive().max(2_147_483_647).optional().describe('Maximum execution time in milliseconds (default: 30000)'),
      title: z.string().optional().describe('Short description of the task in progress'),
    }),
  }, ({ code, timeout_ms }, { mcpReq: { _meta, signal } }) => {
    const { thread, turnId } = _thread(_meta, legacyThreads, leases);
    return thread.run({ type: 'js', code, timeout_ms, meta: _meta }, turnId, signal);
  });
  server.registerTool('js_reset', {
    description: 'Reset only the JavaScript environment, leaving open Chrome tabs and browser connections intact.',
    inputSchema: z.strictObject({}),
  }, (_, { mcpReq: { _meta, signal } }) => {
    const { thread, turnId } = _thread(_meta, legacyThreads, leases);
    return thread.run({ type: 'js_reset' }, turnId, signal);
  });
  server.registerTool('turn_ended', {
    description: 'For the Codex turn-end hook only. Cleans up temporary tabs and debugger connections used by the specified turn.',
    inputSchema: z.strictObject({
      session_id: id, turn_id: id, hook_event_name: z.enum(['Stop', 'Interrupt', 'SubagentStop']),
    }),
  }, async ({ session_id, turn_id, hook_event_name }, { mcpReq: { _meta } }) => {
    const threads = _threads(_meta, legacyThreads, leases);
    const sender = _identity(_meta);
    const target = threads.get(session_id);
    if (target && (sender.key === connection ||
        (sender.key === session_id && (!sender.turnId || sender.turnId === turn_id)) ||
        (hook_event_name === 'SubagentStop' && target.parentThreadId === sender.key))) {
      await target.endTurn(turn_id, hook_event_name === 'Interrupt');
    }
    if (hook_event_name === 'SubagentStop' && sender.key !== connection) {
      for (const other of [legacyThreads, ...leases.values()]) {
        if (other === threads) continue;
        const child = other.get(session_id);
        if (child?.parentThreadId === sender.key) await child.endTurn(turn_id, false);
      }
    }
    return { content: [] };
  });

  server.server.onclose = () => {
    for (const threads of [legacyThreads, ...leases.values()]) {
      for (const thread of threads.values()) void thread.close().catch(error => console.error(error));
      threads.clear();
    }
    leases.clear();
  };
  return server;
}

serveStdio(_createServer);
