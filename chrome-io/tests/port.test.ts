import assert from 'node:assert/strict';
import test from 'node:test';
import { post, startPort } from '../src/extension/port.js';

type Listener<Args extends unknown[]> = (...args: Args) => void;

function createEvent<Args extends unknown[]>() {
  const listeners: Listener<Args>[] = [];
  return {
    addListener(listener: Listener<Args>) {
      listeners.push(listener);
    },
    dispatch(...args: Args) {
      for (const listener of listeners) listener(...args);
    },
  };
}

type Frame = { chunk: string; final: boolean };

function createPort() {
  const onMessage = createEvent<[unknown]>();
  const onDisconnect = createEvent<[]>();
  const sent: unknown[] = [];

  return {
    onMessage,
    onDisconnect,
    sent,
    postMessage(message: unknown) {
      sent.push(message);
    },
    disconnect() {
      onDisconnect.dispatch();
    },
  };
}

function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

test('chunks both directions and does not replay messages after reconnect', async () => {
  const ports: ReturnType<typeof createPort>[] = [];
  const alarmListeners = createEvent<[{ name: string }]>();
  const stored: Record<string, unknown> = {};
  const mockChrome = {
    runtime: {
      connectNative() {
        const port = createPort();
        ports.push(port);
        return port;
      },
      onInstalled: createEvent<[]>(),
      onStartup: createEvent<[]>(),
    },
    storage: {
      local: {
        async get(key: string) {
          return { [key]: stored[key] };
        },
        async set(values: Record<string, unknown>) {
          Object.assign(stored, values);
        },
      },
    },
    alarms: {
      onAlarm: alarmListeners,
      create() {},
      async clear() {
        return true;
      },
    },
  };

  const previousChrome = (globalThis as typeof globalThis & { chrome?: typeof chrome }).chrome;
  (globalThis as typeof globalThis & { chrome: typeof chrome }).chrome = mockChrome as unknown as typeof chrome;

  try {
    const received: Array<{ clientId: string; payload: Record<string, any> }> = [];
    let disconnectCount = 0;
    startPort((clientId, payload) => received.push({ clientId, payload }), () => disconnectCount++);
    post('too-early', { ignored: true });
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(ports.length, 1);
    const firstPort = ports[0];
    assert.deepEqual(firstPort.sent, [{ profileId: stored.profileId }]);
    assert.match(String(stored.profileId), /^[0-9a-f]{8}-[0-9a-f-]{27}$/i);

    const outbound = { text: '한글🙂'.repeat(70_000) };
    post('client-a', outbound);
    const sentFrames = firstPort.sent.slice(1) as unknown as Frame[];
    assert.ok(sentFrames.length > 1);
    assert.deepEqual(sentFrames.map((frame) => frame.final), [false, true]);

    const outboundParts = sentFrames.map((frame) => {
      const bytes = Buffer.from(frame.chunk, 'base64');
      assert.ok(bytes.length <= 384 * 1024);
      return new Uint8Array(bytes);
    });
    const outboundByteLength = outboundParts.reduce((total, part) => total + part.length, 0);
    const outboundBytes = new Uint8Array(outboundByteLength);
    let offset = 0;
    for (const part of outboundParts) {
      outboundBytes.set(part, offset);
      offset += part.length;
    }
    assert.deepEqual(JSON.parse(new TextDecoder().decode(outboundBytes)), {
      clientId: 'client-a',
      payload: outbound,
    });

    const inboundEnvelope = { clientId: 'client-b', payload: { text: '🙂x'.repeat(100_000) } };
    const inboundBytes = new TextEncoder().encode(JSON.stringify(inboundEnvelope));
    assert.ok(inboundBytes.length > 384 * 1024);
    let splitAt = 384 * 1024;
    while (splitAt > 0 && (inboundBytes[splitAt] & 0xc0) !== 0x80) splitAt--;
    assert.ok(splitAt > 0);
    firstPort.onMessage.dispatch({ chunk: encodeBase64(inboundBytes.subarray(0, splitAt)), final: false });
    firstPort.onMessage.dispatch({ chunk: encodeBase64(inboundBytes.subarray(splitAt)), final: true });
    assert.deepEqual(received, [inboundEnvelope]);

    const singleEnvelope = { clientId: 'single', payload: { text: '한글🙂' } };
    post(singleEnvelope.clientId, singleEnvelope.payload);
    const singleFrame = firstPort.sent.at(-1) as unknown as Frame;
    assert.equal(singleFrame.final, true);
    assert.deepEqual(JSON.parse(Buffer.from(singleFrame.chunk, 'base64').toString('utf8')), singleEnvelope);
    firstPort.onMessage.dispatch({ chunk: encodeBase64(new TextEncoder().encode(JSON.stringify(singleEnvelope))), final: true });
    assert.deepEqual(received.at(-1), singleEnvelope);

    const splitEnvelope = { clientId: 'split', payload: { text: '🙂' } };
    const splitBytes = new TextEncoder().encode(JSON.stringify(splitEnvelope));
    const emojiStart = splitBytes.indexOf(0xf0);
    assert.ok(emojiStart >= 0);
    firstPort.onMessage.dispatch({ chunk: encodeBase64(splitBytes.subarray(0, emojiStart + 2)), final: false });
    firstPort.onMessage.dispatch({ chunk: encodeBase64(splitBytes.subarray(emojiStart + 2)), final: true });
    assert.deepEqual(received.at(-1), splitEnvelope);

    firstPort.onMessage.dispatch({ chunk: encodeBase64(splitBytes.subarray(0, emojiStart + 2)), final: false });
    firstPort.onMessage.dispatch({ chunk: '!', final: true });
    firstPort.onMessage.dispatch({ chunk: encodeBase64(splitBytes), final: true });
    assert.deepEqual(received.at(-1), splitEnvelope);
    assert.equal(received.length, 4);

    firstPort.disconnect();
    assert.equal(disconnectCount, 1);
    post('during-disconnect', { ignored: true });
    alarmListeners.dispatch({ name: 'chrome-io-native-retry' });
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(ports.length, 2);
    assert.deepEqual(ports[1].sent, [{ profileId: stored.profileId }]);
  } finally {
    if (previousChrome === undefined) {
      Reflect.deleteProperty(globalThis, 'chrome');
    } else {
      (globalThis as typeof globalThis & { chrome: typeof chrome }).chrome = previousChrome;
    }
  }
});
