import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { matchesDocumentHeading, selectDocumentTitle } from '../document-match.mjs';

describe('문서 제목 정규화', () => {
    test('유니코드 호환 문자, 대소문자, 대시, 공백, 점 숫자 표기를 정규화', () => {
        assert.equal(selectDocumentTitle('２.４. Product-4 . 2　Notes', ['product 4.2 NOTES']), 0);
        assert.equal(matchesDocumentHeading('Product-4.2 Notes', '2.4. Product 4 . 2 NOTES'), true);
    });

    test('문서 제목을 주제의 가장 긴 선행 부분으로 선택', () => {
        assert.equal(selectDocumentTitle('2.4. Product 4.2 Notes', ['Product-4', 'Product 4.2']), 1);
        assert.equal(selectDocumentTitle('Product 4.2 Notes', ['Product-4']), 0);
        assert.equal(selectDocumentTitle('Operating systems File management', ['Operating systems']), 0);
    });

    test('완전 일치는 부분 제목 후보보다 우선', () => {
        assert.equal(selectDocumentTitle('Product 4', ['Product', 'Product-4']), 1);
    });

    test('같은 최상위 후보는 모호한 결과로 처리', () => {
        assert.equal(selectDocumentTitle('Product 4.2 Notes', ['Product 4.2', 'Product-4.2']), null);
        assert.equal(selectDocumentTitle('Product 4.2', ['Product 4.2', 'Product-4.2']), null);
    });

    test('관련 없는 언급이나 형제 번호 일부를 제목으로 선택하지 않음', () => {
        assert.equal(selectDocumentTitle('Notes about Product 4.2', ['Product 4']), null);
        assert.equal(selectDocumentTitle('Product 40.2 Notes', ['Product 4']), null);
        assert.equal(selectDocumentTitle('Product 4.20 Notes', ['Product 4.2']), null);
        assert.equal(matchesDocumentHeading('Product 4.2 Notes', '2.4. Product-4.2 Notes and Details'), false);
    });

    test('C++와 C# 같은 의미 있는 기호를 구분', () => {
        assert.equal(selectDocumentTitle('C++ Guide', ['C#', 'C+', 'C++']), 2);
        assert.equal(matchesDocumentHeading('C++ Guide', '1.2. c++-guide'), true);
        assert.equal(matchesDocumentHeading('C++', 'C#'), false);
    });
});
