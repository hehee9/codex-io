/** @description 실제 계정 연결 없이 앱 서버 중계 규약을 확인하는 테스트 프로세스 */
import { createInterface } from 'node:readline';

const waiters = new Map();
const pendingInternal = new Set(['thread/read', 'thread/inject_items', 'turn/interrupt', 'turn/start']);

/** @description 앱 서버 표준 출력에 JSON-RPC 프레임 기록 */
function _send(message, sent) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`, sent);
}

for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params, result } = JSON.parse(line);
    if (pendingInternal.has(method)) {
        _send({ method: 'fixture/internal', params: { id, method, params } });
        continue;
    }
    switch (method) {
        case 'fixture/info':
            process.stderr.write('fixture stderr\n');
            _send({ id, result: {
                argv: process.argv.slice(2), cwd: process.cwd(),
                cli: process.env.CODEX_CLI_PATH, runtimeCli: process.env.CODEX_APP_RUNTIME_CLI_PATH,
                launcherVariables: ['CODEX_IO_STOCK_CLI', 'CODEX_IO_NODE'].filter(name => Object.hasOwn(process.env, name)),
            } });
            break;
        case 'fixture/echo':
        case 'turn/steer':
            _send({ id, result: params });
            break;
        case 'fixture/duplex':
            waiters.set(id, id);
            _send({ id, method: 'fixture/serverRequest', params });
            break;
        case 'fixture/emit':
            for (const message of params.messages) _send(message);
            _send({ id, result: null });
            break;
        case 'fixture/exit':
            _send({ id, result: null }, () => process.exit(params.code));
            break;
        default:
            if (method === undefined && waiters.delete(id)) _send({ id, result });
            else throw new Error(`Unexpected fixture message: ${line}`);
    }
}
