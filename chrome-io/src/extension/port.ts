import { decodeBase64, encodeBase64 } from './base64.js';

type Envelope = { clientId: string; payload: Record<string, any> };
type NativeMessage = { chunk: string; final: boolean };

const HOST_NAME = 'com.local.chrome_io';
const PROFILE_ID_KEY = 'profileId';
const RETRY_ALARM = 'chrome-io-native-retry';
const RECOVERY_ALARM = 'chrome-io-native-recovery';
const MAX_CHUNK_BYTES = 384 * 1024;
const MIN_RECONNECT_DELAY_MS = 30_000;
const MAX_RECONNECT_DELAY_MS = 5 * 60_000;

let port: chrome.runtime.Port | null = null;
let ready = false;
let started = false;
let connecting = false;
let retryAt = 0;
let reconnectDelayMs = MIN_RECONNECT_DELAY_MS;
let connectedAt = 0;
let receiveMessage: ((clientId: string, payload: Record<string, any>) => void) | null = null;
let notifyDisconnected: (() => void) | null = null;
let incomingText: string[] = [];
let incomingDecoder = new TextDecoder();
const outgoingEncoder = new TextEncoder();

function resetIncoming(): void {
  incomingText = [];
  incomingDecoder = new TextDecoder();
}

function getProfileId(): Promise<string> {
  return chrome.storage.local.get(PROFILE_ID_KEY).then(async (stored) => {
    if (stored[PROFILE_ID_KEY]) {
      return stored[PROFILE_ID_KEY] as string;
    }

    const profileId = crypto.randomUUID();
    await chrome.storage.local.set({ [PROFILE_ID_KEY]: profileId });
    return profileId;
  });
}

function sendEnvelope(clientId: string, payload: object): void {
  if (!port || !ready) return;

  const envelope: Envelope = { clientId, payload: payload as Record<string, any> };
  const bytes = outgoingEncoder.encode(JSON.stringify(envelope));

  for (let offset = 0; offset < bytes.length; offset += MAX_CHUNK_BYTES) {
    const chunk = bytes.subarray(offset, offset + MAX_CHUNK_BYTES);
    port.postMessage({
      chunk: encodeBase64(chunk),
      final: offset + chunk.length === bytes.length,
    } satisfies NativeMessage);
  }
}

function scheduleReconnect(): void {
  const delayMs = reconnectDelayMs;
  retryAt = Date.now() + delayMs;
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS);
  chrome.alarms.create(RETRY_ALARM, { delayInMinutes: delayMs / 60_000 });
}

function handleMessage(sourcePort: chrome.runtime.Port, message: unknown): void {
  if (sourcePort !== port || !ready || typeof message !== 'object' || message === null) return;

  const frame = message as Partial<NativeMessage>;
  if (typeof frame.chunk !== 'string' || typeof frame.final !== 'boolean') {
    resetIncoming();
    return;
  }

  if (frame.chunk.length > Math.ceil(MAX_CHUNK_BYTES * 4 / 3)) {
    resetIncoming();
    return;
  }

  let chunk: Uint8Array;
  try {
    chunk = decodeBase64(frame.chunk);
  } catch {
    resetIncoming();
    return;
  }

  if (chunk.length > MAX_CHUNK_BYTES) {
    resetIncoming();
    return;
  }

  const text = incomingDecoder.decode(chunk, { stream: !frame.final });
  if (!frame.final) {
    incomingText.push(text);
    return;
  }

  let json = text;
  if (incomingText.length) {
    incomingText.push(text);
    json = incomingText.join('');
    incomingText.length = 0;
  }

  const envelope = JSON.parse(json) as Envelope;
  reconnectDelayMs = MIN_RECONNECT_DELAY_MS;
  receiveMessage?.(envelope.clientId, envelope.payload);
}

function connect(): void {
  if (!started || port || connecting) return;
  connecting = true;

  void getProfileId().then(
    (profileId) => {
      connecting = false;
      if (port) return;

      const newPort = chrome.runtime.connectNative(HOST_NAME);
      port = newPort;
      ready = false;
      connectedAt = Date.now();
      resetIncoming();
      newPort.onMessage.addListener((message) => handleMessage(newPort, message));
      newPort.onDisconnect.addListener(() => {
        if (port !== newPort) return;

        port = null;
        ready = false;
        resetIncoming();
        if (Date.now() - connectedAt >= MIN_RECONNECT_DELAY_MS) {
          reconnectDelayMs = MIN_RECONNECT_DELAY_MS;
        }
        notifyDisconnected?.();
        scheduleReconnect();
      });
      newPort.postMessage({ profileId });
      ready = true;
      retryAt = 0;
      chrome.alarms.clear(RETRY_ALARM);
    },
    (error: unknown) => {
      connecting = false;
      console.error(error);
      scheduleReconnect();
    },
  );
}

export function startPort(
  receive: (clientId: string, payload: Record<string, any>) => void,
  disconnected: () => void,
): void {
  receiveMessage = receive;
  notifyDisconnected = disconnected;
  if (!started) {
    started = true;
    chrome.runtime.onInstalled.addListener(connect);
    chrome.runtime.onStartup.addListener(connect);
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === RETRY_ALARM) {
        retryAt = 0;
        connect();
      } else if (alarm.name === RECOVERY_ALARM && Date.now() >= retryAt) {
        connect();
      }
    });
    chrome.alarms.create(RECOVERY_ALARM, { periodInMinutes: 0.5 });
  }

  connect();
}

export function post(clientId: string, payload: object): void {
  sendEnvelope(clientId, payload);
}
