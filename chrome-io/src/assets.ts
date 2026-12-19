import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { BrowserDesktop as B } from './chrome-api.js';
import type { TabContext } from './contracts.js';

type Capability = B.Capabilities.Tab_PageAssets.PageAssetsTabCapability;
type Inventory = Awaited<ReturnType<Capability['list']>>;
type Asset = Inventory['assets'][number];
type BundleAsset = Awaited<ReturnType<Capability['bundle']>>['assets'][number];

function _kind(url: string, hint = ''): Asset['kind'] {
  const path = new URL(url).pathname.toLowerCase();
  if (hint === 'pdf' || /\.pdf$/.test(path)) return 'pdf';
  if (hint === 'font' || /\.(woff2?|ttf|otf|eot)$/.test(path)) return 'font';
  if (hint === 'image' || /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp)$/.test(path)) return 'image';
  if (hint === 'stylesheet' || /\.css$/.test(path)) return 'stylesheet';
  if (hint === 'video' || /\.(mp4|webm|mov|m4v|ogv)$/.test(path)) return 'video';
  if (hint === 'script' || /\.(m?js)$/.test(path)) return 'script';
  return 'other';
}

function _name(url: string, index: number): string {
  if (url.startsWith('data:') || url.startsWith('blob:')) return `asset-${index}`;
  const name = basename(new URL(url).pathname).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  return name || `asset-${index}`;
}

async function _readResource(ctx: TabContext, url: string): Promise<{data: Buffer; contentType: string | null}> {
  if (url.startsWith('file:')) {
    if (new URL(ctx.page.url()).href !== new URL(url).href) throw new Error('Only local files from the current tab can be exported.');
    return {data: await readFile(fileURLToPath(url)), contentType: null};
  }
  if (url.startsWith('blob:') || url.startsWith('data:')) {
    const result = await ctx.page.evaluate(async (resourceUrl) => {
      const response = await fetch(resourceUrl);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
      return { body: btoa(binary), contentType: response.headers.get('content-type') };
    }, url);
    return { data: Buffer.from(result.body, 'base64'), contentType: result.contentType };
  }
  const {frameTree} = await ctx.send<{frameTree: {frame: {id: string}}}>('Page.getFrameTree');
  const {resource} = await ctx.send<{resource: {
    success: boolean;
    netError?: number;
    netErrorName?: string;
    httpStatusCode?: number;
    stream?: string;
    headers?: Record<string, string>;
  }}>('Network.loadNetworkResource', {
    frameId: frameTree.frame.id,
    url,
    options: {disableCache: false, includeCredentials: true}
  });
  const contentType = Object.entries(resource.headers ?? {}).find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? null;
  const stream = resource.stream;
  const chunks: Buffer[] = [];
  let byteLength = 0;
  try {
    if (resource.httpStatusCode !== undefined && (resource.httpStatusCode < 200 || resource.httpStatusCode >= 300)) {
      throw new Error(`HTTP ${resource.httpStatusCode}`);
    }
    if (!resource.success) throw new Error(resource.netErrorName ?? `Network error (${resource.netError ?? 'unknown'})`);
    if (!stream) return {data: Buffer.alloc(0), contentType};
    let eof = false;
    while (!eof) {
      const chunk = await ctx.send<{data: string; eof: boolean; base64Encoded?: boolean}>('IO.read', {
        handle: stream,
        size: 256 * 1024
      });
      const bytes = Buffer.from(chunk.data, chunk.base64Encoded ? 'base64' : 'utf8');
      chunks.push(bytes);
      byteLength += bytes.length;
      eof = chunk.eof;
    }
    return {data: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, byteLength), contentType};
  } finally {
    if (stream) await ctx.send('IO.close', {handle: stream});
  }
}

export function createAssets(ctx: TabContext): Capability {
  const inventories = new Map<string, Inventory>();
  return {
    async list() {
      const observed = await ctx.page.evaluate(() => {
        const found: {url: string; hint: string; source: {kind: 'attribute' | 'computedStyle' | 'resource'; property?: string}}[] = [];
        const add = (url: string, hint: string, source: typeof found[number]['source']) => {
          if (url) found.push({url: new URL(url, document.baseURI).href, hint, source});
        };
        for (const element of document.querySelectorAll('*')) {
          const srcKind = element.tagName === 'VIDEO' || (element.tagName === 'SOURCE' && element.parentElement?.tagName === 'VIDEO') ? 'video' : element.tagName === 'SCRIPT' ? 'script' : element.tagName === 'IMG' || element.parentElement?.tagName === 'PICTURE' ? 'image' : '';
          for (const [attribute, hint] of [['src', srcKind], ['poster', 'image'], ['href', element.tagName === 'LINK' && (element as HTMLLinkElement).rel === 'stylesheet' ? 'stylesheet' : ''], ['data', '']] as const) {
            const value = element.getAttribute(attribute);
            if (value && !(attribute === 'href' && !['LINK', 'A'].includes(element.tagName))) add(value, hint, {kind: 'attribute', property: attribute});
          }
          if (element instanceof HTMLImageElement && element.currentSrc) add(element.currentSrc, 'image', {kind: 'attribute', property: 'currentSrc'});
          const style = getComputedStyle(element);
          for (const property of ['background-image', 'mask-image', 'list-style-image', 'border-image-source']) {
            for (const match of style.getPropertyValue(property).matchAll(/url\(["']?(.*?)["']?\)/g)) add(match[1], 'image', {kind: 'computedStyle', property});
          }
        }
        for (const entry of performance.getEntriesByType('resource') as PerformanceResourceTiming[]) {
          const hints: Record<string, string> = {img: 'image', css: 'stylesheet', link: '', script: 'script', video: 'video'};
          add(entry.name, hints[entry.initiatorType] ?? '', {kind: 'resource'});
        }
        return {pageUrl: location.href, found, svgs: Array.from(document.querySelectorAll('svg')).filter(svg => !svg.parentElement?.closest('svg')).map(svg => svg.outerHTML)};
      });
      const assets: Asset[] = [];
      const urls = new Map<string, Asset>();
      for (const item of observed.found) {
        if (!/^(https?:|blob:|data:|file:)/.test(item.url)) continue;
        let asset = urls.get(item.url);
        const kind = _kind(item.url, item.hint);
        if (!asset) {
          asset = {id: randomUUID(), url: item.url, kind, name: _name(item.url, assets.length + 1), sources: []};
          urls.set(item.url, asset);
          assets.push(asset);
        } else if (asset.kind === 'other' && kind !== 'other') asset.kind = kind;
        if (!asset.sources.some(source => source.kind === item.source.kind && source.property === item.source.property)) asset.sources.push(item.source);
      }
      const byKind: Inventory['summary']['byKind'] = {};
      for (const asset of assets) byKind[asset.kind] = (byKind[asset.kind] ?? 0) + 1;
      const inlineSvgs = observed.svgs.map((markup, index) => ({id: randomUUID(), name: `inline-${index + 1}.svg`, markup}));
      const inventory: Inventory = {id: randomUUID(), assets, inlineSvgs, pageUrl: observed.pageUrl, summary: {byKind, totalCount: assets.length, inlineSvgCount: inlineSvgs.length}};
      inventories.set(inventory.id, inventory);
      return inventory;
    },
    async bundle(options) {
      const inventory = inventories.get(options.inventoryId);
      if (!inventory) throw new Error('Unknown inventory.');
      const allowed = new Set(['pdf', 'font', 'image', 'stylesheet', 'video']);
      const ids = options.assetIds && new Set(options.assetIds);
      if (ids && [...ids].some(id => !inventory.assets.some(asset => asset.id === id))) throw new Error('Asset ID not found in inventory.');
      const selected = inventory.assets.filter(asset => allowed.has(asset.kind) && (!ids || ids.has(asset.id)) && (!options.kinds || options.kinds.includes(asset.kind as BundleAsset['kind'])));
      const started = Date.now();
      const directoryPath = await mkdtemp(join(tmpdir(), 'chrome-io-assets-'));
      const assets: BundleAsset[] = [];
      const failures: Awaited<ReturnType<Capability['bundle']>>['failures'] = [];
      for (const asset of selected) {
        let resource: Awaited<ReturnType<typeof _readResource>>;
        try { resource = await _readResource(ctx, asset.url); }
        catch (error) {
          failures.push({id: asset.id, name: asset.name, url: asset.url, contentType: null, reason: (error as Error).message});
          continue;
        }
        const path = join(directoryPath, `${asset.id}-${asset.name}`);
        await writeFile(path, resource.data);
        assets.push({id: asset.id, kind: asset.kind as BundleAsset['kind'], name: asset.name, url: asset.url, path, contentType: resource.contentType});
      }
      const manifestPath = join(directoryPath, 'manifest.json');
      const result = {assets, directoryPath, failures, manifestPath, summary: {requestedCount: selected.length, downloadedCount: assets.length, failedCount: failures.length, elapsedMs: Date.now() - started}};
      await writeFile(manifestPath, JSON.stringify({...result, inventoryId: inventory.id, pageUrl: inventory.pageUrl}, null, 2));
      return result;
    }
  };
}

export async function exportPDF(ctx: TabContext): Promise<string> {
  const url = ctx.page.url();
  const resource = await _readResource(ctx, url);
  if (!resource.data.subarray(0, 1024).includes(Buffer.from('%PDF-'))) throw new Error("The current tab's file is not a PDF.");
  const directory = await mkdtemp(join(tmpdir(), 'chrome-io-pdf-'));
  const name = _name(url, 1);
  const path = join(directory, extname(name).toLowerCase() === '.pdf' ? name : `${name}.pdf`);
  await writeFile(path, resource.data);
  return path;
}
