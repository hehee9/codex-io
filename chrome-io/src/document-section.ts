import type { LocalTab } from './tab.js';
import { matchesDocumentHeading, type DocumentResult } from '../../io-live/document-match.mjs';

type HeadingEvidence = { index: number; raw: string; variants: string[] };

/** @description 렌더링된 문서의 제목과 해당 본문 확인 및 위치 표시 */
export async function revealDocumentSection(tab: LocalTab, query: string): Promise<DocumentResult | null> {
  const deadline = Date.now() + 2500;
  let matching: HeadingEvidence[] = [];

  while (true) {
    const headings = await tab.playwright.evaluate(() => {
      const excluded = 'nav,aside,footer,form,[role="navigation"],[role="alert"],[role="status"],[hidden],[aria-hidden="true"]';
      const visible = (element: Element) => {
        if (element.closest(excluded)) return false;
        const style = getComputedStyle(element);
        return style.display !== 'none' && style.visibility === 'visible' && element.getClientRects().length > 0;
      };
      const compact = (text: string) => text.replace(/\s+/g, ' ').trim();
      return Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"]')).flatMap((heading, index) => {
        if (!visible(heading)) return [];
        const texts: { text: string; interactive: Element | null }[] = [];
        const walker = document.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const node = walker.currentNode;
          const parent = node.parentElement;
          if (!parent || !visible(parent) || parent.closest('button,[role="button"]')) continue;
          texts.push({ text: node.textContent || '', interactive: parent.closest('a') });
        }
        const raw = compact((heading as HTMLElement).innerText);
        const links = [...new Set(texts.map(item => item.interactive).filter((link): link is Element => link !== null))];
        const variants = [compact(texts.map(item => item.text).join(' ')),
          ...links.map(link => compact(texts.filter(item => item.interactive !== link).map(item => item.text).join(' ')))];
        return [{ index, raw, variants }];
      });
    });
    matching = headings.filter(heading => heading.variants.some(variant => matchesDocumentHeading(query, variant)));
    if (matching.length > 1) {
      return { status: 'review', url: await tab.url(), title: await tab.title(), reason: 'Multiple body headings match the query.' };
    }
    if (matching.length === 1) {
      const heading = matching[0];
      const section = await tab.playwright.evaluate(({ index, raw }) => {
        const selector = 'h1,h2,h3,h4,h5,h6,[role="heading"]';
        const excluded = 'nav,aside,header,footer,form,[role="navigation"],[role="alert"],[role="status"],[hidden],[aria-hidden="true"]';
        const visible = (element: Element) => {
          if (element.closest(excluded)) return false;
          const style = getComputedStyle(element);
          return style.display !== 'none' && style.visibility === 'visible' && element.getClientRects().length > 0;
        };
        const headingLevel = (heading: Element) => {
          const nativeLevel = /^H([1-6])$/.exec(heading.tagName);
          if (nativeLevel) return Number(nativeLevel[1]);
          const ariaLevel = heading.getAttribute('aria-level');
          if (ariaLevel === null) return null;
          const level = Number(ariaLevel);
          return Number.isInteger(level) && level > 0 ? level : null;
        };
        const compact = (text: string) => text.replace(/\s+/g, ' ').trim();
        const target = document.querySelectorAll(selector)[index];
        if (!target || compact((target as HTMLElement).innerText) !== raw) return { kind: 'changed' as const };
        const targetLevel = headingLevel(target);
        const root = target.closest('main,article,[role="main"]') || document.body;
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
        walker.currentNode = target;
        const content: string[] = [];
        while (walker.nextNode()) {
          const node = walker.currentNode;
          if (!root.contains(node)) break;
          if (node instanceof Element && node.matches(selector) && visible(node) && !target.contains(node)) {
            const nextLevel = headingLevel(node);
            if (targetLevel === null || nextLevel === null || nextLevel <= targetLevel) break;
          }
          if (node.nodeType !== Node.TEXT_NODE || target.contains(node)) continue;
          const parent = node.parentElement;
          if (!parent || !visible(parent) || parent.closest(`${selector},a,button,[role="button"],script,style`)) continue;
          if (!parent.closest('p,li,dd,blockquote,pre,td,div,section')) continue;
          const text = compact(node.textContent || '');
          if (text) content.push(text);
          if (content.join(' ').length >= 600) break;
        }
        const excerpt = compact(content.join(' ')).slice(0, 600);
        if (!excerpt) return { kind: 'empty' as const };

        const targets = [target, ...Array.from(target.querySelectorAll('[id]'))];
        let current: Element = target;
        while (current !== root) {
          const previous = current.previousElementSibling;
          if (previous && !compact(previous.textContent || '')) {
            targets.push(previous, ...Array.from(previous.querySelectorAll('[id]')));
          }
          const parent = current.parentElement;
          if (!parent || parent === root) break;
          const before = document.createRange();
          before.selectNodeContents(parent);
          before.setEndBefore(target);
          if (compact(before.toString())) break;
          targets.push(parent);
          current = parent;
        }
        const ids = new Set(targets.map(element => element.id).filter(Boolean));
        for (const link of document.querySelectorAll<HTMLAnchorElement>('a[href]')) {
          const url = new URL(link.href, location.href);
          if (url.origin !== location.origin || url.pathname !== location.pathname || url.search !== location.search || !url.hash) continue;
          if ([...ids].some(id => new URL(`#${id}`, location.href).hash === url.hash)) {
            location.hash = url.hash;
            break;
          }
        }
        target.scrollIntoView({ block: 'start' });
        return { kind: 'found' as const, excerpt, url: location.href, title: document.title };
      }, heading);
      if (section.kind === 'found') {
        return { status: 'found', url: section.url, title: section.title,
          heading: heading.variants.find(variant => matchesDocumentHeading(query, variant))!, excerpt: section.excerpt };
      }
    }
    if (Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, 200));
  }

  if (matching.length === 0) return null;
  return { status: 'review', url: await tab.url(), title: await tab.title(), reason: 'Could not verify the content following the heading.' };
}
