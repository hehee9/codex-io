import { randomUUID } from 'node:crypto';
import type { TabContext } from './contracts.js';

const DEFAULT_TIMEOUT = 120_000;

/** @description 탭에서 발생한 다운로드 대기 및 로케이터의 미디어 저장 */
export function createDownloads(ctx: TabContext): Pick<TabContext, 'download' | 'waitDownload'> {
  const { wire, tabId } = ctx;
  const _request = (method: string, timeoutMs: number, params = {}) =>
    wire.call<string | null>(method, { tabId, timeoutMs, ...params }, timeoutMs === 0 ? 0 : timeoutMs + 1000);

  return {
    async waitDownload(timeoutMs = DEFAULT_TIMEOUT) {
      const path = await _request('download.wait', timeoutMs);
      return { path: async () => path };
    },
    async download(locator, timeoutMs = DEFAULT_TIMEOUT) {
      const started = Date.now();
      const { url, filename } = await locator.evaluate(element => {
        const media = element.closest('img, video, audio, source, embed, object, a[href], area[href]');
        if (media instanceof HTMLImageElement || media instanceof HTMLMediaElement) {
          return { url: media.currentSrc || media.src };
        }
        if (media instanceof HTMLSourceElement || media instanceof HTMLEmbedElement) return { url: media.src };
        if (media instanceof HTMLObjectElement) return { url: media.data };
        if (media instanceof HTMLAnchorElement || media instanceof HTMLAreaElement) {
          return { url: media.href, filename: media.download };
        }
        throw new Error('No media or file link was found to save.');
      }, undefined, { timeout: timeoutMs });

      if (!url) throw new Error('The media URL is empty.');
      const remaining = timeoutMs === 0 ? 0 : timeoutMs - (Date.now() - started);
      if (timeoutMs !== 0 && remaining <= 0) throw new Error('Download timed out.');

      let path: string | null;
      if (url.startsWith('blob:')) {
        // Blob 주소는 생성한 문서의 저장소에 속하므로 해당 프레임에서 다운로드를 시작합니다.
        const requestId = randomUUID();
        const waiting = _request('download.wait', remaining, { url, requestId });
        const click = locator.evaluate((element, link) => {
          const anchor = element.ownerDocument.createElement('a');
          anchor.href = link.url;
          anchor.download = link.filename || '';
          anchor.click();
        }, { url, filename }, { timeout: remaining }).catch(async error => {
          await wire.call('download.cancel', { tabId, requestId });
          throw error;
        });
        [path] = await Promise.all([waiting, click]);
      } else {
        path = await _request('download.start', remaining, { url, filename });
      }
      if (!path) throw new Error('Could not determine where the downloaded file was saved.');
      return path;
    },
  };
}
