/** @description 대화별 Computer IO JavaScript 도구를 제공하는 stdio MCP 서버 */

import { McpServer, type RequestMeta } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod';
import type { JsInput } from './computer-api.js';
import { Session } from './session.js';

const siteSearchInstruction = [
  'To open or show by site and topic in foreground Chrome (no direct link), first run `nodeRepl.write(await sky.find_on_site({site:domain,query,include_screenshot:true}))`.',
  'Use the actual hostname or HTTP(S) URL for `domain`, not a display name, and the topic for `query`. Omit `include_screenshot` for text-only lookup. If given the exact document URL, open it directly.',
].join(' ');

const connection = Symbol('stdio');
const id = z.string().min(1);
const turnMetadata = z.object({
  thread_id: id.optional(), session_id: id.optional(), turn_id: id.optional(), parent_thread_id: id.nullish(),
});
const leaseParams = z.object({ leaseId: id });

/** @description 요청 메타데이터에서 대화 식별 */
function _identity(meta?: RequestMeta) {
  const raw = meta?.['x-codex-turn-metadata'];
  const turn = turnMetadata.parse(typeof raw === 'string' ? JSON.parse(raw) : raw ?? {});
  const threadId = meta?.threadId ?? turn.thread_id ?? turn.session_id ?? meta?.sessionId;
  return { key: threadId === undefined ? connection : id.parse(threadId), turnId: turn.turn_id };
}

/** @description stdio 연결별 MCP 서버와 상태 생성 */
function _createServer() {
  const server = new McpServer({ name: 'computer-io', version: '1.2.5' }, {
    capabilities: { extensions: { 'codex/connection-lease': {} } },
    instructions: [
      siteSearchInstruction,
      'Use Computer IO by default when the user explicitly requests Windows UI control, including via an app mention. The user need not name the tool. Use js with the built-in sky API.',
      'The site lookup selects and activates the window itself. Otherwise start with sky.list_windows() and activate the selected app window before physical input. For taskbar or tray clicks and icon drags, use sky.list_windows({include_taskbar:true}) without activation. Batch verified actions in one call.',
    ].join(' '),
  });
  const sessions = new Map<string | symbol, Session>();
  const leases = new Map<string, Map<string | symbol, Session>>();

  /** @description 대화별 실행 세션 획득 */
  function _session(key: string | symbol, meta?: RequestMeta) {
    const leaseId = meta?.['codex/connectionLease'];
    const scopedSessions = leaseId === undefined ? sessions : leases.get(id.parse(leaseId));
    if (!scopedSessions) throw new Error('Unknown or released connection lease');
    let session = scopedSessions.get(key);
    if (!session) {
      session = new Session(typeof key === 'string' ? key : undefined);
      scopedSessions.set(key, session);
    }
    return session;
  }

  server.server.setRequestHandler('codex/connection/open', { params: leaseParams }, ({ leaseId }) => {
    if (leases.has(leaseId)) throw new Error('Connection lease already open');
    leases.set(leaseId, new Map());
    return {};
  });
  server.server.setRequestHandler('codex/connection/release', { params: leaseParams }, async ({ leaseId }) => {
    const scopedSessions = leases.get(leaseId);
    if (!scopedSessions) throw new Error('Unknown or released connection lease');
    leases.delete(leaseId);
    await Promise.all([...scopedSessions.values()].map(session => session.close()));
    return {};
  });

  server.registerTool('js', {
    description: [
      siteSearchInstruction,
      'Use this tool by default for explicit Windows UI control requests, including Computer IO app mentions (plugin://computer-io@computer-io-local?app=...). For process: paths match the decoded executable to window.app.',
      'Persistent JavaScript, top-level await. sky and nodeRepl are ready. Site lookup activates the sole main Chrome window and uses Windows input and accessibility in a new tab. If several main Chrome windows are open, select one and pass its window record. Use a found result as evidence that the section is visible; inspect a review result before continuing. The new tab stays open.',
      'With include_screenshot:true, a found result emits a crop of the confirmed heading and body in the same call, separately from the JSON, which includes the current window title. From functions.exec, forward image blocks with image(c) and text blocks with text(c.text).',
      'For app windows, select the exact window object from await sky.list_windows() by app and title. Before physical input, await sky.activate_window({window}) yourself, then await sky.get_window_state({window}) for a fresh screenshot.',
      'For taskbars, use await sky.list_windows({include_taskbar:true}) (default false) and filter by window.taskbar: "primary" or "secondary". After opening hidden icons, list again with the flag for "overflow". On these windows, use await sky.get_window_state({window}) without activation. Use visible window-relative points from the fresh screenshot to click (mouse_button:"right" for right-click) or drag icons.',
      'Use await sky.drag({window,from_x,from_y,to_x,to_y,screenshotId}). For a drop in another window, add to_window and toScreenshotId. Keep the source in the foreground unless it is a confirmed taskbar window. Both endpoints must be visible, each relative to its own window.',
      'Use await sky.click({window,x,y}), sky.press_key({window,key}), sky.type_text({window,text}). Await each operation. For UI controls use sky.wait_for({window,target:{name}}) and sky.click({window,target:{name}}).',
      'When you know how to check the result, keep the input, any local wait for the expected state, and the relevant screenshot or UI result in the same js call. Prefer an observable control, pixel, or visual condition over a guessed fixed delay. For visual feedback, use sky.wait_for_change({window,after_id:image.id}) with the latest pre-input screenshot ID. A visual change is a cue to inspect the result, not proof of success. Inspect an uncertain outcome before repeating input.',
      'For repeated visual tasks, sample stable controls with await sky.read_pixels({window,points:[{x,y}]}) returning 0xRRGGBB numbers. Use sky.wait_for_pixels({window,points,match:colors=>boolean,timeout_ms}) to wait locally. Batch a verified loop through the next unknown state or approval, not one model call per action. Stop on user cancellation.',
      'Use nodeRepl.write(value) for text. get_window_state emits PNG automatically; pass region:{x,y,width,height} to crop or emit:false for local checks. Use await nodeRepl.emitImage(image.url) to emit a saved screenshot.',
      'When the next visual state is unknown and could change during reasoning or require repeated screenshots, call await nodeRepl.watch({window,region,max_frames:1}) before the action. Focus region on the result. The call returns after capturing the baseline.',
      'If the returned status has delivery === "local", each changed PNG is attached once to the current or next successful js result. After the action, await nodeRepl.waitForWatch() to include the first changed frame in that call if it arrives before the watch stops. Local delivery cannot interrupt inference.',
      'With the optional live launcher or a connected live host, changed frames arrive as tool results even between calls. They may interrupt inference and resume it in the same conversation, preserving the REPL, watch and remaining limits without cancelling running tools. Verify the outcome before repeating input. Manual interruption ends the watch. End early with await nodeRepl.stopWatch().',
    ].join(' '),
    inputSchema: z.strictObject({
      code: z.string().describe('JavaScript code to run'),
      timeout_ms: z.int().positive().max(2_147_483_647).optional().describe('Maximum execution time in milliseconds (default: 30000)'),
      title: z.string().optional().describe('Short description of the task in progress'),
    }),
  }, (input: JsInput, { mcpReq }) => {
    const { key, turnId } = _identity(mcpReq._meta);
    return _session(key, mcpReq._meta).run(input, mcpReq.signal, turnId);
  });

  server.registerTool('js_reset', {
    description: 'Use this tool to reset the Computer IO session for a Windows UI control task explicitly requested by the user. It cancels running and queued calls for that conversation and resets the JavaScript environment and observation data. It does not undo input already sent or close any apps.',
    inputSchema: z.strictObject({}),
  }, (_, { mcpReq }) => _session(_identity(mcpReq._meta).key, mcpReq._meta).reset());

  server.server.onclose = () => {
    for (const session of sessions.values()) void session.close().catch(error => console.error(error));
    sessions.clear();
    for (const scopedSessions of leases.values()) {
      for (const session of scopedSessions.values()) void session.close().catch(error => console.error(error));
    }
    leases.clear();
  };

  return server;
}

serveStdio(_createServer);
