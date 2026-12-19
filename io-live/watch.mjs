/** @description IO 화면 변경 감시 */
import { connectTurn } from './bridge.mjs';
import { performance } from 'node:perf_hooks';

const MAX_TIMER_MS = 2_147_483_647;

/** @description 화면 감시 시작 */
export async function startWatch({ threadId, turnId, namespace, label, capture, waitForChange, signal, onTurn, onFrame, options = {} }) {
    const hasIds = threadId !== undefined || turnId !== undefined;
    if ((hasIds && (typeof threadId !== 'string' || !threadId.trim() || typeof turnId !== 'string' || !turnId.trim())) ||
        (!hasIds && typeof onFrame !== 'function')) {
        throw new TypeError('threadId and turnId must be non-empty strings.');
    }
    if (namespace !== 'computer_io' && namespace !== 'chrome_io') {
        throw new TypeError('Unsupported namespace.');
    }
    if (typeof label !== 'string' || typeof capture !== 'function' ||
        (waitForChange !== undefined && typeof waitForChange !== 'function') || !(signal instanceof AbortSignal)) {
        throw new TypeError('One of label, capture, waitForChange, or signal is invalid.');
    }
    if (onTurn !== undefined && typeof onTurn !== 'function') {
        throw new TypeError('onTurn must be a function.');
    }
    if (onFrame !== undefined && typeof onFrame !== 'function') {
        throw new TypeError('onFrame must be a function.');
    }
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
        throw new TypeError('options must be an object.');
    }
    const defaults = { duration_ms: 10000, max_frames: 3, interval_ms: 150 };
    for (const [key, value] of Object.entries(options)) {
        if (!Object.hasOwn(defaults, key) || !Number.isSafeInteger(value) || value <= 0 ||
            (key !== 'max_frames' && value > MAX_TIMER_MS)) {
            throw new TypeError(`Invalid watch option: ${key}`);
        }
    }
    const { duration_ms, max_frames, interval_ms } = { ...defaults, ...options };
    const controller = new AbortController();
    let transport;
    let running = true;
    let sent = 0;
    let reason;
    let error;
    let previous;
    let sampleTimer;
    let durationTimer;
    let lastDelivery;
    const waiters = new Set();
    let rejectStartup;
    const stoppedDuringStartup = new Promise((_, reject) => { rejectStartup = reject; });
    let starting = true;

    const _status = () => ({ running, sent, ...(transport === null ? { delivery: 'local' } : {}), ...(reason === undefined ? {} : { reason }), ...(error === undefined ? {} : { error }) });
    const _notifyWaiters = () => {
        const status = _status();
        for (const resolve of waiters) resolve(status);
        waiters.clear();
    };
    const _stop = (stopReason, stopError) => {
        if (!running) return;
        running = false;
        reason = stopReason;
        if (stopError) error = stopError.message;
        clearTimeout(sampleTimer);
        clearTimeout(durationTimer);
        signal.removeEventListener('abort', _onAbort);
        controller.abort();
        transport?.close();
        previous = undefined;
        _notifyWaiters();
        if (starting) rejectStartup(stopError ?? new Error(`Watch stopped before startup: ${stopReason}`));
    };
    const _onAbort = () => _stop('aborted');
    const handle = {
        stop: () => _stop('stopped'),
        status: _status,
        wait: () => sent > 0 || !running ? Promise.resolve(_status()) : new Promise(resolve => waiters.add(resolve)),
    };
    signal.addEventListener('abort', _onAbort, { once: true });
    if (signal.aborted) _onAbort();

    try {
        const connection = hasIds ? connectTurn({
            threadId, turnId, namespace, signal: controller.signal,
            onTurn, allowLocal: !!onFrame,
            onEnd: endError => _stop(endError ? 'disconnected' : 'turn_ended', endError),
        }) : Promise.resolve(null);
        connection.then(connectionTransport => { if (!running) connectionTransport?.close(); }, () => {});
        transport = await Promise.race([connection, stoppedDuringStartup]);
        const baseline = await Promise.race([capture(controller.signal), stoppedDuringStartup]);
        previous = Buffer.from(baseline.slice(baseline.indexOf(',') + 1), 'base64');
        starting = false;
    } catch (startupError) {
        starting = false;
        _stop('startup_error', startupError);
        throw startupError;
    }

    const _processFrame = async frame => {
        if (!running) return false;
        const bytes = Buffer.from(frame.slice(frame.indexOf(',') + 1), 'base64');
        if (bytes.equals(previous)) return true;
        lastDelivery = performance.now();
        const timestamp = new Date().toISOString();
        try {
            const frameLabel = `${label} #${sent + 1} ${timestamp}`;
            if (transport) await transport.send(frameLabel, frame);
            else onFrame(frameLabel, frame);
        } catch (sendError) {
            if (running) _stop('send_error', sendError);
            return false;
        }
        if (!running) return false;
        previous = bytes;
        sent += 1;
        if (sent >= max_frames) {
            _stop('max_frames');
            return false;
        }
        _notifyWaiters();
        return true;
    };

    const _sample = async () => {
        let frame;
        try {
            frame = await capture(controller.signal);
        } catch (captureError) {
            if (running) _stop('capture_error', captureError);
            return;
        }
        if (!await _processFrame(frame)) return;
        sampleTimer = setTimeout(_sample, interval_ms);
    };

    const _waitForChange = async () => {
        if (!running) return;
        if (lastDelivery !== undefined) {
            const remaining = interval_ms - (performance.now() - lastDelivery);
            if (remaining > 0) {
                sampleTimer = setTimeout(() => {
                    sampleTimer = undefined;
                    void _waitForChange();
                }, remaining);
                return;
            }
        }

        let frame;
        try {
            frame = await waitForChange(controller.signal);
        } catch (captureError) {
            if (running) _stop('capture_error', captureError);
            return;
        }
        if (!running) return;
        if (!await _processFrame(frame)) return;
        void _waitForChange();
    };

    durationTimer = setTimeout(() => _stop('timeout'), duration_ms);
    if (waitForChange) {
        void _waitForChange();
    } else {
        sampleTimer = setTimeout(_sample, interval_ms);
    }
    return handle;
}
