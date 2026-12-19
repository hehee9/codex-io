import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Runtime } from '../src/runtime.js';

test('최상위 await, 재선언, 호스트 API 인수와 자동 출력, 초기화 후 브라우저 상태 유지', async t => {
  const runtime = new Runtime();
  t.after(() => runtime.close());
  const cua = {
    count: 0,
    async inspect(pattern: RegExp, items: number[], fn: (n: number) => number) {
      assert.ok(pattern instanceof RegExp && pattern.test('test'));
      assert.ok(Array.isArray(items));
      await runtime.output.write(items.map(fn));
      return ++this.count;
    },
  };
  await runtime.reset(cua);
  assert.deepEqual(await runtime.evaluate('let v = 2; const n = await cua.inspect(/TEST/i, [2, 3], x => x * v)'), {
    content: [{ type: 'text', text: '[4,6]' }],
  });
  assert.deepEqual(await runtime.evaluate('nodeRepl.write([v,n]);'), { content: [{ type: 'text', text: '[2,1]' }] });
  assert.deepEqual(await runtime.evaluate('let v = 3; const n = await Promise.resolve(v); nodeRepl.write(n)'), {
    content: [{ type: 'text', text: '3' }],
  });
  await runtime.reset(cua);
  assert.deepEqual(await runtime.evaluate('nodeRepl.write([typeof n,cua.count])'), {
    content: [{ type: 'text', text: '["undefined",1]' }],
  });
});

test('nodeRepl이 파일, 바이트, data URL, 명시적 MIME 이미지와 오디오를 순서대로 출력', async t => {
  const runtime = new Runtime();
  t.after(() => runtime.close());
  await runtime.reset({});
  const temp = await mkdtemp(join(tmpdir(), 'chrome-io-output-'));
  const file = join(temp, '그림.png');
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+VQM8VwAAAABJRU5ErkJggg==';
  await writeFile(file, Buffer.from(png, 'base64'));
  t.after(async () => {
    await unlink(file);
    await rmdir(temp);
  });
  const result = await runtime.evaluate(`
    const bytes = new Uint8Array(Buffer.from("${png}", "base64"));
    await nodeRepl.emitImage(bytes);
    await nodeRepl.emitImage("${pathToFileURL(file).href}");
    await nodeRepl.emitImage("data:image/png;base64,${png}");
    await nodeRepl.emitImage({bytes, mimeType:"image/png"});
    await nodeRepl.emitAudio("data:audio/wav;base64,UklGRg==");
  `);
  const image = { type: 'image', data: png, mimeType: 'image/png' };
  assert.deepEqual(result.content, [image, image, image, image, { type: 'audio', data: 'UklGRg==', mimeType: 'audio/wav' }]);
});

test('지연 출력은 다음 요청에 섞이지 않고 예외 이전 출력은 보존', async t => {
  const runtime = new Runtime();
  t.after(() => runtime.close());
  await runtime.reset({});
  const previous = await runtime.evaluate('setTimeout(() => nodeRepl.write("이전"), 10);');
  const result = await runtime.evaluate(`
    await new Promise(resolve => setTimeout(resolve, 40));
    nodeRepl.write(nodeRepl.requestMeta.callId);
    throw new Error("실행 오류");
  `, { callId: '현재' });
  assert.equal(result.isError, true);
  assert.equal(result.content.length, 2);
  assert.deepEqual(previous.content, []);
  assert.deepEqual(result.content[0], { type: 'text', text: '현재' });
  assert.equal(result.content[1].type, 'text');
  assert.match(result.content[1].text, /실행 오류/);
});
