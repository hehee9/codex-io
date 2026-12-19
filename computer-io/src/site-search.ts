/** @description Windows 접근성 정보로 사이트 검색과 문서 절 확인 */
import type { ComputerIO, ElementInfo, Rect, SiteSearchInput, SiteSearchResult, WindowRef } from './computer-api.js';
import { openSiteTab, navigateObservedLink, waitForView } from './browser-input.js';
import { readDocument, findSection } from './document-view.js';
import { selectDocumentTitle } from '../../io-live/document-match.mjs';

/** @description 일반 Chrome 창 여부 확인 */
function _isChromeWindow(window: WindowRef): boolean {
  return /(?:^|[\\/])chrome\.exe$/iu.test(window.app) && /\s- Chrome$/u.test(window.title);
}

/** @description 화면에 보이는 요소 확인 */
function _visible(element: ElementInfo, bounds: Rect): boolean {
  const a = element.bounds;
  return a.width > 0 && a.height > 0 && bounds.width > 0 && bounds.height > 0 &&
    a.x < bounds.x + bounds.width && a.x + a.width > bounds.x &&
    a.y < bounds.y + bounds.height && a.y + a.height > bounds.y;
}

/** @description 사이트 검색 입력란 확인 */
function _searchField(element: ElementInfo, bounds: Rect): boolean {
  return (element.role === 'edit' || element.role === 'searchbox') && element.enabled && !element.password &&
    _visible(element, bounds) && /search|검색|検索|搜索|搜尋/iu.test(`${element.name} ${element.automationId}`);
}

/** @description 관찰한 HTTP 주소의 출처 확인 */
function _sameOrigin(value: string, origin: string): boolean {
  try { return new URL(value).origin === origin; } catch { return false; }
}

/** @description 일반 Chrome 창에서 사이트 검색 후 요청한 절 확인 */
export async function findOnSite(sky: ComputerIO, input: SiteSearchInput): Promise<SiteSearchResult> {
  let window: WindowRef;
  if (input.window) {
    const current = await sky.get_window({ id: input.window.id, app: input.window.app });
    if (current.pid !== input.window.pid || !_isChromeWindow(current)) {
      throw Object.assign(new Error('The specified window is not a regular Chrome window.'), {
        code: 'NO_WINDOW', operation: 'find_on_site', outcome: 'none',
      });
    }
    window = current;
  } else {
    const windows = (await sky.list_windows()).filter(_isChromeWindow);
    if (windows.length !== 1) {
      throw Object.assign(new Error(windows.length ? 'Multiple Chrome windows were found.' : 'No Chrome window was found.'), {
        code: windows.length ? 'AMBIGUOUS' : 'NO_WINDOW', operation: 'find_on_site', outcome: 'none',
      });
    }
    window = windows[0];
  }

  const origin = new URL(input.site).origin;
  let url = input.site;
  let title = '';
  const _currentWindow = async (region?: Rect, capture = false): Promise<WindowRef> => {
    let current: WindowRef;
    if (capture && input.include_screenshot) {
      if (!region) {
        throw Object.assign(new Error('Could not determine the screen region for the matching section.'), {
          code: 'CAPTURE_FAILED' as const, operation: 'find_on_site', outcome: 'none' as const,
        });
      }
      const state = await sky.get_window_state({ window, region });
      if (!state.screenshots.length) {
        throw Object.assign(new Error('Could not capture the matching section.'), {
          code: 'CAPTURE_FAILED' as const, operation: 'find_on_site', outcome: 'none' as const,
        });
      }
      current = state.window;
    } else {
      current = await sky.get_window({ id: window.id, app: window.app });
    }
    if (current.pid !== window.pid) {
      throw Object.assign(new Error('The target window changed during the search.'), {
        code: 'STALE' as const, operation: 'find_on_site', outcome: 'none' as const,
      });
    }
    if (!_isChromeWindow(current)) {
      throw Object.assign(new Error('The target window is no longer a regular Chrome window.'), {
        code: 'NO_WINDOW' as const, operation: 'find_on_site', outcome: 'none' as const,
      });
    }
    return current;
  };
  const review = async (reason: string, candidates?: { title: string; url: string }[]): Promise<SiteSearchResult> => ({
    status: 'review', window: await _currentWindow(), url, title, reason, ...(candidates ? { candidates } : {}),
  });

  await openSiteTab(sky, window, input.site);
  const initial = await waitForView(sky, window, accessibility => {
    const doc = readDocument(accessibility);
    if (!doc || !_sameOrigin(doc.url, origin)) return null;
    url = doc.url;
    title = doc.title;
    const fields = doc.elements.filter(element => _searchField(element, doc.bounds));
    return fields.length === 1 ? { doc, field: fields[0] } : null;
  });
  if (!initial) return review('Could not identify a single site search field.');

  await sky.perform_secondary_action({ window, element_index: initial.field.index, action: 'Focus' });
  const focused = await waitForView(sky, window, accessibility => {
    const doc = readDocument(accessibility);
    if (!doc || doc.url !== initial.doc.url) return null;
    const fields = doc.elements.filter(element => _searchField(element, doc.bounds));
    if (fields.length !== 1) return null;
    const field = fields[0];
    return field.focused && field.name === initial.field.name && field.automationId === initial.field.automationId ? true : null;
  });
  if (!focused) return review('Could not confirm focus in the search field.');
  await sky.press_key({ window, key: 'Ctrl+A' });
  await sky.type_text({ window, text: input.query });
  await sky.press_key({ window, key: 'Enter' });

  let candidates: { title: string; url: string }[] = [];
  const result = await waitForView(sky, window, accessibility => {
    const doc = readDocument(accessibility);
    if (!doc || doc.url === initial.doc.url || !_sameOrigin(doc.url, origin)) return null;
    url = doc.url;
    title = doc.title;
    const links = new Map<string, { title: string; url: string }>();
    for (const element of doc.elements) {
      if (element.role !== 'hyperlink' || !element.name.trim() || !element.value || !_sameOrigin(element.value, origin)) continue;
      const linkUrl = new URL(element.value).href;
      const linkTitle = element.name.trim();
      const existing = links.get(linkUrl);
      if (!existing || selectDocumentTitle(input.query, [existing.title, linkTitle]) === 1) {
        links.set(linkUrl, { title: linkTitle, url: linkUrl });
      }
    }
    candidates = [...links.values()];
    const selected = selectDocumentTitle(input.query, candidates.map(candidate => candidate.title));
    return selected === null ? null : candidates[selected];
  });
  if (!result) return review('Could not identify a single matching document in the search results.',
    candidates.filter(candidate => selectDocumentTitle(input.query, [candidate.title]) !== null));

  await navigateObservedLink(sky, window, url, result.url);
  const section = await waitForView(sky, window, accessibility => {
    const doc = readDocument(accessibility);
    if (!doc || doc.url !== result.url) return null;
    url = doc.url;
    title = doc.title;
    const match = findSection(doc, input.query);
    return match ? { doc, match } : null;
  });
  if (!section) return review('Could not confirm the matching section and its text in the document.');
  let visibleMatch = section.match;
  if (!visibleMatch.visible) {
    if (!visibleMatch.fragmentUrl) return review('Could not determine a URL to bring the matching section into view.');
    const fragmentUrl = visibleMatch.fragmentUrl;
    await navigateObservedLink(sky, window, section.doc.url, fragmentUrl);
    const visible = await waitForView(sky, window, accessibility => {
      const doc = readDocument(accessibility);
      if (!doc || doc.url !== fragmentUrl) return null;
      url = doc.url;
      title = doc.title;
      const match = findSection(doc, input.query);
      return match?.visible ? match : null;
    });
    if (!visible) return review('Could not confirm that the section heading and text are visible.');
    visibleMatch = visible;
  }
  return {
    status: 'found', window: await _currentWindow(visibleMatch.region, true), url, title,
    heading: visibleMatch.heading, excerpt: visibleMatch.excerpt,
  };
}
