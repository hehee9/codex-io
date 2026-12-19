import type { Page } from 'playwright-core';
import type { BrowserDesktop as B } from './chrome-api.js';
import type { NativeTab, Wire } from './contracts.js';

/** @description 페이지 내용 추출 */
async function _extract(page: Page, contentType: B.TabsContentType, timeoutMs?: number): Promise<string> {
  switch (contentType) {
    case 'html': return page.content();
    case 'text': return page.locator('body').innerText({ timeout: timeoutMs });
    case 'domSnapshot': return page.ariaSnapshot({ mode: 'ai', timeout: timeoutMs });
  }
}

/**
 * @description 최대 네 개의 임시 백그라운드 탭에서 입력 순서를 유지하며 페이지 내용 읽기
 * @param {B.TabsContentOptions} options 조회할 주소와 콘텐츠 형식
 * @param {Wire} wire Chrome 확장과 통신하는 연결
 * @param {(native: NativeTab) => Promise<Page>} attach 생성한 탭의 Playwright 연결
 * @param {(address: string) => string} normalize 주소 정규화
 * @returns {Promise<B.TabsContentResult[]>} 주소별 콘텐츠 조회 결과
 */
export async function readBackground(
  options: B.TabsContentOptions,
  wire: Wire,
  attach: (native: NativeTab) => Promise<Page>,
  normalize: (address: string) => string = address => address,
): Promise<B.TabsContentResult[]> {
  const urls = [...options.urls];
  const results: B.TabsContentResult[] = new Array(urls.length);

  /** @description 주소별 백그라운드 탭 콘텐츠 조회 */
  async function _readAddress(address: string): Promise<B.TabsContentResult> {
    let url: string;
    try {
      url = normalize(address);
    } catch {
      return { content: null, title: null, url: address };
    }

    let native: NativeTab;
    try {
      native = await wire.call<NativeTab>('tabs.new', { visible: false });
    } catch {
      return { content: null, title: null, url };
    }

    const result: B.TabsContentResult = { content: null, title: null, url };
    try {
      let page: Page | null;
      try {
        page = await attach(native);
      } catch {
        page = null;
      }

      if (page) {
        let navigationFailed = false;
        let dialogDismissFailed = false;
        page.on('dialog', dialog => {
          void dialog.dismiss().catch(() => { dialogDismissFailed = true; });
        });

        try {
          await page.goto(url, { timeout: options.timeoutMs });
        } catch {
          navigationFailed = true;
        }

        const pageUrl = page.url();
        result.url = !pageUrl || (navigationFailed && (pageUrl === 'about:blank' || pageUrl === 'chrome-error://chromewebdata/'))
          ? url
          : pageUrl;
        result.title = await page.title().catch(() => null);
        if (!navigationFailed && !dialogDismissFailed) {
          result.content = await _extract(page, options.contentType, options.timeoutMs).catch(() => null);
        }
        if (dialogDismissFailed) result.content = null;
      }
    } finally {
      await wire.call('tabs.close', { tabId: native.id });
    }
    return result;
  }

  let nextIndex = 0;
  let hasFatalError = false;
  let fatalError: unknown;

  /** @description 다음 주소 작업 처리 */
  async function _runLane(): Promise<void> {
    while (!hasFatalError && nextIndex < urls.length) {
      const index = nextIndex++;
      try {
        results[index] = await _readAddress(urls[index]);
      } catch (error) {
        if (!hasFatalError) {
          hasFatalError = true;
          fatalError = error;
        }
      }
    }
  }

  const laneCount = Math.min(4, urls.length);
  await Promise.all(Array.from({ length: laneCount }, () => _runLane()));
  if (hasFatalError) throw fatalError;
  return results;
}
