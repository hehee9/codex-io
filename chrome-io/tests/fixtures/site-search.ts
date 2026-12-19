/** @description 지연 검색과 문서 본문 검증용 루프백 사이트 */

import { once } from 'node:events';
import { createServer } from 'node:http';

export const sectionQuery = '원정 안내 준비물';
export const navigationQuery = '지도 사용법';
export const ambiguousQuery = '야영장 안내';
export const missingQuery = '행사 안내';
export const sectionText = '길에서 사용할 등불과 나침반을 챙깁니다.';
export const navigationText = '지도 방향을 맞춘 뒤 출발점을 확인합니다.';

/** @description 문서 공통 인코딩과 제목 추가 */
function _page(title: string, content: string) {
  return `<!doctype html><html lang="ko"><meta charset="utf-8"><title>${title}</title><body>${content}`;
}

/** @description 실제 검색어 요청과 문서 탐색을 기록하는 임시 서버 */
export async function startSiteSearchFixture() {
  const search = _page('탐사 자료 검색', `
    <form role="search" action="/find">
      <input type="search" name="q" aria-label="사이트 검색">
      <button>검색</button>
    </form>
    <main id="results"><h2><a href="/previous">${sectionQuery}</a></h2></main>
    <script>
      const form = document.querySelector('form');
      form.addEventListener('submit', async event => {
        event.preventDefault();
        const url = new URL(form.action);
        url.search = new URLSearchParams(new FormData(form));
        const response = await fetch(url);
        document.querySelector('#results').innerHTML = await response.text();
      });
    </script>`);
  const results = new Map([
    [sectionQuery, `
      <h2><a href="/other">다른 지역 안내</a></h2><p>${sectionQuery}</p>
      <h2><a href="/expedition">원정 안내</a></h2>`],
    [ambiguousQuery, `
      <h2><a href="/north">${ambiguousQuery}</a></h2>
      <h2><a href="/south">${ambiguousQuery}</a></h2>`],
    [missingQuery, `<h2><a href="/event">${missingQuery}</a></h2>`],
  ]);
  const staleNavigationResult = `<h2><a href="/old-map">${navigationQuery}</a></h2>`;
  const navigationResults = _page('지도 검색 결과', `
    <main><section id="map-results">${staleNavigationResult}</section></main>
    <script>
      (async () => {
        const list = document.querySelector('#map-results');
        const preview = await fetch('/map-preview-results');
        list.setAttribute('aria-busy', 'true');
        list.innerHTML = await preview.text();
        const final = await fetch('/map-final-results');
        list.innerHTML = await final.text();
        list.removeAttribute('aria-busy');
      })();
    </script>`);
  const navigationUpdates = new Map([
    ['/map-preview-results', `<h2><a href="/preview-map">${navigationQuery}</a></h2>`],
    ['/map-final-results', `<h2><a href="/map-guide">${navigationQuery}</a></h2>`],
  ]);
  const pages = new Map([
    ['/', search],
    ['/navigation-search', _page('지도 자료 검색', `
      <form role="search" action="/navigation-results">
        <input type="search" name="q" aria-label="사이트 검색">
        <button>검색</button>
      </form>
      <main>${staleNavigationResult}</main>`)],
    ['/map-guide', _page('지도 안내 문서', `
      <main>
        <h2>${navigationQuery}</h2>
        <section><div role="heading" aria-level="3">출발 전 점검</div><p>${navigationText}</p></section>
        <h1>별도 문서</h1><p>다른 문서에만 속하는 내용입니다.</p>
      </main>`)],
    ['/expedition', _page('원정 안내 문서', `
      <main>
        <h1>원정 안내</h1>
        <nav aria-label="목차"><a href="#pack-list">${sectionQuery}</a></nav>
        <div style="height: 150vh" aria-hidden="true"></div>
        <section>
          <h2 id="pack-list">${sectionQuery}<a href="/edit">편집</a></h2>
          <h3>공용 장비</h3>
          <p id="equipment"></p>
        </section>
        <h2>다음 구간</h2><p>이 구간은 검색 결과에 나오면 안 됩니다.</p>
        <div style="height: 150vh" aria-hidden="true"></div>
      </main>
      <script>
        (async () => {
          const response = await fetch('/equipment');
          document.querySelector('#equipment').textContent = await response.text();
        })();
      </script>`)],
    ['/previous', _page('이전 검색 문서', `<main><h1>${sectionQuery}</h1><p>이전 검색의 본문입니다.</p></main>`)],
    ['/other', _page('다른 지역 안내', '<main><h1>다른 지역 안내</h1><p>다른 문서의 본문입니다.</p></main>')],
    ['/event', _page('행사 안내 문서', `
      <main><h1>${missingQuery}</h1><section><h2>행사 일정</h2><p role="alert">요청한 문서가 삭제되었습니다.</p></section></main>`)],
  ]);
  const requests: string[] = [];
  const queries: string[] = [];
  const server = createServer((request, response) => {
    const address = new URL(request.url!, 'http://127.0.0.1');
    requests.push(address.pathname);
    if (address.pathname === '/find') {
      const query = address.searchParams.get('q')!;
      queries.push(query);
      if (!results.has(query)) return response.writeHead(404).end();
      // 이전 검색 결과를 유지한 상태에서 새 응답 수신
      setTimeout(() => response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        .end(results.get(query)), 800);
    } else if (address.pathname === '/navigation-results') {
      const query = address.searchParams.get('q')!;
      queries.push(query);
      if (query !== navigationQuery) return response.writeHead(404).end();
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(navigationResults);
    } else if (navigationUpdates.has(address.pathname)) {
      setTimeout(() => response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        .end(navigationUpdates.get(address.pathname)), 1100);
    } else if (address.pathname === '/equipment') {
      setTimeout(() => response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
        .end(sectionText), 600);
    } else if (pages.has(address.pathname)) {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(pages.get(address.pathname));
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('루프백 서버 포트가 없습니다.');
  return { server, url: `http://127.0.0.1:${address.port}/`, requests, queries };
}
