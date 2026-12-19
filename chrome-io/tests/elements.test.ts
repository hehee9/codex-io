import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { elementScreenshot } from '../src/elements.js';
import type { TabContext } from '../src/contracts.js';

test('주석 스크린샷은 JPEG 크기를 사용하고 지정 좌표에 표시한다', async () => {
  const screenshot = await sharp({
    create: { width: 1673, height: 912, channels: 3, background: '#ffffff' },
  }).jpeg().toBuffer();
  const frame = {
    parentFrame: () => null,
    evaluate: async () => [{
      interactable: true,
      info: {
        ariaName: '대상',
        boundingBox: { x: 90, y: 90, width: 30, height: 30 },
        preview: '<button>대상</button>',
        role: 'button',
        selector: { candidates: ['button'], primary: 'button' },
        tagName: 'button',
        testId: null,
        visibleText: '대상',
      },
    }],
  };
  let pageViewportQueries = 0;
  const page = {
    frames: () => [frame],
    evaluate: async () => {
      pageViewportQueries++;
      return { width: 1674, height: 912 };
    },
    screenshot: async (options: unknown) => {
      assert.deepEqual(options, { type: 'jpeg', quality: 85, scale: 'css' });
      return screenshot;
    },
  };
  const ctx = { page } as unknown as TabContext;
  const point = { x: 105, y: 105 };

  const annotated = await elementScreenshot(ctx, point);
  const image = sharp(annotated);
  const metadata = await image.metadata();
  assert.equal(metadata.format, 'jpeg');
  assert.equal(metadata.width, 1673);
  assert.equal(metadata.height, 912);
  assert.equal(pageViewportQueries, 0);

  const pixels = await image.extract({ left: point.x - 10, top: point.y - 10, width: 20, height: 20 })
    .removeAlpha().raw().toBuffer();
  let marked = 0;
  for (let i = 0; i < pixels.length; i += 3) {
    if (pixels[i] > pixels[i + 1] + 60 && pixels[i] > pixels[i + 2] + 60) marked++;
  }
  assert.ok(marked > 0, '지정한 좌표에 빨간 표시가 없습니다.');
});
