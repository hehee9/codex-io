/** @description 순정 앱 서버 이벤트로 관찰 대상 턴과 자동 중단 및 재개 추적 */
import { open } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';

const DELIVERY_MS = 9_000;
const TOOL_ITEMS = new Set([
    'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall',
    'subAgentActivity', 'webSearch', 'imageView', 'sleep', 'imageGeneration', 'contextCompaction',
]);
const RAW_TOOL_CALLS = new Set([
    'local_shell_call', 'function_call', 'tool_search_call', 'custom_tool_call',
    'web_search_call', 'image_generation_call', 'compaction', 'context_compaction',
]);
const THREAD_CHANGES = new Set([
    'thread/unsubscribe', 'thread/archive', 'thread/rollback', 'thread/revert',
    'thread/compact/start', 'review/start',
]);
const THREAD_ENDS = new Set(['thread/closed', 'thread/archived', 'thread/deleted', 'thread/reverted']);
const TURN_OPTIONS = ['outputSchema', 'serviceTierForTurn', 'cyberAccessProgram'];
const CODE_CELL_ENDS = new Set(['Script completed', 'Script failed', 'Script terminated']);
const ROLLOUT_CHUNK_BYTES = 64 * 1024;

/** @description 입력 메시지를 다시 보내지 않고 원래 도구와 관찰 결과만 전달 */
function _output({ namespace, label, dataUrl }, restart) {
    const text = restart ? `The screen changed, so the previous inference was interrupted automatically. Continue the same task using this observation. The user did not stop the turn.\n${label}` : label;
    return {
        name: 'observation', namespace,
        output: [{ type: 'input_text', text }, { type: 'input_image', image_url: dataUrl }],
    };
}

/** @description 현재 턴의 최근 코드 모드 호출 및 결과를 호출 ID와 셀 ID로 대조 */
function _codeCellRecord(line, turnId, outputs, cells) {
    if (!line.includes('"task_started"') && !line.includes('"custom_tool_call"') &&
        !line.includes('"custom_tool_call_output"') && !line.includes('"function_call"') &&
        !line.includes('"function_call_output"')) return;
    let record;
    try {
        record = JSON.parse(line.toString('utf8'));
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return 'unverified';
    }
    const { type, payload } = record;
    if (type === 'event_msg' && payload.type === 'task_started') {
        if (payload.turn_id !== turnId) return 'differentTurn';
        return [...cells.values()].includes(true) ? 'unverified' : 'clear';
    }
    if (type !== 'response_item' || payload.internal_chat_message_metadata_passthrough?.turn_id !== turnId) return;

    if (payload.type === 'custom_tool_call_output' || payload.type === 'function_call_output') {
        const status = payload.output[0];
        if (status?.type === 'input_text') {
            const header = status.text.split('\n', 1)[0];
            const running = /^Script running with cell ID (\d+)$/.exec(header);
            if (running) outputs.set(payload.call_id, { cellId: running[1], active: true });
            else if (CODE_CELL_ENDS.has(header)) outputs.set(payload.call_id, { active: false });
        }
        return;
    }

    const output = outputs.get(payload.call_id);
    outputs.delete(payload.call_id);
    if (payload.type === 'custom_tool_call' && payload.name === 'exec') {
        if (!output) return 'unverified';
        if (output.active && !cells.has(output.cellId)) cells.set(output.cellId, true);
    } else if (payload.type === 'function_call' && payload.name === 'wait' && output) {
        let cellId;
        try {
            cellId = JSON.parse(payload.arguments)?.cell_id;
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            return;
        }
        if (typeof cellId === 'string' && /^\d+$/.test(cellId) && !cells.has(cellId) &&
            (!output.active || output.cellId === cellId)) cells.set(cellId, output.active);
    }
}

/** @description 현재 턴의 시작까지만 로그 끝에서 역순 확인, 상태를 확인하지 못하면 중단 금지 */
async function _checkCodeMode(path, turnId) {
    if (path == null) return 'unverified';
    let file;
    try {
        file = await open(path, 'r');
        let position = (await file.stat()).size;
        const outputs = new Map();
        const cells = new Map();
        const partial = [];
        let atEnd = true;
        while (position > 0) {
            const length = Math.min(ROLLOUT_CHUNK_BYTES, position);
            position -= length;
            const chunk = Buffer.allocUnsafe(length);
            const { bytesRead } = await file.read(chunk, 0, length, position);
            if (bytesRead !== length || (atEnd && chunk.at(-1) !== 10)) return 'unverified';
            atEnd = false;
            let end = length;
            while (end > 0) {
                const boundary = chunk.lastIndexOf(10, end - 1);
                const fragment = chunk.subarray(boundary + 1, end);
                if (boundary === -1) {
                    partial.push(fragment);
                    break;
                }
                const line = partial.length ? Buffer.concat([fragment, ...partial.reverse()]) : fragment;
                partial.length = 0;
                const decision = _codeCellRecord(line, turnId, outputs, cells);
                if (decision !== undefined) return decision;
                end = boundary;
            }
        }
        return _codeCellRecord(Buffer.concat(partial.reverse()), turnId, outputs, cells) ?? 'unverified';
    } catch (error) {
        if (!['EACCES', 'EBUSY', 'EIO', 'ENOENT', 'EPERM'].includes(error.code)) throw error;
        return 'unverified';
    } finally {
        if (file) await file.close();
    }
}

/** @description 대화별 관찰 전환과 데스크톱 입력의 소유권 관리 */
export class LiveTurns {
    #request;
    #broadcast;
    #turns = new Map();
    #lastCompleted = new Map();
    #transfers = new Map();
    #approvals = new Map();
    #starts = new Map();
    #startOptions = new Map();
    #steers = new Map();
    #pending = new Set();

    constructor({ request, broadcast }) {
        this.#request = request;
        this.#broadcast = broadcast;
    }

    /** @description 앱 서버 연결 종료 시 전환 및 관찰 요청 무효화 */
    reset() {
        const error = new Error('The observation connection closed.');
        const transfers = [...this.#transfers.values()];
        this.#transfers.clear();
        this.#turns.clear();
        this.#lastCompleted.clear();
        this.#approvals.clear();
        this.#starts.clear();
        this.#startOptions.clear();
        this.#steers.clear();
        for (const transfer of transfers) {
            transfer.cancel(error);
            if (transfer.interruptSent) this.#notify('io/moved', transfer.source, { nextTurnId: null });
        }
        for (const reject of this.#pending) reject(error);
        this.#pending.clear();
    }

    /** @description 전환 상태 확인과 이미지 전송의 전용 RPC 진입점 */
    async handle(method, params) {
        const { threadId, turnId } = params;
        if (typeof threadId !== 'string' || !threadId || typeof turnId !== 'string' || !turnId) {
            throw new Error('An observation requires a thread ID and turn ID.');
        }
        const current = this.#turns.get(threadId);
        const transfer = this.#transfers.get(threadId);
        const matchesSource = transfer?.source.id === turnId;
        const moving = transfer?.interruptSent === true;
        const successor = current?.previous === turnId && !current.stopped ? current : undefined;
        const knownEnded = this.#lastCompleted.get(threadId) === turnId;
        const ownership = !current && !transfer && !knownEnded ? { unrelated: true } : {};
        if (method === 'io/active') {
            return { active: current?.id === turnId && !current.stopped && !moving, ...ownership };
        }
        if (method === 'io/transition') {
            return { pending: matchesSource && moving, nextTurnId: successor?.id ?? null, ...ownership };
        }
        if (method !== 'io/observe') throw new Error(`Unknown observation method: ${method}`);

        const { namespace, label, dataUrl } = params;
        if ((namespace !== 'computer_io' && namespace !== 'chrome_io') || typeof label !== 'string' ||
            typeof dataUrl !== 'string' || !/^data:image\/(png|jpeg|webp);base64,[a-z0-9+/]+={0,2}$/i.test(dataUrl)) {
            throw new Error('Invalid observation data.');
        }
        const deadline = Date.now() + DELIVERY_MS;
        if (matchesSource || successor) {
            const target = matchesSource || transfer?.source === successor ? await transfer.result : successor;
            await this.#inject(target, params, deadline);
            return { turnId: target.id };
        }
        if (!current || current.id !== turnId || current.stopped || transfer) {
            throw new Error('The target turn is no longer in progress.');
        }
        if (!this.#canInterrupt(current)) {
            await this.#inject(current, params, deadline);
            return { turnId };
        }
        const next = await this.#transfer(current, params, deadline);
        return { turnId: next.id };
    }

    /** @description 사용자의 중단과 입력을 관찰 전환보다 먼저 처리 */
    observeClient(message) {
        const { method, params, id } = message;
        if (!method) {
            this.#approvals.delete(id);
            return message;
        }
        const threadId = params?.threadId;
        if (typeof threadId !== 'string') return message;
        const current = this.#turns.get(threadId);
        const transfer = this.#transfers.get(threadId);
        if (method === 'turn/start' || method === 'thread/queue/start') {
            if (!transfer?.interruptSent) {
                transfer?.cancel(new Error('A user request took priority over the observation restart.'));
                return this.#forwardUserStart(message);
            }
            transfer.userStart = true;
            const forward = () => this.#forwardUserStart(message);
            return transfer.result.then(forward, () => {
                if (transfer.startSent ? transfer.startAdmitted : transfer.sourceEnded) return forward();
                throw new Error('The active turn could not be confirmed before forwarding the user request.');
            });
        }
        const source = transfer?.source ?? current;
        if (!source) return message;
        const steer = method === 'turn/steer';
        const future = method === 'thread/settings/update';
        if (steer || future || method === 'turn/settings/update') {
            const key = steer ? 'expectedTurnId' : 'turnId';
            const target = params[key];
            const apply = turn => {
                if (steer) {
                    turn.inputs.set(id, params.clientUserMessageId ?? null);
                    this.#steers.set(id, turn);
                    turn.stream = null;
                } else {
                    turn.settingsChanged = true;
                }
                return future || turn.id === target ? message : { ...message, params: { ...params, [key]: turn.id } };
            };
            if (!future && target !== source.id && (!source.previous || target !== source.previous)) {
                return current?.id === target ? apply(current) : message;
            }
            if (!transfer?.interruptSent) return apply(source);
            // 전환 확인 전 입력은 데스크톱 스트림을 막지 않고 별도로 대기.
            const deliver = (turn) => {
                if (this.#turns.get(threadId) === turn && !turn.stopped) return apply(turn);
                if (future) return message;
                throw new Error('The target turn ended before the input could be delivered.');
            };
            return transfer.result.then(deliver, () => deliver(source));
        }

        if (method === 'turn/interrupt') {
            const turnId = source.previous && params.turnId === source.previous ? source.id : params.turnId;
            const forwarded = turnId === params.turnId ? message : { ...message, params: { ...params, turnId } };
            if (transfer?.startSent && (turnId === source.id || turnId === '')) {
                // 재개가 확인되면 데스크톱의 원래 RPC를 후속 턴으로 직접 전달.
                transfer.stopSuccessor = true;
                return transfer.destination.promise.then(next => {
                    if (!next) throw new Error('The turn to stop could not be confirmed.');
                    return { ...message, params: { ...params, turnId: next.id } };
                });
            }
            if (turnId !== '' && turnId !== current?.id && turnId !== source.id) return message;
            if (current) current.stopped = true;
            source.stopped = true;
            transfer?.cancel(new Error('The user stopped the observation transition.'));
            return forwarded;
        }

        if (!THREAD_CHANGES.has(method)) return message;
        if (current) current.stopped = true;
        transfer?.cancel(new Error('Another user action ended the observation transition.'));
        return message;
    }

    /** @description 데스크톱 시작 요청을 전송할 때만 턴별 옵션과 기존 턴의 새 입력 추적 */
    #forwardUserStart(message) {
        const { method, id, params } = message;
        const { threadId } = params;
        const current = this.#turns.get(threadId);
        if (current) {
            current.newInput = true;
            current.stream = null;
        }
        if (method === 'turn/start') {
            const options = Object.fromEntries(TURN_OPTIONS.filter(name => params[name] != null).map(name => [name, params[name]]));
            if (Object.keys(options).length) this.#starts.set(id, { threadId, options });
        }
        return message;
    }

    /** @description 앱 서버 이벤트에서 턴, 도구, 승인 및 실제 추론 스트림 추적 */
    observeServer({ method, params, id, result, error }) {
        if (id !== undefined) {
            if (method) {
                const threadId = params?.threadId ?? params?.conversationId;
                this.#approvals.set(id, threadId);
                const current = this.#turns.get(threadId);
                if (current) current.stream = null;
            } else {
                const start = this.#starts.get(id);
                if (start) {
                    this.#starts.delete(id);
                    if (result) {
                        const current = this.#turns.get(start.threadId);
                        if (current?.id === result.turn.id) current.options = start.options;
                        else this.#startOptions.set(start.threadId, { id: result.turn.id, options: start.options });
                    }
                }
                const steer = this.#steers.get(id);
                if (steer) {
                    this.#steers.delete(id);
                    if (error) steer.inputs.delete(id);
                }
            }
            return;
        }
        if (typeof params?.threadId !== 'string') return;
        const { threadId, turn, turnId, item } = params;
        const current = this.#turns.get(threadId);
        const transfer = this.#transfers.get(threadId);
        if (method === 'turn/started') {
            if (turn.status !== 'inProgress' || current?.id === turn.id) return;
            this.#lastCompleted.delete(threadId);
            const saved = this.#startOptions.get(threadId);
            this.#startOptions.delete(threadId);
            const next = {
                threadId, id: turn.id, previous: null, options: saved?.id === turn.id ? saved.options : {},
                stream: null, finalAnswer: false, tools: new Set(), inputs: new Map(), newInput: false,
                waiting: false, settingsChanged: false, stopped: false,
            };
            this.#turns.set(threadId, next);
            if (transfer?.startSent && !current) transfer.started.resolve(next);
            else transfer?.cancel(new Error('A different turn started during the observation.'));
            return;
        }
        if (method === 'turn/completed' || THREAD_ENDS.has(method)) {
            if (method === 'turn/completed' && current?.id !== turn.id) return;
            if (method === 'turn/completed') this.#lastCompleted.set(threadId, turn.id);
            else this.#lastCompleted.delete(threadId);
            this.#turns.delete(threadId);
            for (const [requestId, owner] of this.#approvals) if (owner === threadId) this.#approvals.delete(requestId);
            for (const [requestId, owner] of this.#steers) if (owner.threadId === threadId) this.#steers.delete(requestId);
            if (method === 'turn/completed' && transfer && current === transfer.source) transfer.sourceEnded = true;
            if (method === 'turn/completed' && transfer?.interruptSent && current === transfer.source && turn.status === 'interrupted') {
                transfer.completed.resolve();
            } else {
                transfer?.cancel(new Error('The target turn ended during the observation.'));
                this.#startOptions.delete(threadId);
            }
            return;
        }
        if (method === 'serverRequest/resolved') this.#approvals.delete(params.requestId);
        if (!current) return;
        if (method === 'thread/status/changed') {
            current.waiting = params.status.type === 'active' && params.status.activeFlags.length > 0;
            if (current.waiting || params.status.type !== 'active') current.stream = null;
            if (params.status.type !== 'active') current.stopped = true;
        }
        if (turnId !== current.id) return;

        switch (method) {
        case 'item/started':
            if (TOOL_ITEMS.has(item.type)) {
                current.tools.add(`item:${item.id}`);
                current.stream = null;
            } else if (item.type === 'reasoning' || (item.type === 'agentMessage' && item.phase === 'commentary')) {
                current.stream = item.id;
            } else if (item.type === 'agentMessage') {
                current.finalAnswer = true;
                current.stream = null;
            }
            break;
        case 'item/completed':
            current.tools.delete(`item:${item.id}`);
            if (current.stream === item.id) current.stream = null;
            if (item.type === 'agentMessage' && item.phase !== 'commentary') current.finalAnswer = true;
            if (item.type === 'userMessage') {
                current.newInput = false;
                const delivered = [...current.inputs].find(([, clientId]) => clientId === item.clientId);
                if (delivered) current.inputs.delete(delivered[0]);
            } else if (item.type === 'functionCallOutput') {
                current.newInput = false;
            }
            break;
        case 'item/reasoning/summaryPartAdded':
        case 'item/reasoning/summaryTextDelta':
        case 'item/reasoning/textDelta':
            current.stream = params.itemId;
            break;
        case 'rawResponse/completed':
        case 'thread/tokenUsage/updated':
            current.stream = null;
            break;
        case 'rawResponseItem/completed':
            if (RAW_TOOL_CALLS.has(item.type)) current.stream = null;
            break;
        case 'hook/started':
            current.tools.add(`hook:${params.run.id}`);
            current.stream = null;
            break;
        case 'hook/completed':
            current.tools.delete(`hook:${params.run.id}`);
            break;
        case 'item/autoApprovalReview/started':
            current.tools.add(`approval:${params.reviewId}`);
            current.stream = null;
            break;
        case 'item/autoApprovalReview/completed':
            current.tools.delete(`approval:${params.reviewId}`);
            break;
        }
    }

    /** @description 도구 실행이나 사용자 입력이 아닌 추론만 자동 중단 가능 */
    #canInterrupt(turn) {
        return turn.stream !== null && !turn.finalAnswer && !turn.tools.size && !turn.waiting &&
            !turn.inputs.size && !turn.newInput && !turn.settingsChanged &&
            ![...this.#approvals.values()].some(owner => owner === undefined || owner === turn.threadId) &&
            ![...this.#starts.values()].some(start => start.threadId === turn.threadId);
    }

    /** @description 관찰 한 건의 남은 시간으로 연결 종료와 앱 서버 응답 대기 */
    async #call(method, params, deadline) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('The observation delivery timed out.');
        const disconnected = Promise.withResolvers();
        this.#pending.add(disconnected.reject);
        try {
            return await Promise.race([disconnected.promise, this.#request(method, params, remaining)]);
        } finally {
            this.#pending.delete(disconnected.reject);
        }
    }

    /** @description 기존 턴의 소유권이 유지될 때만 관찰 이미지 주입 */
    #inject(turn, params, deadline) {
        if (this.#turns.get(turn.threadId) !== turn || turn.stopped) {
            throw new Error('The target turn is no longer in progress.');
        }
        return this.#call('thread/inject_items', {
            threadId: turn.threadId, items: [{ type: 'function_call_output', ..._output(params, false) }],
        }, deadline);
    }

    /** @description 동일 대화의 겹친 관찰 요청을 전환 하나에 연결 */
    #transfer(source, params, deadline) {
        const cancelled = Promise.withResolvers();
        const transfer = {
            source, deadline, failure: null, interruptSent: false, sourceEnded: false, userStart: false,
            startSent: false, startAdmitted: false, stopSuccessor: false,
            completed: Promise.withResolvers(), started: Promise.withResolvers(), destination: Promise.withResolvers(),
            cancel(error) {
                if (this.failure) return;
                this.failure = error;
                cancelled.reject(error);
                this.completed.resolve();
                this.started.resolve(null);
            },
        };
        this.#transfers.set(source.threadId, transfer);
        const timer = setTimeout(() => transfer.cancel(new Error('The observation transition timed out.')), DELIVERY_MS);
        transfer.result = Promise.race([cancelled.promise, this.#restart(transfer, params)]).finally(() => {
            clearTimeout(timer);
            transfer.destination.resolve(null);
            if (this.#transfers.get(source.threadId) !== transfer) return;
            this.#transfers.delete(source.threadId);
            const next = this.#turns.get(source.threadId);
            if (transfer.interruptSent) {
                this.#notify('io/moved', source, { nextTurnId: next?.previous === source.id && !next.stopped ? next.id : null });
            }
        });
        return transfer.result;
    }

    /** @description 전용 파이프에만 전환 시작 또는 완료 알림 전달 */
    #notify(method, { threadId, id }, extra = {}) {
        this.#broadcast(method, { threadId, turnId: id, ...extra });
    }

    /** @description 기존 턴의 중단과 새 턴의 일치하는 응답 및 시작 알림 확인 */
    async #restart(transfer, params) {
        const { source, deadline } = transfer;
        const { threadId, id: turnId } = source;
        const checkOwner = () => {
            if (transfer.failure) throw transfer.failure;
            if (this.#transfers.get(threadId) !== transfer) throw new Error('The observation transition was cancelled.');
        };
        const { thread } = await this.#call('thread/read', { threadId, includeTurns: false }, deadline);
        checkOwner();
        if (this.#turns.get(threadId) !== source || source.stopped) throw new Error('The target turn ended during the observation.');
        if (thread.id !== threadId || thread.canAcceptDirectInput !== true) {
            throw new Error('This thread does not accept direct turn input.');
        }
        if (thread.status.type !== 'active') throw new Error('The target turn ended during the observation.');
        if (!this.#canInterrupt(source) || thread.status.activeFlags.length > 0) {
            await this.#inject(source, params, deadline);
            return source;
        }
        const codeMode = await _checkCodeMode(thread.path, turnId);
        checkOwner();
        if (this.#turns.get(threadId) !== source || source.stopped || codeMode === 'differentTurn') {
            throw new Error('The target turn ended during the observation.');
        }
        if (codeMode !== 'clear' || !this.#canInterrupt(source)) {
            await this.#inject(source, params, deadline);
            return source;
        }

        transfer.interruptSent = true;
        this.#notify('io/moving', source);
        await this.#call('turn/interrupt', { threadId, turnId }, deadline);
        await transfer.completed.promise;
        // 중단 알림과 응답이 도착한 직후 대기 중인 데스크톱 정지 요청을 우선 처리.
        await setImmediate();
        checkOwner();
        if (transfer.userStart) throw new Error('A user request took priority over the observation restart.');
        if (this.#turns.has(threadId)) throw new Error('A different turn started during the observation.');

        transfer.startSent = true;
        const reply = await this.#call('turn/start', {
            threadId, ...source.options, input: [], toolOutput: _output(params, true),
        }, deadline);
        const next = await transfer.started.promise;
        checkOwner();
        if (next.id === turnId || next.id !== reply.turn.id || this.#turns.get(threadId) !== next || next.stopped) {
            throw new Error('The observation successor could not be confirmed.');
        }
        transfer.startAdmitted = true;
        if (transfer.stopSuccessor) {
            next.stopped = true;
            transfer.destination.resolve(next);
            throw new Error('The user stopped the observation transition.');
        }
        next.options = source.options;
        next.previous = turnId;
        return next;
    }
}
