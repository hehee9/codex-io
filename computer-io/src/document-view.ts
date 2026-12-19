/** @description Windows 접근성 트리에서 문서와 절 근거 추출 */
import type { Accessibility, ElementInfo, Rect } from './computer-api.js';
import { matchesDocumentHeading } from '../../io-live/document-match.mjs';

export type DocumentView = { url: string; title: string; bounds: Rect; elements: ElementInfo[]; depths: number[] };

/** @description 접근성 요소와 트리의 순서 및 깊이 검증 */
export function parseTreeDepths(accessibility: Accessibility): number[] | null {
  if (accessibility.truncated) return null;
  const lines = accessibility.tree.split('\n');
  if (lines.length !== accessibility.elements.length || lines.length === 0) return null;
  const depths: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const match = /^( *)(?:\[(\d+)\] )/u.exec(lines[i]);
    if (!match || match[1].length % 2 || Number(match[2]) !== accessibility.elements[i].index) return null;
    const depth = match[1].length / 2;
    if ((i === 0 && depth !== 0) || (i > 0 && depth > depths[i - 1] + 1)) return null;
    depths.push(depth);
  }
  return depths;
}

/** @description URL 조건을 적용해 중첩되지 않은 문서 요소의 인덱스 반환 */
export function findTopLevelDocuments(
  accessibility: Accessibility,
  depths: number[],
  acceptsUrl: (url: string) => boolean,
): number[] {
  const documents: number[] = [];
  for (let i = 0; i < depths.length; i++) {
    const element = accessibility.elements[i];
    if (element.role !== 'document' || !element.value || !acceptsUrl(element.value)) continue;
    let parent = i - 1;
    while (parent >= 0 && depths[parent] >= depths[i]) parent--;
    let nested = false;
    while (parent >= 0) {
      if (accessibility.elements[parent].role === 'document') { nested = true; break; }
      const parentDepth = depths[parent];
      do { parent--; } while (parent >= 0 && depths[parent] >= parentDepth);
    }
    if (!nested) documents.push(i);
  }
  return documents;
}

/** @description 완전한 트리에서 중첩 문서를 제외한 유일한 웹 문서 선택 */
export function readDocument(accessibility: Accessibility): DocumentView | null {
  const depths = parseTreeDepths(accessibility);
  if (!depths) return null;
  const candidates = findTopLevelDocuments(accessibility, depths, url => /^https?:\/\//iu.test(url));
  if (candidates.length !== 1) return null;
  const start = candidates[0];
  const root = accessibility.elements[start];
  const elements: ElementInfo[] = [root];
  const documentDepths = [0];
  let nestedDepth: number | null = null;
  for (let i = start + 1; i < depths.length && depths[i] > depths[start]; i++) {
    if (nestedDepth !== null && depths[i] <= nestedDepth) nestedDepth = null;
    if (nestedDepth !== null) continue;
    if (accessibility.elements[i].role === 'document') { nestedDepth = depths[i]; continue; }
    elements.push(accessibility.elements[i]);
    documentDepths.push(depths[i] - depths[start]);
  }
  return { url: root.value!, title: root.name, bounds: root.bounds, elements, depths: documentDepths };
}

/** @description 사각형의 화면 내 교차 판별 */
function _intersects(a: Rect, b: Rect): boolean {
  return a.width > 0 && a.height > 0 && b.width > 0 && b.height > 0 &&
    a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

/** @description 같은 문서의 관찰된 조각 주소 판별 */
function _fragment(url: string, documentUrl: string): string | null {
  try {
    const target = new URL(url, documentUrl);
    const current = new URL(documentUrl);
    if (!target.hash || target.origin !== current.origin || target.pathname !== current.pathname || target.search !== current.search) return null;
    return target.href;
  } catch { return null; }
}

/** @description 제목에 포함된 보조 링크 문구 제거 */
function _headingText(elements: ElementInfo[], depths: number[], index: number, query: string): string {
  let text = elements[index].name.trim();
  if (matchesDocumentHeading(query, text)) return text;
  for (let i = index + 1; i < elements.length && depths[i] > depths[index]; i++) {
    const child = elements[i];
    if (child.role === 'hyperlink' && child.name && text.endsWith(child.name)) {
      const withoutLink = text.slice(0, -child.name.length).trimEnd();
      if (!withoutLink) continue;
      text = withoutLink;
      if (matchesDocumentHeading(query, text)) return text;
    }
  }
  return text;
}

/** @description 문단 내 링크와 링크로 표현된 다음 제목 구분 */
function _isLinkedHeading(elements: ElementInfo[], depths: number[], index: number): boolean {
  const text = elements[index].name.trim();
  for (let i = index + 1; i < elements.length && depths[i] > depths[index]; i++) {
    const child = elements[i];
    if (child.role !== 'hyperlink' || !child.name) continue;
    if (text === child.name.trim() || (child.automationId && text.startsWith(child.name))) return true;
  }
  return false;
}

/** @description 실제 제목과 그 뒤의 본문 및 관찰된 절 주소 선택 */
export function findSection(doc: DocumentView, query: string): { heading: string; excerpt: string; visible: boolean; region?: Rect; fragmentUrl?: string } | null {
  const depths = doc.depths;
  const { elements } = doc;
  const matches: { index: number; heading: string; body: ElementInfo }[] = [];
  for (let i = 1; i < elements.length; i++) {
    const element = elements[i];
    if (element.role !== 'text' && element.role !== 'heading') continue;
    const heading = _headingText(elements, depths, i, query);
    if (!matchesDocumentHeading(query, heading)) continue;
    let hasLink = false;
    let next = i + 1;
    for (; next < elements.length && depths[next] > depths[i]; next++) {
      if (elements[next].role === 'hyperlink') hasLink = true;
    }
    if (element.role !== 'heading' && !hasLink) continue;
    let body: ElementInfo | undefined;
    for (let j = next; j < elements.length && depths[j] >= depths[i]; j++) {
      if (depths[j] !== depths[i]) continue;
      if (elements[j].role === 'heading') break;
      if (elements[j].role === 'text') {
        if (_isLinkedHeading(elements, depths, j)) break;
        if (/[\p{L}\p{N}]/u.test(elements[j].name)) { body = elements[j]; break; }
      }
    }
    if (body) matches.push({ index: i, heading, body });
  }
  if (matches.length !== 1) return null;
  const match = matches[0];
  const anchorIds = new Set<string>();
  for (let i = match.index + 1; i < elements.length && depths[i] > depths[match.index]; i++) {
    if (elements[i].role === 'hyperlink' && elements[i].automationId) anchorIds.add(elements[i].automationId);
  }
  const fragments = new Set<string>();
  for (let i = 1; i < elements.length; i++) {
    const link = elements[i];
    if (link.role !== 'hyperlink' || !link.value) continue;
    const url = _fragment(link.value, doc.url);
    if (!url) continue;
    const hash = new URL(url).hash.slice(1);
    const adjacent = elements[i + 1];
    const tocTitle = adjacent && depths[i + 1] === depths[i] && adjacent.role === 'text'
      ? `${link.name}${adjacent.name}` : '';
    if ([...anchorIds].some(id => encodeURI(id) === hash) || matchesDocumentHeading(query, tocTitle)) fragments.add(url);
  }
  const result: { heading: string; excerpt: string; visible: boolean; region?: Rect; fragmentUrl?: string } = {
    heading: match.heading,
    excerpt: match.body.name.trim(),
    visible: _intersects(elements[match.index].bounds, doc.bounds) && _intersects(match.body.bounds, doc.bounds),
  };
  if (result.visible) {
    const headingBounds = elements[match.index].bounds;
    const bodyBounds = match.body.bounds;
    const left = Math.max(0, doc.bounds.x, Math.min(headingBounds.x, bodyBounds.x));
    const top = Math.max(0, doc.bounds.y, Math.min(headingBounds.y, bodyBounds.y));
    const right = Math.min(doc.bounds.x + doc.bounds.width, Math.max(
      headingBounds.x + headingBounds.width, bodyBounds.x + bodyBounds.width,
    ));
    const bottom = Math.min(doc.bounds.y + doc.bounds.height, Math.max(
      headingBounds.y + headingBounds.height, bodyBounds.y + bodyBounds.height,
    ));
    if (right > left && bottom > top) result.region = { x: left, y: top, width: right - left, height: bottom - top };
  }
  if (fragments.size === 1) result.fragmentUrl = [...fragments][0];
  return result;
}
