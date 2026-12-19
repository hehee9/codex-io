/** @description 문서 범위, 절 본문과 조각 주소의 근거 검증 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readDocument, findSection } from '../dist/document-view.js';

const viewport = { x: 0, y: 0, width: 800, height: 600 };
const visible = { x: 10, y: 100, width: 300, height: 40 };
const offscreen = { ...visible, y: 1200 };
const url = 'https://example.org/article';

function snapshot(rows, truncated = false) {
  const elements = rows.map(([depth, role, name, extra = {}], index) => ({
    index: index + 1, role, name, automationId: '', enabled: true, focused: false,
    password: false, bounds: visible, ...extra,
  }));
  return { elements, truncated, tree: rows.map(([depth], index) => `${'  '.repeat(depth)}[${index + 1}] ${elements[index].role}`).join('\n') };
}

function article(position = offscreen) {
  return snapshot([
    [0, 'window', 'window'],
    [1, 'edit', 'address', { value: 'https://other.example/' }],
    [1, 'document', 'Article', { value: url, bounds: viewport }],
    [2, 'hyperlink', '2.1', { value: `${url}#section-2` }],
    [2, 'text', '. Example Model'],
    [2, 'document', 'embedded', { value: 'https://embedded.example/' }],
    [3, 'text', 'Embedded content'],
    [2, 'text', '2.1. Example Model [edit]', { bounds: position }],
    [3, 'hyperlink', '2.1.', { automationId: 'section-2', bounds: position }],
    [3, 'hyperlink', '[edit]', { bounds: position }],
    [2, 'table', 'facts', { bounds: position }],
    [2, 'text', 'This paragraph explains the topic in useful detail.', { bounds: position }],
    [1, 'text', 'toolbar leakage'],
  ]);
}

test('유일한 본문 문서만 선택하고 중첩 문서와 도구 모음 제외', () => {
  const doc = readDocument(article());
  assert.equal(doc.url, url);
  assert.equal(doc.title, 'Article');
  assert.equal(doc.elements.some(element => element.name === 'Embedded content'), false);
  assert.equal(doc.elements.some(element => element.name === 'toolbar leakage'), false);
  assert.equal(readDocument({ ...article(), truncated: true }), null);
  assert.equal(readDocument({ ...article(), tree: '[1] window' }), null);
  const ambiguous = snapshot([[0, 'window', ''], [1, 'document', 'A', { value: url }], [1, 'document', 'B', { value: 'https://example.org/b' }]]);
  assert.equal(readDocument(ambiguous), null);
});

test('실제 절과 목차 주소를 연결하고 제목과 본문이 모두 보일 때만 표시', () => {
  const hidden = findSection(readDocument(article()), 'example model');
  assert.deepEqual(hidden, {
    heading: '2.1. Example Model', excerpt: 'This paragraph explains the topic in useful detail.',
    visible: false, fragmentUrl: `${url}#section-2`,
  });
  assert.equal(findSection(readDocument(article(visible)), 'Example Model').visible, true);
  assert.equal(findSection(readDocument(article()), 'Different Model'), null);
});

test('보이는 절의 제목과 첫 본문을 아우르는 영역을 반환하고 문서 경계와 창 좌표로 자름', () => {
  const doc = readDocument(article(visible));
  const heading = doc.elements.find(element => element.name.startsWith('2.1. Example Model'));
  const body = doc.elements.find(element => element.name.startsWith('This paragraph'));
  heading.bounds = { x: 80, y: 120, width: 100, height: 24 };
  body.bounds = { x: 200, y: 168, width: 180, height: 62 };
  assert.deepEqual(findSection(doc, 'Example Model').region, { x: 80, y: 120, width: 300, height: 110 });

  doc.bounds = { x: -30, y: -10, width: 250, height: 180 };
  heading.bounds = { x: -20, y: -5, width: 60, height: 30 };
  body.bounds = { x: 180, y: 120, width: 90, height: 100 };
  const clipped = findSection(doc, 'Example Model');
  assert.equal(clipped.visible, true);
  assert.deepEqual(clipped.region, { x: 0, y: 0, width: 220, height: 170 });
});

test('검색 링크나 중복 제목을 실제 절로 취급하지 않음', () => {
  const linkOnly = snapshot([[0, 'window', ''], [1, 'document', 'A', { value: url, bounds: viewport }],
    [2, 'hyperlink', 'Example Model', { value: `${url}#other` }],
    [2, 'text', 'This search result includes a long descriptive snippet.']]);
  assert.equal(findSection(readDocument(linkOnly), 'Example Model'), null);
  const duplicated = snapshot([
    [0, 'window', ''], [1, 'document', 'A', { value: url, bounds: viewport }],
    [2, 'heading', 'Example Model'], [2, 'text', 'The first substantial explanatory paragraph.'],
    [2, 'heading', 'Example Model'], [2, 'text', 'The second substantial explanatory paragraph.'],
  ]);
  assert.equal(findSection(readDocument(duplicated), 'Example Model'), null);
});

test('다른 절이나 다른 문서의 주소를 잘못 연결하지 않음', () => {
  const state = article(visible);
  state.elements[3].name = '7.3';
  state.elements[3].value = `${url}#unrelated`;
  state.elements[4].name = '. Another Topic';
  const result = findSection(readDocument(state), 'Example Model');
  assert.equal(result.fragmentUrl, undefined);
  state.elements[3].name = '2.1';
  state.elements[3].value = 'https://other.example/article#section-2';
  state.elements[4].name = '. Example Model';
  assert.equal(findSection(readDocument(state), 'Example Model').fragmentUrl, undefined);
});

test('짧은 사실 본문은 인정하고 구두점만 있는 본문은 무시', () => {
  const state = snapshot([
    [0, 'window', ''], [1, 'document', 'A', { value: url, bounds: viewport }],
    [2, 'heading', 'Example Model'], [2, 'text', '...'],
    [2, 'text', '가격: 5원'],
  ]);
  const doc = readDocument(state);
  assert.equal(findSection({ ...doc }, 'Example Model').excerpt, '가격: 5원');
  state.elements[4].name = '  ...  ';
  assert.equal(findSection(readDocument(state), 'Example Model'), null);
});

test('제목 전체가 링크여도 유지하고 본문 안의 링크는 본문을 막지 않음', () => {
  const state = snapshot([
    [0, 'window', ''], [1, 'document', 'A', { value: url, bounds: viewport }],
    [2, 'text', 'Example Model'], [3, 'hyperlink', 'Example Model'],
    [2, 'text', '이 문단은 참고 자료를 설명합니다.'], [3, 'hyperlink', '참고 자료'],
  ]);
  const section = findSection(readDocument(state), 'Example Model');
  assert.equal(section.heading, 'Example Model');
  assert.equal(section.excerpt, '이 문단은 참고 자료를 설명합니다.');
});

test('다음 절 제목을 본문으로 오인하지 않음', () => {
  const state = snapshot([
    [0, 'window', ''], [1, 'document', 'A', { value: url, bounds: viewport }],
    [2, 'text', 'First'], [3, 'hyperlink', 'First'],
    [2, 'text', '2. Next section [edit]'],
    [3, 'hyperlink', '2.', { automationId: 'next' }], [3, 'hyperlink', '[edit]'],
    [2, 'text', '다음 절의 본문입니다.'],
  ]);
  assert.equal(findSection(readDocument(state), 'First'), null);
});
