/** @description Codex 페이지에 Chrome IO 탭 목록 연결 */
import { installChromeMentions } from './chrome-mentions.mjs';
import { filterMentionTabs, listMentionTabs, tabMentionUri } from '../chrome-io/dist/mention-tabs.js';

const [portText, pidText] = process.argv.slice(2);
if (!/^\d+$/.test(portText ?? '') || !/^\d+$/.test(pidText ?? '')) {
    throw new Error('포트와 Codex 프로세스 ID가 필요합니다.');
}
const port = Number(portText);
const desktopPid = Number(pidText);
if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || !Number.isSafeInteger(desktopPid) || desktopPid < 1) {
    throw new Error('포트 또는 Codex 프로세스 ID가 올바르지 않습니다.');
}

const binding = '__codexChromeIOTabsSignal';
const origin = 'app://-';
const baseUrl = `http://127.0.0.1:${port}`;
const script = `if (location.origin === ${JSON.stringify(origin)} && window === window.top) (${installChromeMentions.toString()})(${JSON.stringify(binding)}, ${filterMentionTabs.toString()}, ${tabMentionUri.toString()});`;
const sockets = new Map();

/** @description Codex 대상에 탭 요청 바인딩과 렌더러 설치 */
function _attachTarget(target) {
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    sockets.set(target.id, socket);
    let messageId = 1000000;
    socket.addEventListener('open', () => {
        for (const command of [
            { id: 1, method: 'Page.enable' },
            { id: 2, method: 'Runtime.enable' },
            { id: 3, method: 'Runtime.addBinding', params: { name: binding } },
            { id: 4, method: 'Page.addScriptToEvaluateOnNewDocument', params: { source: script } },
            { id: 5, method: 'Runtime.evaluate', params: { expression: script } },
        ]) socket.send(JSON.stringify(command));
    });
    socket.addEventListener('message', (event) => {
        const message = JSON.parse(event.data);
        if (message.method !== 'Runtime.bindingCalled' || message.params.name !== binding) return;
        const requestId = message.params.payload;
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)) return;
        void listMentionTabs().then((tabs) => {
            if (socket.readyState !== WebSocket.OPEN) return;
            const detail = JSON.stringify({ requestId, tabs });
            const expression = `if (location.origin === ${JSON.stringify(origin)} && window === window.top) window.dispatchEvent(new CustomEvent(${JSON.stringify(binding)}, { detail: ${detail} }));`;
            socket.send(JSON.stringify({ id: messageId++, method: 'Runtime.evaluate', params: { expression } }));
        });
    });
    socket.addEventListener('error', () => socket.close());
    socket.addEventListener('close', () => {
        if (sockets.get(target.id) === socket) sockets.delete(target.id);
    });
}

/** @description 디버깅 대상 목록 조회 */
async function _requestTargets() {
    try {
        const response = await fetch(`${baseUrl}/json/list`, { signal: AbortSignal.timeout(1500) });
        return response.ok ? await response.json() : null;
    } catch (e) {
        if (e.name !== 'TypeError' && e.name !== 'TimeoutError' && e.name !== 'AbortError') {
            console.error(`${e.name}\n${e.message}\n${e.stack}`);
        }
        return null;
    }
}

/** @description 실행된 Codex 프로세스 생존 여부 확인 */
function _isDesktopRunning() {
    try {
        process.kill(desktopPid, 0);
        return true;
    } catch (e) {
        if (e.code === 'ESRCH') return false;
        throw e;
    }
}

async function main() {
    while (_isDesktopRunning()) {
        const targets = await _requestTargets();
        if (targets !== null) {
            for (const target of targets) {
                if (target.type === 'page' && /^app:\/\/-(?:\/|$)/.test(target.url) && !sockets.has(target.id)) {
                    _attachTarget(target);
                }
            }
        }
        await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    for (const socket of sockets.values()) socket.close();
    process.exit(0);
}

main().catch((e) => {
    console.error(`${e.name}\n${e.message}\n${e.stack}`);
    process.exitCode = 1;
});
