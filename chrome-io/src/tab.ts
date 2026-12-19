import type { Dialog as PlaywrightDialog, Page } from 'playwright-core';
import type { BrowserDesktop as B, CuaWrapper } from './chrome-api.js';
import type { NativeTab, Output, TabContext, Wire } from './contracts.js';
import { createDevtools } from './devtools.js';
import { TabTransport } from './transport.js';
import { createDownloads } from './downloads.js';
import { createAX } from './ax.js';
import { createPlaywright } from './playwright.js';
import { createAssets, exportPDF } from './assets.js';
import { createInput } from './input.js';
import { _runDialogAction } from './dialog.js';
import { registerTabCapture } from './watch-capture.js';
import { renderWatchRaster } from './watch-raster.js';

type Capabilities = {
  get(id: 'cdp'): Promise<B.Capabilities.Tab_Cdp.CdpTabCapability>;
  get(id: 'pageAssets'): Promise<B.Capabilities.Tab_PageAssets.PageAssetsTabCapability>;
  get(id: string): Promise<unknown>;
  list(): Promise<B.CapabilityInfo[]>;
};

export type LocalTab = Omit<
  CuaWrapper.BoundTab,
  'content' | 'requestUserTakeover' | 'capabilities' | 'title' | 'url'
> & {
  title: Page['title'];
  url: () => Promise<ReturnType<Page['url']>>;
  content: Pick<B.ContentAPI, 'export'>;
  capabilities: Capabilities;
};

export async function openTab(
  wire: Wire, native: NativeTab, output: Output, clipboard: B.TabClipboardAPI,
  reattachPdf: (url: string) => Promise<void>,
): Promise<{
  tab: LocalTab; page: Page; rebindCapture(tab: LocalTab): void; dispose(): Promise<void>; readonly connected: boolean;
}> {
  const tabId = native.id;
  const transport = new TabTransport(wire, tabId);
  const tools = createDevtools(wire, tabId, ({ method, source }) =>
    method === 'Page.screencastFrame' && !source.sessionId && transport.ownsWatchFrames);
  let page: Page;
  try {
    page = await transport.open();
  } catch (error) {
    tools.dispose();
    await transport.close();
    await wire.call('tabs.detach', { tabId });
    throw error;
  }

  const ctx = {
    tabId, wire, page, output, clipboard,
    send: <T = any>(method: string, params?: Record<string, any>, options?: B.Capabilities.Tab_Cdp.CdpSendOptions) =>
      tools.cdp.send(method, params, options) as Promise<T>,
    withFrameUpdates: <T>(action: () => Promise<T>) => transport.withFrameUpdates(action),
    onCdp: tools.onCdp,
  } as TabContext;
  Object.assign(ctx, createDownloads(ctx));
  const { ax, surface } = createAX(ctx);
  const { cua, dom_cua } = createInput(ctx);
  const assets = createAssets(ctx);
  let currentDialog: PlaywrightDialog | undefined;
  const onDialog = (dialog: PlaywrightDialog) => { currentDialog = dialog; };
  page.on('dialog', onDialog);
  const offCdp = tools.onCdp(event => {
    if (event.method === 'Page.javascriptDialogClosed' && !event.source.sessionId) currentDialog = undefined;
  });

  /** @description Chrome이 PDF 뷰어로 전환하며 디버거만 종료한 경우 탐색 재실행 없이 연결 복원 */
  async function _navigate(action: () => Promise<unknown>) {
    let pdfUrl: string | undefined;
    let targetClosed = false;
    const unsubscribe = wire.subscribe(({ event, params }) => {
      if (event === 'cdp' && params.method === 'Page.frameNavigated' &&
          params.source.tabId === tabId && !params.source.sessionId) {
        const { frame } = params.params;
        if (!frame.parentId) pdfUrl = frame.mimeType === 'application/pdf' ? frame.url + (frame.urlFragment ?? '') : undefined;
      } else if ((event === 'detach' || event === 'removed') && params.tabId === tabId) {
        targetClosed = event === 'detach' && params.reason === 'target_closed';
      }
    });
    try {
      await _runDialogAction(page, action);
    } catch (error) {
      if (!targetClosed || !pdfUrl || !(error instanceof Error) ||
          !error.message.includes('Target page, context or browser has been closed')) throw error;
      await reattachPdf(pdfUrl);
    } finally {
      unsubscribe();
    }
  }

  const tab: LocalTab = {
    id: String(tabId), windowId: String(native.windowId), ax, cua, dom_cua, clipboard,
    dev: tools.dev, playwright: createPlaywright(ctx), ...surface,
    content: { export: () => exportPDF(ctx) },
    capabilities: {
      async get(id: string): Promise<any> {
        if (id === 'cdp') return tools.cdp;
        if (id === 'pageAssets') return assets;
        throw new Error(`Unsupported tab capability: ${id}`);
      },
      async list() {
        return [
          { id: 'cdp', description: 'Chrome DevTools Protocol commands and events' },
          { id: 'pageAssets', description: 'List and export page assets' },
        ];
      },
    },
    back: () => _navigate(() => page.goBack()),
    forward: () => _navigate(() => page.goForward()),
    goto: (url, options) => _navigate(() => page.goto(url, options)),
    reload: () => _navigate(() => page.reload()),
    async close() { await wire.call('tabs.close', { tabId }); },
    async markHandoff() { await wire.call('tabs.mark', { tabId, mark: 'handoff' }); },
    async markDeliverable() { await wire.call('tabs.mark', { tabId, mark: 'deliverable' }); },
    async getJsDialog(): Promise<B.Dialog | undefined> {
      const dialog = currentDialog;
      if (!dialog) return undefined;
      const dismiss = async () => { await dialog.dismiss(); if (currentDialog === dialog) currentDialog = undefined; };
      switch (dialog.type()) {
        case 'alert': return { type: 'alert', dismiss };
        case 'beforeunload': return { type: 'beforeunload', dismiss };
        case 'confirm': return { type: 'confirm', dismiss, accept: async () => { await dialog.accept(); if (currentDialog === dialog) currentDialog = undefined; } };
        case 'prompt': return { type: 'prompt', dismiss, accept: async text => { await dialog.accept(text); if (currentDialog === dialog) currentDialog = undefined; } };
      }
    },
    screenshot: options => page.screenshot({ type: 'jpeg', clip: options?.clip, fullPage: options?.fullPage }),
    title: () => page.title(),
    async url() { return page.url(); },
  };
  const captureRegistration = registerTabCapture(tab, {
    page, profileId: wire.profileId, tabId,
    isConnected: () => transport.connected,
    watchFrames: listener => transport.watchFrames(listener),
    renderRaster: (frame, clip) => renderWatchRaster(page, frame, clip),
  });

  return {
    tab, page,
    rebindCapture(tab) { captureRegistration.rebind(tab); },
    get connected() { return transport.connected; },
    async dispose() {
      try { await captureRegistration.dispose(); }
      finally {
        page.off('dialog', onDialog);
        offCdp();
        tools.dispose();
        await transport.close();
      }
    },
  };
}
