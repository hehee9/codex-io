/** @description Chrome 합성 프레임의 뷰포트 좌표를 실제 픽셀로 변환하여 JPEG 캡처 */

import type { Page } from 'playwright-core';
import sharp from 'sharp';
import type { WatchRaster } from './transport.js';

export type ClipRect = { x: number; y: number; width: number; height: number };

/** @description 브라우저 캡처와 동일한 품질의 감시 JPEG 생성 */
export function encodeWatchJpeg(input: Buffer | ReturnType<typeof sharp>): Promise<Buffer> {
  const image = Buffer.isBuffer(input) ? sharp(input) : input;
  return image.flatten({ background: '#ffffff' }).jpeg({ quality: 80 }).toBuffer();
}

/** @description 네이티브 캡처와 동일하게 해석 가능한 영역만 합성 이미지에서 추출 */
export async function renderWatchRaster(page: Page, frame: WatchRaster, clip?: ClipRect): Promise<Buffer | undefined> {
  const { deviceWidth, deviceHeight, offsetTop, pageScaleFactor } = frame.metadata;
  if (offsetTop !== 0 || pageScaleFactor !== 1) return undefined;
  const viewport = await page.evaluate(rect => {
    const width = window.innerWidth;
    const height = window.innerHeight;
    const left = Math.max(0, rect?.x ?? 0);
    const top = Math.max(0, rect?.y ?? 0);
    const right = Math.min(width, rect ? rect.x + rect.width : width);
    const bottom = Math.min(height, rect ? rect.y + rect.height : height);
    let focused = document.activeElement;
    while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
    const editable = focused instanceof HTMLElement && (focused.isContentEditable || focused.matches(
      'textarea, iframe, input:not([type]), input:is([type=text],[type=search],[type=tel],[type=password],[type=url],[type=email],[type=number])',
    ));
    const bounds = editable ? focused!.getBoundingClientRect() : undefined;
    const caretVisible = !!bounds && bounds.left < right && bounds.right > left && bounds.top < bottom && bounds.bottom > top;
    return { width, height, scale: window.devicePixelRatio, left, top, right, bottom, caretVisible };
  }, clip);
  if (viewport.caretVisible || viewport.left >= viewport.right || viewport.top >= viewport.bottom) return undefined;

  const input = sharp(Buffer.from(frame.data, 'base64'));
  const { width, height } = await input.metadata();
  const { scale, left, top, right, bottom } = viewport;
  if (Math.abs(deviceWidth * scale - width) > 1 || Math.abs(deviceHeight * scale - height) > 1 ||
      Math.abs(viewport.width * scale - width) > 2 || Math.abs(viewport.height * scale - height) > 2) return undefined;
  const area = {
    left: Math.round(Math.fround(left * scale)), top: Math.round(Math.fround(top * scale)),
    width: Math.round(Math.floor(right - left + 0.001) * scale),
    height: Math.round(Math.floor(bottom - top + 0.001) * scale),
  };
  if (!area.width || !area.height || area.left + area.width > width || area.top + area.height > height) return undefined;
  input.extract(area);
  return encodeWatchJpeg(input);
}
