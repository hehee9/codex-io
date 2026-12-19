/** @description Windows 접근성 관찰을 사용하는 사이트 검색 경로 검증 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSky } from '../dist/sky.js';

const window = { id: 123, app: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', pid: 42, title: 'Previous page - Chrome' };
const site = 'https://wiki.example.org/';
const newTabUrl = 'chrome://new-tab-page/';
const query = 'Example 2.1 Mini';
const resultsUrl = `${site}search?q=Example+2.1+Mini`;
const articleUrl = `${site}wiki/Example_2.1`;
const fragmentUrl = `${articleUrl}#release-details`;
const searchTitle = 'Search results';
const articleTitle = 'Example 2.1';
const articleWindow = { ...window, title: `${articleTitle} | Example Wiki - Chrome` };
const resultLink = [2, 'hyperlink', articleTitle, { value: articleUrl }];
const foreignLink = [2, 'hyperlink', query, { value: 'https://other.example/wiki/Example_2.1_Mini' }];
const heading = `3. ${query}`;
const excerpt = '가격: 5원';
const searchId = 'search-input';
const viewport = { x: 0, y: 100, width: 800, height: 600 };
const visible = { x: 10, y: 140, width: 300, height: 24 };
const offscreen = { ...visible, y: 1200 };
const screenshotUrl = 'data:image/png;base64,AA==';


/** @description 브라우저 도구 모음과 별도 웹 문서 구성 */
function _page(value, title, children = [], { addressFocused = false, address = value, windowTitle = `${title} - Chrome` } = {}) {
  return [
    [0, 'window', windowTitle],
    [1, 'toolbar', 'Chrome toolbar'],
    [2, 'edit', 'Address and search bar', { value: address, focused: addressFocused, bounds: { ...visible, y: 40 } }],
    [1, 'document', title, { value, bounds: viewport }],
    ...children,
  ];
}

/** @description 빈 주소창과 URL이 없는 도구 모음 문서가 포함된 Chrome 트리 */
function _windowWithEmptyAddress(...content) {
  return [
    [0, 'window', 'Chrome'],
    [1, 'pane', ''],
    [2, 'pane', ''],
    [3, 'toolbar', 'Chrome toolbar'],
    [4, 'group', 'Address bar'],
    [5, 'edit', 'Address and search bar', { value: '', focused: true, bounds: { ...visible, y: 40 } }],
    [4, 'document', '', { automationId: 'view_1011' }],
    [3, 'pane', 'Web contents'],
    ...content,
  ];
}

/** @description 문서 내 검색란의 브라우저 관찰 */
function _searchPage(url = site, focused = false) {
  return _page(url, 'Example Wiki', [[2, 'edit', 'Search the wiki', { automationId: searchId, focused }]]);
}

/** @description 같은 문서에서 관찰한 목차 링크와 절 */
function _article(url, position) {
  const bodyBounds = { x: position.x + 10, y: position.y + 32, width: position.width + 40, height: 28 };
  return _page(url, articleTitle, [
    [2, 'hyperlink', '3', { value: fragmentUrl }],
    [2, 'text', `. ${query}`],
    [2, 'text', heading, { bounds: position }],
    [3, 'hyperlink', '3.', { automationId: 'release-details', bounds: position }],
    [2, 'text', excerpt, { bounds: bodyBounds }],
    [2, 'text', 'Other release information', { bounds: { ...bodyBounds, y: bodyBounds.y + 68 } }],
  ], { windowTitle: articleWindow.title });
}

/** @description 입력 사이에 네이티브 관찰 결과를 공급하는 모의 Chrome 창 */
function _route(t, steps) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let nextIndex = 1;
  let remainingViews = [];
  let currentRows = _page('https://previous.example/', 'Previous page');
  let currentElements;
  let inputs = 0;
  const captures = [];
  const images = [];
  const sky = createSky(async ({ op, args }) => {
    if (op === 'list_windows') return [window];
    if (op === 'get_window') {
      assert.deepEqual(args, { id: window.id, app: window.app });
      return { ...window, title: currentRows[0][2] };
    }
    assert.deepEqual(args.window, window);
    if (op === 'activate_window') return;
    if (op === 'get_window_state') {
      if (args.include_screenshot) {
        assert.equal(inputs, steps.length, '검색을 완료하기 전에 화면을 캡처했습니다.');
        assert.equal(remainingViews.length, 0, '절의 최종 화면을 관찰하기 전에 캡처했습니다.');
        assert.ok(args.region, '절 영역 대신 전체 화면을 캡처했습니다.');
        captures.push(args.region);
        return { window: { ...window, title: currentRows[0][2] }, accessibility: null, screenshots: [{ url: screenshotUrl }] };
      }
      assert.equal(args.include_text, true);
      assert.equal(args.include_screenshot, false);
      if (remainingViews.length) {
        const next = remainingViews.shift();
        if (next instanceof Error) throw next;
        currentRows = next;
      } else {
        // 같은 화면이 유지되는 경우 실제 대기 없이 제한 시간 경과를 재현.
        now += 60_000;
      }
      currentElements = currentRows.map(([, role, name, details]) => ({
        index: nextIndex++, role, name, automationId: '', bounds: visible, enabled: true, focused: false, password: false,
        ...details,
      }));
      const tree = currentRows.map(([depth, role, name], i) =>
        `${'  '.repeat(depth)}[${currentElements[i].index}] ${role} ${JSON.stringify(name)}`,
      ).join('\n');
      return { window: { ...window, title: currentRows[0][2] }, accessibility: { elements: currentElements, tree, truncated: false }, screenshots: [] };
    }
    assert.equal(remainingViews.length, 0, '새 관찰이 남아 있는데 입력을 시도했습니다.');
    const step = steps[inputs++];
    const action = args.key?.toUpperCase() ?? args.text ?? args.action;
    assert.deepEqual([op, action], step?.slice(0, 2), '예상하지 않은 입력입니다.');
    if (op === 'perform_secondary_action') {
      assert.equal(args.element_index, currentElements.find(element => element.automationId === searchId).index);
    }
    const views = step[2];
    if (views instanceof Error) throw views;
    remainingViews = views ? [...views] : [];
  }, async url => { images.push(url); });
  return {
    sky,
    complete(expectedRegion) {
      assert.equal(inputs, steps.length);
      assert.equal(remainingViews.length, 0);
      assert.deepEqual(captures, expectedRegion ? [expectedRegion] : []);
      assert.deepEqual(images, expectedRegion ? [screenshotUrl] : []);
    },
  };
}

/** @description 사이트를 여는 새 탭 입력 */
function _openSite(...views) {
  const newTab = _windowWithEmptyAddress(
    [4, 'document', 'New Tab', { value: newTabUrl, bounds: viewport }],
    [5, 'document', 'Background', { value: 'chrome-untrusted://new-tab-page/' }],
    [5, 'document', 'Background', { value: 'chrome-untrusted://new-tab-page/' }],
  );
  return [
    ['press_key', 'CTRL+T', [newTab]],
    ['type_text', site],
    ['press_key', 'ENTER', views],
  ];
}

/** @description 검색란에 포커스를 맞추고 검색하는 입력 */
function _submitQuery(focusViews, ...resultViews) {
  return [
    ['perform_secondary_action', 'Focus', focusViews],
    ['press_key', 'CTRL+A'],
    ['type_text', query],
    ['press_key', 'ENTER', resultViews],
  ];
}

test('페이지 전환 중 관찰을 다시 확인하고 실제 검색 링크와 절 주소로 이동', async t => {
  const stale = Object.assign(new Error('The element disappeared or was replaced.'), {
    code: 'STALE', operation: 'get_window_state', outcome: 'none',
  });
  const resultLinks = [[2, 'hyperlink', 'Example 2', { value: `${site}wiki/Example_2` }], foreignLink, resultLink];
  const results = _page(resultsUrl, searchTitle, resultLinks);
  const route = _route(t, [
    ..._openSite(stale, _searchPage('https://other.example/'), _searchPage()),
    ..._submitQuery(
      [_searchPage(`${site}different`, true), _searchPage(site, true)],
      _page(site, 'Example Wiki', [resultLink]), results,
      _page(`${site}other-tab`, 'Other tab'), results,
    ),
    ['press_key', 'CTRL+L', [
      _page(`${site}other-tab`, 'Other tab', [], { address: resultsUrl, addressFocused: true }),
      _page(resultsUrl, searchTitle, resultLinks, { addressFocused: true }),
    ]],
    ['type_text', articleUrl],
    ['press_key', 'ENTER', [_article(articleUrl, offscreen)]],
    ['press_key', 'CTRL+L', [_page(articleUrl, articleTitle, [], { addressFocused: true })]],
    ['type_text', fragmentUrl],
    ['press_key', 'ENTER', [_article(articleUrl, visible), _article(fragmentUrl, offscreen), _article(fragmentUrl, visible)]],
  ]);

  assert.deepEqual(await route.sky.find_on_site({ site: 'wiki.example.org', query }), {
    status: 'found', window: articleWindow, url: fragmentUrl, title: articleTitle, heading, excerpt,
  });
  route.complete();
});

test('캡처를 요청하면 확인한 절 제목과 첫 본문 영역만 이미지로 한 번 출력', async t => {
  const results = _page(resultsUrl, searchTitle, [resultLink]);
  const route = _route(t, [
    ..._openSite(_searchPage()),
    ..._submitQuery([_searchPage(site, true)], results),
    ['press_key', 'CTRL+L', [_page(resultsUrl, searchTitle, [resultLink], { addressFocused: true })]],
    ['type_text', articleUrl],
    ['press_key', 'ENTER', [results, _article(articleUrl, visible)]],
  ]);

  assert.deepEqual(await route.sky.find_on_site({ site, query, include_screenshot: true }), {
    status: 'found', window: articleWindow, url: articleUrl, title: articleTitle, heading, excerpt,
  });
  route.complete({ x: 10, y: 140, width: 350, height: 60 });
});

test('다른 페이지 안에 새 탭 문서가 있어도 사이트 주소를 입력하지 않음', async t => {
  const embedded = _windowWithEmptyAddress(
    [4, 'document', 'Other page', { value: 'https://other.example/', bounds: viewport }],
    [5, 'document', 'New Tab', { value: newTabUrl }],
  );
  const route = _route(t, [['press_key', 'CTRL+T', [embedded]]]);

  await assert.rejects(() => route.sky.find_on_site({ site, query }), /Chrome new tab/);
  route.complete();
});

test('검색란 포커스가 확인되지 않으면 검색어 입력 없이 검토를 반환', async t => {
  const route = _route(t, [
    ..._openSite(_searchPage()),
    ['perform_secondary_action', 'Focus', [_page(site, 'Example Wiki', [
      [2, 'edit', 'Search the wiki', { automationId: searchId }],
    ], { addressFocused: true })]],
  ]);

  const result = await route.sky.find_on_site({ site, query, window });
  assert.equal(result.status, 'review');
  assert.deepEqual(result.window, { ...window, title: 'Example Wiki - Chrome' });
  assert.equal(result.url, site);
  assert.match(result.reason, /focus/i);
  route.complete();
});

test('웹 문서 내부 도구 모음의 입력란을 Chrome 주소창으로 취급하지 않음', async t => {
  const route = _route(t, [
    ..._openSite(_searchPage()),
    ..._submitQuery([_searchPage(site, true)], _page(resultsUrl, searchTitle, [resultLink])),
    ['press_key', 'CTRL+L', [_page(resultsUrl, searchTitle, [
      [2, 'toolbar', 'Wiki toolbar'],
      [3, 'edit', 'Page address', { value: resultsUrl, focused: true }],
      resultLink,
    ])]],
  ]);

  await assert.rejects(() => route.sky.find_on_site({ site, query }), /address bar is focused/i);
  route.complete();
});

test('같은 제목의 서로 다른 결과는 이동하지 않고 후보로 반환', async t => {
  const otherArticle = `${site}wiki/Example_2.1_archive`;
  const route = _route(t, [
    ..._openSite(_searchPage()),
    ..._submitQuery([_searchPage(site, true)], _page(resultsUrl, searchTitle, [
      resultLink, [2, 'hyperlink', articleTitle, { value: otherArticle }], foreignLink,
    ])),
  ]);

  const result = await route.sky.find_on_site({ site, query, include_screenshot: true });
  assert.equal(result.status, 'review');
  assert.deepEqual(result.window, { ...window, title: `${searchTitle} - Chrome` });
  assert.equal(result.url, resultsUrl);
  assert.deepEqual(result.candidates, [{ title: articleTitle, url: articleUrl }, { title: articleTitle, url: otherArticle }]);
  route.complete();
});

test('포커스 입력 결과가 불명확하면 다시 시도하지 않고 오류를 전달', async t => {
  const failure = Object.assign(new Error('The element disappeared or was replaced.'), {
    code: 'STALE', operation: 'perform_secondary_action', outcome: 'unknown',
  });
  const route = _route(t, [
    ..._openSite(_searchPage()),
    ['perform_secondary_action', 'Focus', failure],
  ]);

  await assert.rejects(() => route.sky.find_on_site({ site, query, include_screenshot: true }), error => error === failure);
  route.complete();
});
