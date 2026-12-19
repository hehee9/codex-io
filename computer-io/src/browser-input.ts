/** @description 관찰된 Chrome 창의 주소 입력과 문서 상태 대기 */
import type { Accessibility, ComputerIO, Failure, WindowRef } from './computer-api.js';
import { findTopLevelDocuments, parseTreeDepths, readDocument } from './document-view.js';

/** @description 대상 창의 접근성 상태가 조건을 만족할 때까지 대기 */
export async function waitForView<T>(
  sky: ComputerIO, window: WindowRef, select: (accessibility: Accessibility) => T | null, timeoutMs = 5000,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    let accessibility: Accessibility | null;
    try {
      ({ accessibility } = await sky.get_window_state({ window, include_text: true, include_screenshot: false, emit: false }));
    } catch (error) {
      const failure = error as Failure;
      if (failure.code !== 'STALE' || failure.message !== 'The element disappeared or was replaced.') throw error;
      const current = await sky.get_window({ id: window.id, app: window.app });
      if (current.pid !== window.pid) throw error;
      accessibility = null;
    }
    if (accessibility) {
      const selected = select(accessibility);
      if (selected !== null) return selected;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    await new Promise(resolve => setTimeout(resolve, Math.min(100, remaining)));
  }
}

/** @description 입력 대상의 HTTP(S) 주소 검증 */
function _httpUrl(url: string): string {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Chrome navigation requires an HTTP or HTTPS URL.');
  }
  return parsed.href;
}

/** @description Chrome 도구 모음에 포커스된 주소 입력란 확인 */
function _focusedAddress(accessibility: Accessibility, depths: number[], expectedValue: string): boolean {
  const candidates = accessibility.elements.filter((element, index) => {
    if (element.role !== 'edit' || !element.focused || !element.enabled || element.password) return false;
    if (element.value !== expectedValue) return false;
    let parent = index - 1;
    let depth = depths[index];
    let toolbar = false;
    while (parent >= 0) {
      if (depths[parent] < depth) {
        const ancestor = accessibility.elements[parent];
        if (ancestor.role === 'document') return false;
        if (ancestor.role === 'toolbar') toolbar = true;
        depth = depths[parent];
      }
      parent--;
    }
    return toolbar;
  });
  return candidates.length === 1;
}

/** @description 새 탭 문서와 비어 있는 주소 입력란 확인 */
function _newTabReady(accessibility: Accessibility): boolean {
  const depths = parseTreeDepths(accessibility);
  if (!depths || !_focusedAddress(accessibility, depths, '')) return false;
  const pageDocuments = findTopLevelDocuments(accessibility, depths, () => true);
  return pageDocuments.length === 1 && accessibility.elements[pageDocuments[0]].value === 'chrome://new-tab-page/';
}

/** @description 선택된 Chrome 창에서 새 탭을 열고 주소 입력 */
export async function openSiteTab(sky: ComputerIO, window: WindowRef, url: string): Promise<void> {
  const target = _httpUrl(url);
  if (!/(?:^|[\\/])chrome\.exe$/iu.test(window.app)) throw new Error('The selected window is not a Chrome window.');
  await sky.activate_window({ window });
  await sky.press_key({ window, key: 'CTRL+T' });
  const ready = await waitForView(sky, window, accessibility => _newTabReady(accessibility) ? true : null);
  if (!ready) throw new Error('Could not confirm that the Chrome new tab is open and the address bar is focused. Check the window state.');
  await sky.type_text({ window, text: target });
  await sky.press_key({ window, key: 'ENTER' });
}

/** @description 관찰된 현재 문서에서 같은 탭의 링크 주소로 이동 */
export async function navigateObservedLink(sky: ComputerIO, window: WindowRef, fromUrl: string, url: string): Promise<void> {
  const source = _httpUrl(fromUrl);
  const target = _httpUrl(url);
  if (!/(?:^|[\\/])chrome\.exe$/iu.test(window.app)) throw new Error('The selected window is not a Chrome window.');
  await sky.activate_window({ window });
  const document = await waitForView(sky, window, accessibility => {
    const view = readDocument(accessibility);
    return view && view.url === source ? view : null;
  });
  if (!document) throw new Error('Could not confirm the expected Chrome document. Check the current tab.');
  await sky.press_key({ window, key: 'CTRL+L' });
  const ready = await waitForView(sky, window, accessibility => {
    const view = readDocument(accessibility);
    if (!view || view.url !== source) return null;
    const depths = parseTreeDepths(accessibility);
    return depths && _focusedAddress(accessibility, depths, source) ? true : null;
  });
  if (!ready) throw new Error('Could not confirm that the current document is open and the address bar is focused. Check the current tab.');
  await sky.type_text({ window, text: target });
  await sky.press_key({ window, key: 'ENTER' });
}
