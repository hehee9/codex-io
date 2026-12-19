/** @description Chrome IO의 비활성 탭 사이트 검색과 본문 검증 통합 테스트 */

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ambiguousQuery, missingQuery, navigationQuery, navigationText, sectionQuery, sectionText, startSiteSearchFixture,
} from './fixtures/site-search.js';

test('Chrome IO 사이트 검색', { timeout: 60_000 }, async t => {
  const profile = process.env.CHROME_IO_TEST_PROFILE;
  assert.ok(profile && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(profile),
    'CHROME_IO_TEST_PROFILE에 테스트할 Chrome 프로필 UUID를 지정하세요.');
  // 브라우저로 전송하는 함수를 tsx가 변환하지 않도록 빌드 결과 사용
  const { createSession }: typeof import('../src/session.js') =
    await import(new URL('../dist/session.js', import.meta.url).href);
  const fixture = await startSiteSearchFixture();
  const output: unknown[] = [];
  const session = createSession({ write(value) { output.push(value); }, emitAudio() {}, emitImage() {} });
  let keptTab: { id: string; windowId: string; url: string; title: string } | undefined;
  let turnEnded = false;
  t.after(async () => {
    try {
      if (keptTab) {
        if (!turnEnded) await session.endTurn();
        const { id, windowId, url, title } = keptTab;
        const window = (await browser.listWindows()).find(item => item.tabs.some(tab => tab.id === id));
        if (!window) return;
        assert.equal(window.id, windowId, '다른 창으로 옮긴 탭은 닫으면 안 됩니다.');
        const current = window.tabs.find(tab => tab.id === id);
        assert.ok(current);
        assert.equal(current.active, false, '사용자가 선택한 탭은 닫으면 안 됩니다.');
        assert.equal(current.url, url, '주소가 바뀐 탭은 닫으면 안 됩니다.');
        assert.equal(current.title, title, '제목이 바뀐 탭은 닫으면 안 됩니다.');
        const tab = await browser.tabs.get(id);
        await tab.close();
        assert.ok(!(await browser.tabs.list()).some(item => item.id === id));
      }
    } finally {
      try { await session.close(); }
      finally {
        const closed = fixture.server[Symbol.asyncDispose]();
        fixture.server.closeAllConnections();
        await closed;
      }
    }
  });
  const browser = await session.cua.getBrowser({ id: profile });
  const _activeTabs = async () => (await browser.listWindows()).flatMap(window =>
    window.tabs.filter(tab => tab.active).map(tab => tab.id)).sort();
  const activeBefore = await _activeTabs();
  assert.ok(activeBefore.length, '기존 Chrome 창이 필요합니다.');
  const temporaryTabs: string[] = [];

  /** @description 실제 검색 호출 한 번의 출력과 비활성 탭 상태 확인 */
  const _lookup = async (query: string, site = fixture.url, keep?: boolean) => {
    const start = output.length;
    const tab = await session.cua.findOnSite({ browser: profile, site, query, sessionName: '🔎 사이트 검색 검사', keep });
    temporaryTabs.push(tab.id);
    assert.equal(output.length, start + 1, '검색 결과는 호출당 한 번 출력해야 합니다.');
    assert.deepEqual(await _activeTabs(), activeBefore);
    return { tab, result: output[start] };
  };

  await t.test('이전 결과를 건너뛰고 실제 문서의 목차 위치와 지연 본문 확인', async () => {
    const { tab, result } = await _lookup(sectionQuery);
    const destination = fixture.url + 'expedition#pack-list';
    assert.deepEqual(fixture.queries, [sectionQuery]);
    assert.ok(!fixture.requests.includes('/previous'), '이전 검색 링크를 열면 안 됩니다.');
    assert.ok(!fixture.requests.includes('/other'), '검색어가 요약에만 등장하는 다른 문서를 열면 안 됩니다.');
    assert.deepEqual(result, {
      tabId: tab.id, status: 'found', url: destination, title: '원정 안내 문서', heading: sectionQuery, excerpt: sectionText,
    });
    assert.equal(await tab.url(), destination);
    const headingTop = await tab.playwright.locator('#pack-list').evaluate(element => element.getBoundingClientRect().top);
    assert.ok(headingTop >= -1 && headingTop <= 100, `본문 제목이 화면 위에 표시되어야 합니다. top=${headingTop}`);
  });

  await t.test('검색 결과 페이지로 이동해도 실제 목록 갱신과 로딩 종료를 기다림', async () => {
    const { tab, result } = await _lookup(navigationQuery, fixture.url + 'navigation-search');
    const destination = fixture.url + 'map-guide';
    assert.equal(fixture.queries.at(-1), navigationQuery);
    assert.ok(fixture.requests.includes('/navigation-results'), '검색 양식이 새 문서로 이동해야 합니다.');
    assert.ok(!fixture.requests.includes('/old-map'), '새 문서에 복제된 이전 검색 링크를 열면 안 됩니다.');
    assert.ok(!fixture.requests.includes('/preview-map'), '갱신 중인 결과의 링크를 열면 안 됩니다.');
    assert.deepEqual(result, {
      tabId: tab.id, status: 'found', url: destination, title: '지도 안내 문서',
      heading: navigationQuery, excerpt: navigationText,
    });
    assert.equal(await tab.url(), destination);
  });

  await t.test('동일한 제목의 두 검색 결과는 보존을 요청해도 임시 검토 탭으로 표시', async () => {
    const { tab, result } = await _lookup(ambiguousQuery, fixture.url, true);
    assert.deepEqual(result, {
      tabId: tab.id, status: 'review', url: fixture.url, title: '탐사 자료 검색',
      reason: '검색 결과에서 문서를 확실히 선택할 수 없습니다.',
      candidates: [
        { title: ambiguousQuery, url: fixture.url + 'north' },
        { title: ambiguousQuery, url: fixture.url + 'south' },
      ],
    });
    assert.equal(await tab.url(), fixture.url);
    assert.ok(!fixture.requests.some(path => path === '/north' || path === '/south'));
  });

  await t.test('하위 제목과 오류 안내만 있는 문서를 본문으로 인정하지 않음', async () => {
    const { tab, result } = await _lookup(missingQuery);
    assert.deepEqual(result, {
      tabId: tab.id, status: 'review', url: fixture.url + 'event', title: '행사 안내 문서',
      reason: 'Could not verify the content following the heading.',
    });
    assert.equal(await tab.playwright.getByRole('heading', { name: missingQuery }).innerText(), missingQuery);
    assert.equal(await tab.playwright.getByRole('heading', { name: '행사 일정' }).innerText(), '행사 일정');
    assert.equal(await tab.playwright.getByRole('alert').innerText(), '요청한 문서가 삭제되었습니다.');
  });

  await t.test('보존을 요청한 검증 결과만 남김으로 표시', async () => {
    const start = output.length;
    const url = fixture.url + 'expedition#pack-list';
    const title = '원정 안내 문서';
    const tab = await session.cua.findOnSite({
      browser: profile, site: fixture.url, query: sectionQuery, sessionName: '🔎 사이트 검색 검사', keep: true,
    });
    assert.ok(tab.windowId, '보존할 테스트 탭의 창 ID가 필요합니다.');
    keptTab = { id: tab.id, windowId: tab.windowId, url, title };
    assert.equal(output.length, start + 1, '검색 결과는 호출당 한 번 출력해야 합니다.');
    assert.deepEqual(output[start], {
      tabId: tab.id, status: 'found', url, title, heading: sectionQuery, excerpt: sectionText, kept: true,
    });
    assert.deepEqual(await _activeTabs(), activeBefore);
  });

  await t.test('턴 종료 시 일반 검색 탭을 닫고 보존한 탭과 기존 활성 탭 유지', async () => {
    const list = () => session.cua.listTabs({ browser: profile, emit: false });
    const open = await list();
    for (const id of temporaryTabs) assert.ok(open.some(tab => tab.id === id));
    await session.endTurn();
    turnEnded = true;
    const remaining = await list();
    for (const id of temporaryTabs) assert.ok(!remaining.some(tab => tab.id === id));
    assert.ok(keptTab, '앞선 검색에서 보존할 탭을 받지 못했습니다.');
    const { id, url } = keptTab;
    assert.equal(remaining.find(tab => tab.id === id)?.url, url);
    assert.deepEqual(await _activeTabs(), activeBefore);
  });
});
