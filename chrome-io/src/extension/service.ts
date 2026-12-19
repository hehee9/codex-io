import type { Params } from '../contracts.js';
import { readTabContext } from './context.js';
import { clearDownloads, downloadCommand } from './downloads.js';
import { manage } from './management.js';
import { post, startPort } from './port.js';
import { releaseAll, releaseClient, tabCommand } from './tabs.js';

/** @description 여러 요청의 순서를 막지 않고 같은 클라이언트로 응답 전달 */
async function _dispatch(clientId: string, method: string, params: Params) {
  if (method === 'profile.info') {
    return {
      version: chrome.runtime.getManifest().version,
      fileAccess: await chrome.extension.isAllowedFileSchemeAccess(),
      userAgent: navigator.userAgent,
    };
  }
  if (method === 'tabs.context') return readTabContext(params.tabId);
  if (method === 'history' || method === 'management' || method === 'management.audit') {
    return manage(clientId, method, params);
  }
  if (method.startsWith('download.')) return downloadCommand(clientId, method, params);
  if (method === 'tabs.end') clearDownloads(clientId);
  return tabCommand(clientId, method, params);
}


startPort((clientId, message) => {
  if (message.event === 'disconnect') {
    clearDownloads(clientId);
    releaseClient(clientId);
    return;
  }
  const { id, method, params } = message;
  void _dispatch(clientId, method, params).then(
    result => post(clientId, { id, result: result ?? null }),
    (error: Error) => post(clientId, { id, error: error.message }),
  );
}, () => {
  clearDownloads();
  releaseAll();
});
