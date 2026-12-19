/** @description 디버거 연결 중에만 최상위 문서에 Chrome IO 파비콘 표시 */

// 플러그인의 assets/io.png와 같은 모양을 탭 배율에 맞춰 렌더링
const ICON_URL = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 128 128">' +
  '<rect x="4" y="4" width="120" height="120" rx="24" fill="#1a73e8"/>' +
  '<path fill="white" d="M27 30h27v12h-7v44h7v12H27V86h7V42h-7z"/>' +
  '<rect x="71" y="36" width="24" height="56" rx="12" stroke="white" stroke-width="12" fill="none"/>' +
  '</svg>',
);


/**
 * @description 확장 전용 실행 환경에서 문서별 파비콘 관리
 * @note 사이트가 지정한 주소와 노드 순서를 유지하고 Chrome의 아이콘 후보에서만 임시 제외
 */
function _setDocumentFavicon(active: boolean, url: string) {
  const scope = window as Window & { chromeIOReleaseFavicon?: () => void };
  if (!active) {
    scope.chromeIOReleaseFavicon?.();
    return;
  }
  if (scope.chromeIOReleaseFavicon || !document.head) return;

  const hidden = new Map<HTMLLinkElement, string | null>();
  const selector = 'link[rel~="icon" i]';
  let marker: HTMLLinkElement;

  function _restore(link: HTMLLinkElement, media: string | null) {
    if (link.media !== 'not all') return;
    if (media === null) link.removeAttribute('media');
    else link.media = media;
  }
  function _sync() {
    observer.disconnect();
    const head = document.head;
    for (const [link, media] of hidden) {
      if (link.parentElement !== head || !link.matches(selector)) {
        _restore(link, media);
        hidden.delete(link);
      }
    }
    // 원래 아이콘이 없던 사이트가 첫 번째 링크를 직접 갱신하면 해당 링크는 사이트에 반환
    if (!marker || marker.href !== url) {
      marker = document.createElement('link');
      marker.href = url;
    }
    if (head) {
      for (const link of head.querySelectorAll<HTMLLinkElement>(':scope > ' + selector)) {
        if (link === marker || link.media === 'not all') continue;
        hidden.set(link, link.getAttribute('media'));
        link.media = 'not all';
      }
      if (marker.rel !== 'icon') marker.rel = 'icon';
      if (marker.media) marker.removeAttribute('media');
      if (marker.parentElement !== head) head.append(marker);
      observer.observe(head, { childList: true, subtree: true, attributeFilter: ['rel', 'href', 'media'] });
    }
    observer.observe(document.documentElement, { childList: true });
  }
  function _release() {
    observer.disconnect();
    window.removeEventListener('pagehide', _release);
    delete scope.chromeIOReleaseFavicon;
    for (const [link, media] of hidden) _restore(link, media);
    if (marker.href === url) {
      // 링크 삭제만으로는 Chrome이 이전 아이콘을 유지할 수 있어 후보 재선택 유도
      marker.media = 'not all';
      marker.remove();
    }
  }

  const observer = new MutationObserver(_sync);
  scope.chromeIOReleaseFavicon = _release;
  window.addEventListener('pagehide', _release);
  _sync();
}


/** @description 대화상자나 스크립트 실행 제한으로 탭 제어가 지연되지 않도록 비동기 표시 */
export function setControlFavicon(tabId: number, active: boolean): void {
  void chrome.scripting.executeScript({
    target: { tabId }, world: 'ISOLATED', injectImmediately: true,
    func: _setDocumentFavicon, args: [active, ICON_URL],
  }).catch(() => {
    // Chrome 내부 페이지, 접근 제한 문서 또는 이미 닫힌 탭에서는 표시 생략
  });
}
