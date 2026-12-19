import type { Params } from '../contracts.js';
import { owns } from './tabs.js';

type Direct = { id: number | undefined };
type PageDownload = { guid: string; url: string };
type Waiter = {
  clientId: string;
  tabId: number;
  startedAfter: string;
  requestId?: string;
  url?: string;
  source?: Direct | PageDownload;
  resolve(path: string | null): void;
  reject(error: Error): void;
};

const pending = new Set<Waiter>();

/** @description 같은 탭에서 다음 다운로드를 기다리는 호출들에 최초 이벤트만 연결 */
function _begin(tabId: number, source: Direct | PageDownload) {
  for (const wait of pending) {
    if (wait.tabId !== tabId || wait.source || !owns(wait.clientId, tabId)) continue;
    if (wait.url && (!('guid' in source) || wait.url !== source.url)) continue;
    wait.source = source;
  }
}

/** @description 확장이 시작한 다운로드는 Chrome이 반환한 ID로만 추적 */
async function _readDirect(id: number) {
  const [item] = await chrome.downloads.search({ id });
  for (const wait of pending) {
    if (!wait.source || !('id' in wait.source) || wait.source.id !== id) continue;
    if (!item) wait.reject(new Error('The download record was deleted.'));
    else if (item.state === 'interrupted') wait.reject(new Error(`Download interrupted: ${item.error}`));
    else if (item.state === 'complete') wait.resolve(item.filename || null);
  }
}
function _rejectDirect(source: Direct, error: Error) {
  for (const wait of pending) if (wait.source === source) wait.reject(error);
}
chrome.downloads.onChanged.addListener(({ id, state }) => {
  if (state?.current !== 'complete' && state?.current !== 'interrupted') return;
  for (const { source } of pending) {
    if (source && 'id' in source && source.id === id) {
      void _readDirect(id).catch(error => _rejectDirect(source, error));
      return;
    }
  }
});

/**
 * @description 탭과 GUID가 일치하는 완료 이벤트의 실제 저장 경로 조회
 * @note 다운로드 목록에는 탭 ID와 GUID가 없으므로 일치하는 기록이 여러 개면 경로를 추측하지 않음
 */
chrome.debugger.onEvent.addListener(({ tabId }, method, params: Params = {}) => {
  if (tabId === undefined || !pending.size) return;
  if (method === 'Page.downloadWillBegin') {
    _begin(tabId, { guid: params.guid, url: params.url });
    return;
  }
  if (method !== 'Page.downloadProgress' || params.state === 'inProgress') return;
  for (const wait of pending) {
    const { source } = wait;
    if (wait.tabId !== tabId || !source || !('guid' in source) || source.guid !== params.guid) continue;
    if (params.state === 'canceled') {
      wait.reject(new Error('The download was interrupted.'));
      continue;
    }
    const query = { finalUrl: source.url, startedAfter: wait.startedAfter, state: 'complete' } as const;
    void chrome.downloads.search(query).then(items => {
      const matches = items.filter(item => !item.byExtensionId && item.bytesReceived === params.receivedBytes);
      wait.resolve(matches.length === 1 ? matches[0].filename || null : null);
    }, wait.reject);
  }
});

/** @description 연결 또는 턴 종료 시 해당 세션의 대기만 해제 */
export function clearDownloads(clientId?: string): void {
  for (const wait of pending) {
    if (clientId === undefined || wait.clientId === clientId) wait.reject(new Error('The download wait was canceled.'));
  }
}

/** @description 사용자 동작보다 먼저 대기 등록 후 완료 또는 중단까지 추적 */
export async function downloadCommand(clientId: string, method: string, p: Params): Promise<unknown> {
  const { tabId, timeoutMs, requestId, url } = p;
  if (!owns(clientId, tabId)) throw new Error('This session does not control the tab.');
  if (method === 'download.cancel') {
    for (const wait of pending) {
      if (wait.clientId === clientId && wait.tabId === tabId && requestId && requestId === wait.requestId) {
        wait.resolve(null);
      }
    }
    return null;
  }
  if (method !== 'download.wait' && method !== 'download.start') throw new Error(`Unknown download command: ${method}`);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('Invalid download wait timeout.');

  let wait: Waiter;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = new Promise<string | null>((resolve, reject) => {
    wait = {
      clientId, tabId, requestId, url: method === 'download.wait' ? url : undefined,
      startedAfter: new Date(Date.now() - 1).toISOString(), resolve, reject,
    };
    pending.add(wait);
    if (timeoutMs > 0) timer = setTimeout(() => reject(new Error('Download timed out.')), timeoutMs);
    if (method === 'download.start') {
      const source: Direct = { id: undefined };
      _begin(tabId, source);
      const filename = p.filename?.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
      void chrome.downloads.download({ url, filename: filename || undefined, saveAs: false }).then(id => {
        source.id = id;
        // 작은 파일은 ID가 전달되기 전에 이미 완료될 수 있습니다.
        return _readDirect(id);
      }).catch(error => _rejectDirect(source, error));
    }
  });
  return result.finally(() => {
    clearTimeout(timer);
    pending.delete(wait);
  });
}
