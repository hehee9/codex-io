import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createAssets, exportPDF } from '../src/assets.js';
import type { TabContext } from '../src/contracts.js';

test('inventory selection and partial bundle failures', async () => {
  const cdpCalls: {method: string; params: Record<string, unknown>}[] = [];
  let successfulReads = 0;
  const ctx = {
    page: {
      evaluate: async () => ({pageUrl: 'https://example.test/', svgs: ['<svg></svg>'], found: [
        {url: 'https://example.test/a.png', hint: 'image', source: {kind: 'attribute', property: 'src'}},
        {url: 'https://example.test/a.png', hint: '', source: {kind: 'resource'}},
        {url: 'https://example.test/b.png', hint: 'image', source: {kind: 'attribute', property: 'src'}},
        {url: 'https://example.test/a.css', hint: 'stylesheet', source: {kind: 'resource'}}
      ]})
    },
    send: async (method: string, params: Record<string, unknown> = {}) => {
      cdpCalls.push({method, params});
      if (method === 'Page.getFrameTree') return {frameTree: {frame: {id: 'frame-1'}}};
      if (method === 'Network.loadNetworkResource') {
        const url = params.url as string;
        return {resource: {
          success: true,
          httpStatusCode: url.endsWith('b.png') ? 404 : 200,
          stream: url.endsWith('b.png') ? 'failed-image' : 'image-stream',
          headers: {'Content-Type': 'image/png'}
        }};
      }
      if (method === 'IO.read') {
        successfulReads++;
        assert.equal(params.size, 256 * 1024);
        return successfulReads === 1
          ? {data: Buffer.from([0, 255]).toString('base64'), base64Encoded: true, eof: false}
          : {data: Buffer.from([128]).toString('base64'), base64Encoded: true, eof: true};
      }
      if (method === 'IO.close') return {};
      throw new Error(`Unexpected CDP command: ${method}`);
    }
  } as unknown as TabContext;
  const capability = createAssets(ctx);
  const inventory = await capability.list();
  assert.equal(inventory.assets.length, 3);
  assert.equal(inventory.assets[0].sources.length, 2);
  assert.equal(inventory.inlineSvgs.length, 1);
  const bundle = await capability.bundle({inventoryId: inventory.id, kinds: ['image']});
  try {
    assert.equal(bundle.summary.requestedCount, 2);
    assert.equal(bundle.summary.downloadedCount, 1);
    assert.equal(bundle.failures[0].reason, 'HTTP 404');
    assert.deepEqual(await readFile(bundle.assets[0].path), Buffer.from([0, 255, 128]));
    assert.equal(bundle.assets[0].contentType, 'image/png');
    const resourceRequest = cdpCalls.find(call => call.method === 'Network.loadNetworkResource')?.params;
    assert.deepEqual(resourceRequest, {
      frameId: 'frame-1',
      url: 'https://example.test/a.png',
      options: {disableCache: false, includeCredentials: true}
    });
    assert.deepEqual(cdpCalls.filter(call => call.method === 'IO.close').map(call => call.params.handle).sort(), ['failed-image', 'image-stream']);
    assert.equal(JSON.parse(await readFile(bundle.manifestPath, 'utf8')).failures.length, 1);
    await assert.rejects(capability.bundle({inventoryId: inventory.id, assetIds: ['missing']}));
  } finally {
    for (const asset of bundle.assets) await unlink(asset.path);
    await unlink(bundle.manifestPath);
    await rmdir(bundle.directoryPath);
  }
});

test('closes CDP streams and reports read and close failures', async () => {
  let failure: 'network' | 'read' | 'close' = 'network';
  const closedStreams: string[] = [];
  const ctx = {
    page: {
      evaluate: async () => ({pageUrl: 'https://example.test/', svgs: [], found: [
        {url: 'https://example.test/a.png', hint: 'image', source: {kind: 'attribute', property: 'src'}}
      ]})
    },
    send: async (method: string, params: Record<string, unknown> = {}) => {
      if (method === 'Page.getFrameTree') return {frameTree: {frame: {id: 'frame-1'}}};
      if (method === 'Network.loadNetworkResource') return failure === 'network'
        ? {resource: {success: false, netErrorName: 'ERR_FAILED'}}
        : {resource: {
          success: true,
          httpStatusCode: 200,
          stream: 'asset-stream',
          headers: {'content-type': 'image/png'}
        }};
      if (method === 'IO.read') {
        if (failure === 'read') throw new Error('stream read failed');
        return {data: Buffer.from('image').toString('base64'), base64Encoded: true, eof: true};
      }
      if (method === 'IO.close') {
        closedStreams.push(params.handle as string);
        if (failure === 'close') throw new Error('stream close failed');
        return {};
      }
      throw new Error(`Unexpected CDP command: ${method}`);
    }
  } as unknown as TabContext;
  const capability = createAssets(ctx);
  const inventory = await capability.list();
  const bundles = [];
  try {
    bundles.push(await capability.bundle({inventoryId: inventory.id}));
    failure = 'read';
    bundles.push(await capability.bundle({inventoryId: inventory.id}));
    failure = 'close';
    bundles.push(await capability.bundle({inventoryId: inventory.id}));
    assert.equal(bundles[0].failures[0].reason, 'ERR_FAILED');
    assert.equal(bundles[1].failures[0].reason, 'stream read failed');
    assert.equal(bundles[2].failures[0].reason, 'stream close failed');
    assert.deepEqual(closedStreams, ['asset-stream', 'asset-stream']);
  } finally {
    for (const bundle of bundles) {
      for (const asset of bundle.assets) await unlink(asset.path);
      await unlink(bundle.manifestPath);
      await rmdir(bundle.directoryPath);
    }
  }
});

test('does not read local file assets from a web page inventory', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'chrome-io-test-'));
  const localFile = join(directory, 'private.pdf');
  await writeFile(localFile, '%PDF-1.7\n');
  const ctx = {
    page: {
      url: () => 'https://example.test/',
      evaluate: async () => ({pageUrl: 'https://example.test/', svgs: [], found: [
        {url: pathToFileURL(localFile).href, hint: 'pdf', source: {kind: 'attribute', property: 'href'}}
      ]})
    },
    send: async () => { throw new Error('CDP should not run for this local file'); }
  } as unknown as TabContext;
  const capability = createAssets(ctx);
  const inventory = await capability.list();
  const bundle = await capability.bundle({inventoryId: inventory.id});
  try {
    assert.equal(bundle.summary.downloadedCount, 0);
    assert.equal(bundle.failures[0].reason, 'Only local files from the current tab can be exported.');
  } finally {
    await unlink(bundle.manifestPath);
    await rmdir(bundle.directoryPath);
    await unlink(localFile);
    await rmdir(directory);
  }
});

test('exports PDF bytes from a blob document', async () => {
  const ctx = {page: {url: () => 'blob:https://example.test/id', evaluate: async () => ({body: Buffer.from('%PDF-1.7\n').toString('base64'), contentType: 'application/pdf'})}} as unknown as TabContext;
  const path = await exportPDF(ctx);
  try { assert.equal((await readFile(path)).toString(), '%PDF-1.7\n'); }
  finally { await unlink(path); await rmdir(dirname(path)); }
});

test('exports local PDF files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'chrome-io-test-'));
  const original = join(directory, 'document.pdf');
  await writeFile(original, '%PDF-1.7\n');
  const ctx = {page: {url: () => pathToFileURL(original).href}} as unknown as TabContext;
  const exported = await exportPDF(ctx);
  try { assert.equal(await readFile(exported, 'utf8'), '%PDF-1.7\n'); }
  finally { await unlink(exported); await rmdir(dirname(exported)); await unlink(original); await rmdir(directory); }
});
