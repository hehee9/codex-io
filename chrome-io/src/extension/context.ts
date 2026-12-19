/** @description 열린 탭의 페이지 텍스트 및 네이티브 PDF 문서 추출 */

import { encodeBase64 } from './base64.js';

const MAX_TEXT_LENGTH = 100_000;

type TabContextResult =
  | { kind: 'text'; title: string; url: string; text: string; truncated: boolean }
  | { kind: 'document'; title: string; url: string; fileName: string; mimeType: 'application/pdf'; base64: string };

/** @description 디버거 연결 또는 소유권 변경 없이 열린 탭 내용 조회 */
export async function readTabContext(tabId: number): Promise<TabContextResult> {
  const tab = await chrome.tabs.get(tabId);
  const url = tab.url || tab.pendingUrl;
  if (!url) throw new Error(`Could not read the URL for Chrome tab ${tabId}.`);

  const pageUrl = new URL(url);
  if (pageUrl.pathname.toLowerCase().endsWith('.pdf')) {
    let response: Response | undefined;
    try {
      response = await fetch(url, { credentials: 'include' });
    } catch {
      // PDF를 가져오지 못한 경우, 아래에서 탭에 표시된 텍스트를 조회합니다.
    }
    if (response?.ok) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d) {
        return {
          kind: 'document',
          title: tab.title ?? '',
          url,
          fileName: pageUrl.pathname.split('/').at(-1) || 'document.pdf',
          mimeType: 'application/pdf',
          base64: encodeBase64(bytes),
        };
      }
    }
  }

  const [{ result: page }] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'ISOLATED',
    args: [MAX_TEXT_LENGTH],
    func: (maxTextLength: number) => {
      const text = document.body?.innerText ?? '';
      return {
        title: document.title,
        url: location.href,
        text: text.slice(0, maxTextLength),
        truncated: text.length > maxTextLength,
      };
    },
  });
  if (!page) throw new Error(`Could not read page content from tab ${tabId}.`);
  return { kind: 'text', ...page };
}
