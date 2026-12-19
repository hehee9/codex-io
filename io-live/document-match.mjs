/** @description 공유 문서 제목 및 제목 일치 판별 */

/** @description 문서 주제 정규화 */
function _normalizeTopic(value) {
    let topic = value.normalize('NFKC').toLowerCase().trim();
    topic = topic.replace(/^\s*\d+(?:\s*\.\s*\d+)*\s*\.\s+/u, '');
    topic = topic.replace(/[\p{Dash_Punctuation}\u2212]+/gu, ' ');
    topic = topic.replace(/(?<=\d)\s*\.\s*(?=\d)/gu, '.');
    return topic.replace(/\s+/gu, ' ').trim();
}

/** @description 제목 선행 여부와 주제 경계 판별 */
function _isTopicPrefix(topic, query) {
    if (!topic || !query.startsWith(topic)) return false;
    const next = query[topic.length];
    return next === undefined || next === ' ' || (/^\.\d/u.test(query.slice(topic.length)) && /\d$/u.test(topic));
}

/** @description 제목 목록에서 고유한 최적 문서 제목 인덱스 선택 */
export function selectDocumentTitle(query, titles) {
    const normalizedQuery = _normalizeTopic(query);
    if (!normalizedQuery) return null;

    const normalizedTitles = titles.map(_normalizeTopic);
    const exactMatches = normalizedTitles
        .map((title, index) => title === normalizedQuery ? index : -1)
        .filter(index => index >= 0);
    if (exactMatches.length > 0) return exactMatches.length === 1 ? exactMatches[0] : null;

    const matches = normalizedTitles
        .map((title, index) => ({ title, index }))
        .filter(({ title }) => _isTopicPrefix(title, normalizedQuery));
    if (matches.length === 0) return null;

    const longestLength = Math.max(...matches.map(({ title }) => title.length));
    const longestMatches = matches.filter(({ title }) => title.length === longestLength);
    return longestMatches.length === 1 ? longestMatches[0].index : null;
}

/** @description 제목이 주제 전체와 일치하는지 판별 */
export function matchesDocumentHeading(query, heading) {
    const normalizedQuery = _normalizeTopic(query);
    return normalizedQuery !== '' && normalizedQuery === _normalizeTopic(heading);
}
