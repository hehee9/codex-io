import { readFile, readdir } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { basename, join } from 'node:path';
import type { Params, Wire, WireEvent } from './contracts.js';

const MAX_MESSAGE_BYTES = 256 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

type PendingCall = {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer?: NodeJS.Timeout;
};

function _isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function _hostsDirectory(): string {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) {
    throw new Error('LOCALAPPDATA is not set');
  }

  return join(localAppData, 'chrome-io', 'hosts');
}

export async function discover(): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(_hostsDirectory(), { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }

  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name.slice(0, -'.json'.length))
    .filter((profileId) => profileId.length > 0)
    .sort();
}

export async function connect(profileId: string): Promise<Wire> {
  if (!profileId || profileId === '.' || profileId === '..' || basename(profileId) !== profileId) {
    throw new TypeError('profileId must be a file name');
  }

  const configPath = join(_hostsDirectory(), `${profileId}.json`);
  const configValue: unknown = JSON.parse(await readFile(configPath, 'utf8'));
  if (
    !_isRecord(configValue)
    || configValue.profileId !== profileId
    || typeof configValue.pipe !== 'string'
    || configValue.pipe.length === 0
  ) {
    throw new Error(`Invalid pipe configuration for profile ${profileId}`);
  }

  const socket = createConnection(configValue.pipe);
  let connected = false;
  let ended = false;
  let connectionSettled = false;
  let resolveConnection!: (wire: Wire) => void;
  let rejectConnection!: (error: Error) => void;
  let nextId = 1;
  const pending = new Map<number, PendingCall>();
  const listeners = new Set<(message: WireEvent) => void>();
  const chunks: Array<Buffer | undefined> = [];
  let chunkIndex = 0;
  let firstChunkOffset = 0;
  let bufferedBytes = 0;
  let expectedPayloadBytes: number | undefined;

  const wire: Wire = {
    get profileId() {
      return profileId;
    },
    get connected() {
      return connected;
    },
    call<T = any>(method: string, params: Params = {}, timeoutMs?: number): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        if (!connected) {
          reject(new Error('Wire is disconnected'));
          return;
        }

        const timeout = timeoutMs ?? DEFAULT_TIMEOUT_MS;
        if (!Number.isFinite(timeout) || timeout < 0) {
          reject(new RangeError('timeoutMs must be a non-negative finite number'));
          return;
        }

        const id = nextId++;
        const json = JSON.stringify({ id, method, params });
        const payloadBytes = Buffer.byteLength(json, 'utf8');
        if (payloadBytes > MAX_MESSAGE_BYTES) {
          reject(new RangeError(`Wire message exceeds ${MAX_MESSAGE_BYTES} bytes`));
          return;
        }

        const frame = Buffer.allocUnsafe(4 + payloadBytes);
        frame.writeUInt32LE(payloadBytes, 0);
        frame.write(json, 4, payloadBytes, 'utf8');

        const call: PendingCall = { resolve, reject };
        if (timeout > 0) {
          call.timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`Timed out waiting for ${method} after ${timeout} ms`));
          }, timeout);
        }
        pending.set(id, call);
        socket.write(frame, (error) => {
          if (error) {
            _terminate(error, true);
          }
        });
      });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      _terminate(new Error('Wire closed'), true);
    },
  };

  function _terminate(error: Error, destroySocket: boolean): void {
    if (ended) {
      return;
    }

    ended = true;
    const wasConnected = connected;
    connected = false;
    for (const call of pending.values()) {
      if (call.timer) {
        clearTimeout(call.timer);
      }
      call.reject(error);
    }
    pending.clear();

    if (wasConnected) {
      const message: WireEvent = { event: 'disconnect', params: {} };
      for (const listener of listeners) {
        listener(message);
      }
    } else if (!connectionSettled) {
      connectionSettled = true;
      rejectConnection(error);
    }

    if (destroySocket && !socket.destroyed) {
      socket.destroy();
    }
  }

  function _takeBytes(size: number): Buffer {
    const result = Buffer.allocUnsafe(size);
    let resultOffset = 0;
    let remaining = size;

    while (remaining > 0) {
      const chunk = chunks[chunkIndex]!;
      const available = chunk.length - firstChunkOffset;
      const copied = Math.min(available, remaining);
      chunk.copy(result, resultOffset, firstChunkOffset, firstChunkOffset + copied);
      firstChunkOffset += copied;
      resultOffset += copied;
      remaining -= copied;
      bufferedBytes -= copied;

      if (firstChunkOffset === chunk.length) {
        chunks[chunkIndex] = undefined;
        chunkIndex += 1;
        firstChunkOffset = 0;
      }
    }

    if (chunkIndex >= 64) {
      chunks.splice(0, chunkIndex);
      chunkIndex = 0;
    }

    return result;
  }

  function _handleMessage(payload: Buffer): void {
    let messageValue: unknown;
    try {
      messageValue = JSON.parse(payload.toString('utf8'));
    } catch {
      _terminate(new Error('Native bridge sent invalid JSON'), true);
      return;
    }

    if (!_isRecord(messageValue)) {
      _terminate(new Error('Native bridge sent an invalid message'), true);
      return;
    }

    if ('event' in messageValue) {
      if (typeof messageValue.event !== 'string' || !_isRecord(messageValue.params)) {
        _terminate(new Error('Native bridge sent an invalid event'), true);
        return;
      }

      const message: WireEvent = {
        event: messageValue.event,
        params: messageValue.params as Params,
      };
      for (const listener of listeners) {
        listener(message);
      }
      return;
    }

    if (!Number.isSafeInteger(messageValue.id)) {
      _terminate(new Error('Native bridge sent an invalid response id'), true);
      return;
    }

    if ('error' in messageValue) {
      if (typeof messageValue.error !== 'string') {
        _terminate(new Error('Native bridge sent an invalid response error'), true);
        return;
      }
    } else if (!('result' in messageValue)) {
      _terminate(new Error('Native bridge sent a response without a result'), true);
      return;
    }

    const id = messageValue.id as number;
    const call = pending.get(id);
    if (!call) {
      return;
    }
    pending.delete(id);
    if (call.timer) {
      clearTimeout(call.timer);
    }

    if ('error' in messageValue) {
      call.reject(new Error(messageValue.error as string));
      return;
    }
    call.resolve(messageValue.result);
  }

  function _processIncoming(): void {
    while (!ended) {
      if (expectedPayloadBytes === undefined) {
        if (bufferedBytes < 4) {
          return;
        }
        expectedPayloadBytes = _takeBytes(4).readUInt32LE(0);
        if (expectedPayloadBytes > MAX_MESSAGE_BYTES) {
          _terminate(new Error(`Native bridge message exceeds ${MAX_MESSAGE_BYTES} bytes`), true);
          return;
        }
      }

      if (bufferedBytes < expectedPayloadBytes) {
        return;
      }

      const payload = _takeBytes(expectedPayloadBytes);
      expectedPayloadBytes = undefined;
      _handleMessage(payload);
    }
  }

  const connection = new Promise<Wire>((resolve, reject) => {
    resolveConnection = resolve;
    rejectConnection = reject;
  });

  socket.on('connect', () => {
    if (ended) {
      return;
    }
    connected = true;
    connectionSettled = true;
    resolveConnection(wire);
  });
  socket.on('data', (chunk) => {
    chunks.push(chunk);
    bufferedBytes += chunk.length;
    _processIncoming();
  });
  socket.on('end', () => _terminate(new Error('Wire disconnected'), true));
  socket.on('error', (error) => _terminate(error, true));
  socket.on('close', () => _terminate(new Error('Wire disconnected'), false));

  return connection;
}
