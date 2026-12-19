import type { BrowserDesktop as B } from './chrome-api.js';
import type { CdpEvent, Wire } from './contracts.js';

const domains = new Set(['Accessibility', 'Audits', 'CacheStorage', 'Console', 'CSS', 'Database', 'Debugger', 'DOM', 'DOMDebugger', 'DOMSnapshot', 'Emulation', 'Fetch', 'IO', 'Input', 'Inspector', 'Log', 'Network', 'Overlay', 'Page', 'Performance', 'Runtime', 'Storage', 'Target', 'Tracing', 'WebAudio', 'WebAuthn']);
const eventCapacity = 1000;
const logCapacity = 500;

type BufferedEvent = CdpEvent & { sequence: number };
type LogEntry = B.TabDevLogEntry;

/** @description 버퍼에서 지정한 커서 다음에 수신한 첫 이벤트의 위치 조회 */
function _firstEventAfter(events: BufferedEvent[], afterSequence: number): number {
  let low = 0;
  let high = events.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (events[middle].sequence <= afterSequence) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function createDevtools(wire: Wire, tabId: number, ignoreEvent?: (event: CdpEvent) => boolean): {
  cdp: B.Capabilities.Tab_Cdp.CdpTabCapability;
  dev: B.TabDevAPI;
  onCdp(listener: (event: CdpEvent) => void): () => void;
  dispose(): void;
} {
  const events: BufferedEvent[] = [];
  const logs: LogEntry[] = [];
  const sessions = new Map<string, string>();
  const targets = new Map<string, string>();
  const listeners = new Set<(event: CdpEvent) => void>();
  const waiters = new Map<(event: BufferedEvent) => void, () => void>();
  let sequence = 0;

  const unsubscribe = wire.subscribe(message => {
    if (message.event !== 'cdp' || message.params.source.tabId !== tabId) return;
    const incoming = message.params as CdpEvent;
    if (ignoreEvent?.(incoming)) return;
    const source = { ...incoming.source };
    if (source.sessionId && !source.targetId) source.targetId = sessions.get(source.sessionId);
    const event: CdpEvent = { method: incoming.method, params: incoming.params, source };
    if (event.method === 'Target.attachedToTarget') {
      const { sessionId, targetInfo } = event.params;
      sessions.set(sessionId, targetInfo.targetId);
      targets.set(targetInfo.targetId, sessionId);
    } else if (event.method === 'Target.detachedFromTarget') {
      const sessionId = event.params.sessionId as string;
      const targetId = sessions.get(sessionId);
      if (targetId && targets.get(targetId) === sessionId) targets.delete(targetId);
      sessions.delete(sessionId);
    }
    const bufferedEvent = { ...event, sequence: ++sequence };
    events.push(bufferedEvent);
    if (events.length > eventCapacity) events.shift();

    if (event.method === 'Runtime.consoleAPICalled' || event.method === 'Runtime.exceptionThrown') {
      const params = event.params;
      const exception = params.exceptionDetails;
      const consoleLevel: Record<string, LogEntry['level']> = { error: 'error', assert: 'error', warning: 'warn', warn: 'warn', debug: 'debug', info: 'info' };
      const level = exception ? 'error' : (consoleLevel[params.type] ?? 'log');
      const message = exception
        ? (exception.exception?.description ?? exception.text)
        : params.args.map((arg: Record<string, any>) => String(arg.value ?? arg.unserializableValue ?? arg.description ?? arg.type)).join(' ');
      const masked = message.replace(/\b(password|passwd|token|secret|api[_-]?key|authorization)(\s*[:=]\s*)([^\s,;]+)/gi, '$1$2[REDACTED]');
      const url = exception?.url ?? params.stackTrace?.callFrames?.[0]?.url;
      logs.push({ level, message: masked, timestamp: new Date(params.timestamp ?? Date.now()).toISOString(), ...(url ? { url } : {}) });
      if (logs.length > logCapacity) logs.shift();
    }
    for (const listener of listeners) listener(event);
    for (const wake of waiters.keys()) wake(bufferedEvent);
  });

  const cdp: B.Capabilities.Tab_Cdp.CdpTabCapability = {
    async send(method, params = {}, options) {
      if (!domains.has(method.split('.')[0])) throw new Error(`CDP domain is not allowed: ${method}`);
      let sessionId = options?.target?.sessionId;
      if (options?.target?.targetId) {
        sessionId = targets.get(options.target.targetId);
        if (!sessionId) throw new Error(`No connected CDP target found: ${options.target.targetId}`);
      }
      if (sessionId && ![...targets.values()].includes(sessionId)) throw new Error(`No connected CDP session found: ${sessionId}`);
      return wire.call('cdp.send', { tabId, method, params, ...(sessionId ? { sessionId } : {}) }, options?.timeoutMs);
    },
    async readEvents(options = {}) {
      const { limit = 1000, methods, target, timeoutMs = 0 } = options;
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('limit must be an integer between 1 and 1000.');
      if (methods && methods.length === 0) throw new Error('methods cannot be empty.');
      const after = options.afterSequence ?? sequence;
      const matches = (event: BufferedEvent) => event.sequence > after &&
        (!methods || methods.includes(event.method)) &&
        (!target || (target.sessionId ? event.source.sessionId === target.sessionId : event.source.targetId === target.targetId));
      if (timeoutMs > 0) {
        let hasMatch = false;
        for (let index = _firstEventAfter(events, after); index < events.length; index++) {
          if (matches(events[index])) {
            hasMatch = true;
            break;
          }
        }
        if (!hasMatch) {
          await new Promise<void>(resolve => {
            const finish = () => { clearTimeout(timer); waiters.delete(check); resolve(); };
            const check = (event: BufferedEvent) => { if (matches(event)) finish(); };
            const timer = setTimeout(finish, timeoutMs);
            waiters.set(check, finish);
          });
        }
      }
      const page: BufferedEvent[] = [];
      let hasMore = false;
      for (let index = _firstEventAfter(events, after); index < events.length; index++) {
        const event = events[index];
        if (!matches(event)) continue;
        if (page.length === limit) {
          hasMore = true;
          break;
        }
        page.push(event);
      }
      return {
        cursor: hasMore ? page[page.length - 1].sequence : sequence,
        events: page,
        hasMore,
        truncated: events.length > 0 && after < events[0].sequence - 1,
      };
    },
  };

  return {
    cdp,
    dev: {
      async logs(options = {}) {
        const levels = options.levels?.map(level => level === 'warning' ? 'warn' : level);
        const filtered = logs.filter(log => (!levels || levels.includes(log.level)) && (!options.filter || log.message.includes(options.filter)));
        return options.limit === undefined ? filtered : options.limit <= 0 ? [] : filtered.slice(-options.limit);
      },
    },
    onCdp(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    dispose() { unsubscribe(); listeners.clear(); for (const finish of waiters.values()) finish(); },
  };
}
