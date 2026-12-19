import type { DocumentResult } from '../../io-live/document-match.mjs';
import { selectDocumentTitle } from '../../io-live/document-match.mjs';
import { revealDocumentSection } from './document-section.js';
import type { LocalTab } from './tab.js';

type Candidate = { title: string; url: string };

/** @description 사이트 검색 결과에서 문서를 선택하고 요청한 구간 확인 */
export async function findOnSite(tab: LocalTab, site: string, query: string): Promise<DocumentResult> {
  await tab.goto(site, { waitUntil: 'domcontentloaded' });
  if (await tab.getJsDialog()) {
    return { status: 'review', url: await tab.url(), title: await tab.title(), reason: 'A dialog opened while loading the site.' };
  }
  const origin = new URL(site).origin;
  if (new URL(await tab.url()).origin !== origin) {
    return { status: 'review', url: await tab.url(), title: await tab.title(), reason: 'The site navigated to a different origin.' };
  }
  const inputs = tab.playwright.locator('input');
  let searchIndexes: number[] = [];
  const searchDeadline = Date.now() + 5000;
  do {
    searchIndexes = await inputs.evaluateAll(elements => elements.flatMap((element, index) => {
      const input = element as HTMLInputElement;
      const style = getComputedStyle(input);
      if (!input.getClientRects().length || style.visibility !== 'visible' || input.disabled || input.readOnly) return [];
      const searchForm = input.closest('form[role="search"], [role="search"]');
      const label = [input.getAttribute('aria-label'), input.placeholder, input.name,
        ...Array.from(input.labels ?? [], item => item.textContent)].join(' ');
      const isSearch = input.type === 'search' || input.getAttribute('role') === 'searchbox' ||
        ((input.type === 'text' || input.type === '') && (searchForm || /search|검색/i.test(label)));
      return isSearch ? [index] : [];
    }));
    if (searchIndexes.length) break;
    await tab.playwright.waitForTimeout(200);
  } while (Date.now() < searchDeadline);

  if (searchIndexes.length !== 1) {
    return { status: 'review', url: await tab.url(), title: await tab.title(),
      reason: searchIndexes.length ? 'Multiple search fields were found.' : 'No visible search field was found.' };
  }

  const readResults = () => tab.playwright.evaluate((siteOrigin: string) => {
    const resultRegions = Array.from(document.querySelectorAll(':is(main, article, [role="main"])'));
    const busy = resultRegions.some(region =>
      region.closest('[aria-busy="true"]') !== null || region.querySelector('[aria-busy="true"]') !== null);
    const links = document.querySelectorAll(
      ':is(main, article, [role="main"]) :is(h1,h2,h3,h4,h5,h6) a[href], ' +
      ':is(main, article, [role="main"]) a[href]:has(:is(h1,h2,h3,h4,h5,h6))',
    );
    const candidates: { title: string; url: string }[] = [];
    const seen = new Set<string>();
    for (const node of links) {
      const link = node as HTMLAnchorElement;
      const style = getComputedStyle(link);
      if (!link.getClientRects().length || style.visibility !== 'visible' ||
          link.closest('nav, aside, header, footer, [role="navigation"]')) continue;
      if (!['http:', 'https:'].includes(link.protocol) || link.origin !== siteOrigin) continue;
      const url = new URL(link.href);
      if (url.pathname === location.pathname && url.search === location.search) continue;
      url.hash = '';
      const heading = link.querySelector('h1,h2,h3,h4,h5,h6');
      const title = (heading instanceof HTMLElement ? heading.innerText : link.innerText).trim();
      if (!title || seen.has(url.href)) continue;
      seen.add(url.href);
      candidates.push({ title, url: url.href });
    }
    return { documentReady: document.readyState === 'complete', busy, origin: location.origin, candidates };
  }, origin);

  const before = await readResults();
  if (before.origin !== origin) {
    return { status: 'review', url: await tab.url(), title: await tab.title(), reason: 'The site navigated to a different origin.' };
  }
  const input = inputs.nth(searchIndexes[0]);
  const searchAction = await input.evaluate(element => {
    const form = (element as HTMLInputElement).form;
    if (!form) return location.href;
    const submitter = Array.from(document.querySelectorAll('button, input')).find(node => {
      const control = node as HTMLButtonElement | HTMLInputElement;
      return control.form === form && control.type === 'submit' && !control.disabled;
    }) as HTMLButtonElement | HTMLInputElement | undefined;
    return submitter?.hasAttribute('formaction') ? submitter.formAction : form.action;
  });
  if (new URL(searchAction).origin !== origin) {
    return { status: 'review', url: await tab.url(), title: await tab.title(), reason: 'The search form would submit to a different origin.' };
  }
  await input.fill(query, { timeout: 5000 });
  if (new URL(await tab.url()).origin !== origin) {
    return { status: 'review', url: await tab.url(), title: await tab.title(), reason: 'The site navigated to a different origin while entering the search query.' };
  }
  await input.press('Enter', { timeout: 5000 });
  if (await tab.getJsDialog()) {
    return { status: 'review', url: await tab.url(), title: await tab.title(), reason: 'A dialog opened during the search.' };
  }

  let candidates: Candidate[] = [];
  let previous = '';
  let stableSince = 0;
  const beforeCandidates = JSON.stringify(before.candidates);
  const resultsDeadline = Date.now() + 8000;
  while (Date.now() < resultsDeadline) {
    let result: Awaited<ReturnType<typeof readResults>>;
    try {
      result = await readResults();
    } catch (error) {
      if (!(error instanceof Error) || !/execution context was destroyed|cannot find context/i.test(error.message)) throw error;
      await tab.playwright.waitForTimeout(200);
      continue;
    }
    if (result.origin !== origin) {
      return { status: 'review', url: await tab.url(), title: await tab.title(), reason: 'The search navigated to a different origin.' };
    }
    const current = JSON.stringify(result.candidates);
    if (result.busy || !result.candidates.length || current === beforeCandidates) {
      previous = '';
      stableSince = 0;
    } else if (result.documentReady && selectDocumentTitle(query, result.candidates.map(candidate => candidate.title)) !== null) {
      candidates = result.candidates;
      break;
    } else if (current !== previous) {
      previous = current;
      stableSince = Date.now();
    } else if (Date.now() - stableSince >= 400) {
      candidates = result.candidates;
      break;
    }
    await tab.playwright.waitForTimeout(200);
  }

  const selected = selectDocumentTitle(query, candidates.map(candidate => candidate.title));
  if (selected === null) {
    return { status: 'review', url: await tab.url(), title: await tab.title(),
      reason: candidates.length ? 'Could not confidently select a document from the search results.' : 'Could not verify the search results.',
      ...(candidates.length ? { candidates: candidates.slice(0, 12) } : {}) };
  }

  if (new URL(await tab.url()).origin !== origin) {
    return { status: 'review', url: await tab.url(), title: await tab.title(), reason: 'The search results navigated to a different origin.' };
  }
  await tab.goto(candidates[selected].url, { waitUntil: 'domcontentloaded' });
  if (new URL(await tab.url()).origin !== origin) {
    return { status: 'review', url: await tab.url(), title: await tab.title(), reason: 'The document navigated to a different origin.',
      candidates: [candidates[selected]] };
  }
  if (await tab.getJsDialog()) {
    return { status: 'review', url: await tab.url(), title: await tab.title(), reason: 'A dialog opened while opening the document.' };
  }
  const result = await revealDocumentSection(tab, query);
  return result ?? { status: 'review', url: await tab.url(), title: await tab.title(),
    reason: 'Could not verify the requested section in the document.', candidates: [candidates[selected]] };
}
