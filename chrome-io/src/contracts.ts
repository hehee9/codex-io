import type { Locator, Page } from 'playwright-core';
import type { BrowserDesktop as B, McpCuaRepl as M } from './chrome-api.js';

export type Params = Record<string, any>;
export type Output = M.NodeReplHelper;
export type WireEvent = { event: string; params: Params };
export interface Wire {
  readonly profileId: string;
  readonly connected: boolean;
  call<T = any>(method: string, params?: Params, timeoutMs?: number): Promise<T>;
  subscribe(listener: (message: WireEvent) => void): () => void;
  close(): void;
}
export interface TabContext {
  readonly tabId: number;
  readonly wire: Wire;
  readonly page: Page;
  readonly output: Output;
  readonly clipboard: B.TabClipboardAPI;
  send<T = any>(method: string, params?: Params, options?: B.Capabilities.Tab_Cdp.CdpSendOptions): Promise<T>;
  withFrameUpdates<T>(action: () => Promise<T>): Promise<T>;
  onCdp(listener: (event: CdpEvent) => void): () => void;
  download(locator: Locator, timeoutMs?: number): Promise<string>;
  waitDownload(timeoutMs?: number): Promise<B.PlaywrightDownload>;
}
export type CdpEvent = {
  method: string;
  params: Params;
  source: { tabId: number; sessionId?: string; targetId?: string };
};
export type NativeTab = {
  id: number; windowId: number; active: boolean; title?: string; url?: string;
  lastAccessed?: number; groupId?: number; tabGroup?: string;
  claimStatus?: 'unclaimed' | 'thisSession' | 'otherSession';
};
