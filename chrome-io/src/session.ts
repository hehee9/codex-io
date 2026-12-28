import type { BrowserDesktop as B, CuaWrapper as C } from './chrome-api.js';
import type { NativeTab, Output, Wire } from './contracts.js';
import { createCapabilities } from './capabilities.js';
import { readBackground } from './content.js';
import { findOnSite } from './site-search.js';
import type { LocalTab, openTab } from './tab.js';
import { connect, discover } from './wire.js';

const guide = [
  'Chrome IO: cua.listTabs(), cua.getTab(id, {browser:"chrome"}), cua.createBrowserTab("chrome", url).',
  'When multiple profiles are available, use the id returned by cua.listBrowsers() instead of "chrome".',
  'tab.ax.write() outputs changes; tab.ax.write("state",{disableDiffing:true}) outputs the full accessibility state.',
  'Available APIs include tab.playwright, tab.cua, tab.dom_cua, tab.dev.logs(), and tab.capabilities.get("cdp" or "pageAssets").',
  'To read a tab without taking control of it, use browser.user.getTabContext(id). To read multiple URLs, use browser.tabs.content({urls,contentType:"text"}).',
  'To leave a new tab open, call tab.markDeliverable() for a deliverable or tab.markHandoff() for a tab to continue using next turn.',
].join('\n');

type Handle = Awaited<ReturnType<typeof openTab>>;
type Profile = ReturnType<typeof _profile>;
type ContextMessage = Extract<B.BrowserUserTabContext, { kind: 'text' }> |
  (Omit<Extract<B.BrowserUserTabContext, { kind: 'document' }>, 'data'> & { base64: string });

/** @description 스킴을 생략한 도메인과 포트에 HTTPS 적용 */
function _url(address: string): string {
  const value = address.trim();
  if (!value) throw new Error('Enter an address.');
  return new URL(/^(?:[a-z][\w+.-]*:\/\/|about:|data:|blob:)/i.test(value) ? value : 'https://' + value).href;
}
function _info(tab: NativeTab): B.TabInfo {
  const id = String(tab.id);
  return { id, providerTabId: id, title: tab.title, url: tab.url };
}
function _one<T>(matches: T[], label: string): T {
  if (!matches.length) throw new Error('Could not find ' + label + '.');
  if (matches.length !== 1) throw new Error('Multiple matches for ' + label + '. Specify an exact ID from the list.');
  return matches[0];
}
/** @description 운영체제 클립보드와 독립적인 대화별 복사 영역 */
function _clipboard(): B.TabClipboardAPI {
  let items: B.TabClipboardItem[] = [];
  return {
    async read() { return structuredClone(items); },
    async write(value) { items = structuredClone(value); },
    async writeText(text) { items = [{ entries: [{ mimeType: 'text/plain', text }] }]; },
    async readText() {
      const entry = items.flatMap(item => item.entries).find(item => item.mimeType === 'text/plain');
      if (!entry) return '';
      return entry.text ?? Buffer.from(entry.base64!, 'base64').toString('utf8');
    },
  };
}


/** @description 같은 대화와 프로필에서만 디버거 연결 재사용 */
function _profile(wire: Wire, output: Output, clipboard: B.TabClipboardAPI) {
  const handles = new Map<number, Handle>();
  const attaching = new Map<number, Promise<Handle>>();
  const { capabilities, applyViewport } = createCapabilities(wire, () =>
    [...handles].filter(([, handle]) => handle.connected).map(([id]) => id));
  const info: C.BrowserInfo = {
    id: wire.profileId, name: 'Chrome', family: 'chrome', type: 'extension',
    metadata: { extensionInstanceId: wire.profileId },
  };
  const list = () => wire.call<NativeTab[]>('tabs.list');

  async function _dispose(id: number) {
    const old = handles.get(id);
    handles.delete(id);
    if (old) await old.dispose();
  }
  async function _attach(native: NativeTab) {
    await _dispose(native.id);
    const { openTab } = await import('./tab.js');
    const handle: Handle = await openTab(wire, native, output, clipboard, async pdfUrl => {
      const current = await _byId(String(native.id));
      if (current.claimStatus !== 'thisSession' || current.url !== pdfUrl) {
        throw new Error('The tab URL or control status changed while opening the PDF.');
      }
      await claim(current);
      const replacement = handles.get(native.id);
      if (!replacement?.connected) throw new Error('Could not reconnect to the tab that opened the PDF.');
      await replacement.page.waitForLoadState('load');
      if (replacement.page.url() !== pdfUrl) {
        throw new Error('The tab URL changed while loading the PDF.');
      }
      // 호출자가 보관한 탭 참조는 유지하고 새 디버거에 종속된 기능만 교체
      replacement.tab = Object.assign(handle.tab, replacement.tab);
      replacement.rebindCapture(handle.tab);
    });
    handles.set(native.id, handle);
    await applyViewport(native.id);
    return handle;
  }
  async function claim(native: NativeTab): Promise<LocalTab> {
    const handle = handles.get(native.id);
    if (handle?.connected) return handle.tab;
    if (native.claimStatus === 'otherSession') throw new Error('This tab is controlled by another conversation.');
    let pending = attaching.get(native.id);
    if (!pending) {
      pending = _attach(native).finally(() => attaching.delete(native.id));
      attaching.set(native.id, pending);
    }
    return (await pending).tab;
  }
  async function _byId(id: string) {
    return _one((await list()).filter(tab => String(tab.id) === id), 'the Chrome tab');
  }
  async function _resolve(ref?: string | B.BrowserUserTabInfo) {
    if (ref === undefined) {
      const active = (await list()).find(item => item.active);
      if (!active) throw new Error('There is no active Chrome tab.');
      return active;
    }
    const native = await _byId(typeof ref === 'string' ? ref : ref.id);
    if (typeof ref !== 'string' && ((ref.url !== undefined && ref.url !== native.url) ||
        (ref.title !== undefined && ref.title !== native.title))) throw new Error('Tab information has changed. Refresh the list.');
    return native;
  }
  async function create(options: C.CreateBrowserTabOptions = {}) {
    const native = await wire.call<NativeTab>('tabs.new', options);
    return claim(native);
  }
  async function _clear() {
    await Promise.all([...handles.keys()].map(_dispose));
  }
  wire.subscribe(({ event, params }) => {
    if (event === 'removed' || event === 'detach') void _dispose(params.tabId);
    if (event === 'disconnect') void _clear();
  });

  const browser = {
    browserId: info.id, capabilities,
    documentation: async () => guide,
    nameSession: (name: string) => wire.call<void>('session.name', { name }),
    listWindows: () => wire.call<B.BrowserWindowInfo[]>('windows.list'),
    history: (options: B.BrowserHistoryOptions = {}) => wire.call<B.BrowserHistoryEntry[]>('history', options),
    user: {
      async openTabs(): Promise<B.BrowserUserTabInfo[]> {
        return (await list()).sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0)).map(tab => ({
          ..._info(tab), tabGroup: tab.tabGroup,
          lastOpened: tab.lastAccessed === undefined ? undefined : new Date(tab.lastAccessed).toISOString(),
        }));
      },
      async claimTab(ref: string | B.BrowserUserTabInfo) {
        return claim(await _resolve(ref));
      },
      async getTabContext(ref?: string | B.BrowserUserTabInfo): Promise<B.BrowserUserTabContext> {
        const directId = typeof ref === 'string' && /^(0|[1-9]\d*)$/.test(ref) ? Number(ref) : undefined;
        const tabId = directId !== undefined && directId <= 2_147_483_647 && String(directId) === ref
          ? directId : (await _resolve(ref)).id;
        const snapshot = await wire.call<ContextMessage>('tabs.context', { tabId });
        if (snapshot.kind === 'text') return snapshot;
        const { base64, ...document } = snapshot;
        return { ...document, data: Buffer.from(base64, 'base64') };
      },
    },
    tabs: {
      content(options: B.TabsContentOptions) {
        return readBackground(options, wire, async native => (await _attach(native)).page, _url);
      },
      async get(id: string) { return claim(await _byId(id)); },
      async list() { return (await list()).map(_info); },
      new: (window?: C.BrowserWindowSelection) => create({ window }),
      async selected() {
        const tab = (await list()).find(item => item.active);
        return tab && claim(tab);
      },
    },
  };
  return {
    info, wire, browser, list, claim, create,
    async endTurn() {
      if (wire.connected) await wire.call('tabs.end');
      await _clear();
    },
    async close() {
      wire.close();
      await _clear();
    },
  };
}


/** @description 연결 가능한 Chrome 프로필 조회, 탭 선택, 최초 관찰 및 턴 종료 */
export function createSession(output: Output) {
  const clipboard = _clipboard();
  const profiles = new Map<string, Promise<Profile>>();
  const documented = new Set<string>();

  async function _connect(id: string): Promise<Profile> {
    const wire = await connect(id);
    wire.subscribe(({ event }) => {
      if (event === 'disconnect') profiles.delete(id);
    });
    return _profile(wire, output, clipboard);
  }
  async function _inventory() {
    const errors: string[] = [];
    const online: Profile[] = [];
    for (const id of await discover()) {
      if (!profiles.has(id)) profiles.set(id, _connect(id));
      try {
        online.push(await profiles.get(id)!);
      } catch (error) {
        profiles.delete(id);
        const failure = error as NodeJS.ErrnoException;
        if (failure.code !== 'ENOENT') errors.push(id + ': ' + failure.message);
      }
    }
    return { online, errors };
  }
  async function _select(id?: string): Promise<Profile> {
    const { online, errors } = await _inventory();
    if (!online.length) throw new Error(errors.join('\n') || 'No Chrome profiles are connected. Make sure the Chrome IO extension is enabled.');
    return _one(online.filter(p => !id || id === 'chrome' || p.info.id === id), 'the Chrome profile');
  }
  async function _docs(profile: Profile) {
    if (!documented.has(profile.info.id)) {
      documented.add(profile.info.id);
      await output.write(guide);
    }
  }
  async function _observe(profile: Profile, tab: LocalTab) {
    await _docs(profile);
    const url = await tab.url();
    await output.write('windowId: ' + tab.windowId + ' / tabId: ' + tab.id);
    if (url === 'about:blank') return tab;
    const { frameTree } = await profile.wire.call<{ frameTree: { frame: { mimeType: string } } }>(
      'cdp.send', { tabId: Number(tab.id), method: 'Page.getFrameTree' },
    );
    // PDF 뷰어는 로드 후에도 하위 프레임을 교체하므로 최초 관찰에는 문서 정보만 표시
    if (frameTree.frame.mimeType === 'application/pdf') {
      await output.write(`Title: ${await tab.title()}\nURL: ${url}`);
    } else {
      await tab.getAXState({ disableDiffing: true });
    }
    return tab;
  }

  const cua = {
    async getState({ emit = true }: C.ObservationOptions = {}): Promise<C.State> {
      const { online, errors } = await _inventory();
      const browsers = await Promise.all(online.map(async profile => {
        if (emit) await _docs(profile);
        let tabs: B.TabInfo[] = [];
        try { tabs = await profile.browser.tabs.list(); }
        catch (error) { errors.push(profile.info.id + ': ' + (error as Error).message); }
        return { ...profile.info, tabs };
      }));
      const state = { apps: [], browsers, ...(errors.length ? { errors } : {}) };
      if (emit) await output.write(state);
      return state;
    },
    async listBrowsers({ emit = true }: C.ObservationOptions = {}) {
      const { online } = await _inventory();
      const items = online.map(profile => profile.info);
      if (emit) await output.write(items);
      return items;
    },
    async listTabs({ browser, emit = true }: C.BrowserOptions & C.ObservationOptions = {}) {
      const profiles = browser ? [await _select(browser)] : (await _inventory()).online;
      const tabs = (await Promise.all(profiles.map(async p =>
        (await p.list()).map(t => ({ ..._info(t), browserId: p.info.id }))))).flat();
      if (emit) await output.write(tabs);
      return tabs;
    },
    async getBrowser({ id, extensionInstanceId, url }: C.GetBrowserOptions = {}) {
      if (id && extensionInstanceId) throw new Error('Specify either id or extensionInstanceId, not both.');
      if (url !== undefined) _url(url);
      const profile = await _select(id ?? extensionInstanceId);
      await _docs(profile);
      return profile.browser;
    },
    async createBrowserTab(id: string, url?: string, options?: C.CreateBrowserTabOptions) {
      const address = _url(url ?? 'about:blank');
      const profile = await _select(id);
      const tab = await profile.create(options);
      if (address !== 'about:blank') await tab.goto(address);
      return _observe(profile, tab);
    },
    async findOnSite({ site, query, sessionName, browser = 'chrome', keep }: C.FindOnSiteOptions) {
      if (keep !== undefined && typeof keep !== 'boolean') throw new Error('keep must be a boolean.');
      if (typeof site !== 'string' || !site.trim()) throw new Error('site must be a non-empty string.');
      if (typeof query !== 'string' || !query.trim()) throw new Error('query must be a non-empty string.');
      if (typeof sessionName !== 'string' || !sessionName.trim()) {
        throw new Error('sessionName must be a non-empty string.');
      }
      const address = _url(site);
      if (!['http:', 'https:'].includes(new URL(address).protocol)) {
        throw new Error('site must be an HTTP or HTTPS URL.');
      }
      const profile = await _select(browser);
      const tab = await profile.create({ visible: false, sessionName });
      const result = await findOnSite(tab, address, query);
      let kept = false;
      if (keep === true && result.status === 'found') {
        await tab.markDeliverable();
        kept = true;
      }
      await output.write({ tabId: tab.id, ...result, ...(kept ? { kept: true } : {}) });
      return tab;
    },
    async getTab(ref: C.TabReference, options: C.BrowserOptions = {}) {
      let id = options.browser;
      let matches: (t: NativeTab) => boolean;
      if (typeof ref === 'string') {
        matches = t => String(t.id) === ref;
      } else if ('url' in ref) {
        if (!id) throw new Error('Specify browser when selecting a tab by URL.');
        const url = new URL(ref.url).href;
        matches = t => t.url === url;
      } else {
        const mention = new URL(ref.mention);
        const isWrappedReference = mention.protocol === 'mcp-resource:';
        let reference = mention;
        if (isWrappedReference) {
          if (mention.hostname !== 'chrome_io') throw new Error('Invalid Chrome tab reference.');
          reference = new URL(decodeURIComponent(mention.pathname.slice(1)));
        }
        const query = reference.searchParams;
        id = query.get('browserId') ?? undefined;
        const isChromeIOReference = reference.username === 'chrome-io' && reference.hostname === 'chrome-io-local';
        if (reference.protocol !== 'plugin:' || query.get('mention') !== 'tab-v1' || !id || id === 'chrome' ||
            (isWrappedReference && !isChromeIOReference)) {
          throw new Error('Invalid Chrome tab reference.');
        }
        // Chrome IO 탭은 프로필, 네이티브 ID, 정확한 주소로 식별해 변경되는 제목은 비교하지 않습니다.
        matches = t => String(t.id) === query.get('tabId') && t.url === query.get('url') &&
          (isChromeIOReference || t.title === query.get('title'));
      }
      const profile = await _select(id);
      const tab = await profile.claim(_one((await profile.list()).filter(matches), 'the requested tab'));
      return _observe(profile, tab);
    },
    async rewriteDocumentation() { if (documented.size) await output.write(guide); },
    browsers: {
      list: () => cua.listBrowsers({ emit: false }),
      get: (id: string) => cua.getBrowser({ id }),
      getDefault: () => cua.getBrowser(),
      getForUrl: (url: string) => cua.getBrowser({ url }),
    },
  };

  return {
    cua,
    async endTurn() { await Promise.all([...profiles.values()].map(async profile => (await profile).endTurn())); },
    async close() { await Promise.all([...profiles.values()].map(async profile => (await profile).close())); },
  };
}
