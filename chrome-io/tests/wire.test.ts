import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { connect, discover } from '../src/wire.js';
import type { Wire } from '../src/contracts.js';

type Request = { id: number; method: string; params: Record<string, unknown> };

async function withLocalAppData<T>(run: (hostsDirectory: string) => Promise<T>): Promise<T> {
  const localAppData = await mkdtemp(join(tmpdir(), 'chrome-io-wire-'));
  const previousLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = localAppData;

  try {
    return await run(join(localAppData, 'chrome-io', 'hosts'));
  } finally {
    if (previousLocalAppData === undefined) {
      delete process.env.LOCALAPPDATA;
    } else {
      process.env.LOCALAPPDATA = previousLocalAppData;
    }
    await rm(localAppData, { recursive: true, force: true });
  }
}

async function createPipeServer(onConnection: (socket: Socket) => void): Promise<{
  path: string;
  close(): Promise<void>;
}> {
  const pipePath = `\\\\.\\pipe\\chrome-io-wire-${process.pid}-${randomUUID()}`;
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    onConnection(socket);
  });
  server.listen(pipePath);
  await once(server, 'listening');

  return {
    path: pipePath,
    async close() {
      for (const socket of sockets) {
        socket.destroy();
      }
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
        });
      }
    },
  };
}

async function writeProfileConfig(hostsDirectory: string, profileId: string, pipe: string): Promise<void> {
  await mkdir(hostsDirectory, { recursive: true });
  await writeFile(
    join(hostsDirectory, `${profileId}.json`),
    JSON.stringify({ profileId, pipe }),
  );
}

function writeFrame(value: unknown): Buffer {
  const json = JSON.stringify(value);
  const payload = Buffer.from(json, 'utf8');
  const frame = Buffer.allocUnsafe(payload.length + 4);
  frame.writeUInt32LE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

function readRequests(socket: Socket, onRequest: (request: Request) => void): void {
  let buffered = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 4) {
      const payloadBytes = buffered.readUInt32LE(0);
      if (buffered.length < payloadBytes + 4) {
        return;
      }
      const request = JSON.parse(buffered.toString('utf8', 4, payloadBytes + 4)) as Request;
      buffered = buffered.subarray(payloadBytes + 4);
      onRequest(request);
    }
  });
}

test('discover returns profile files and an empty list when the hosts directory is absent', async () => {
  await withLocalAppData(async (hostsDirectory) => {
    assert.deepEqual(await discover(), []);

    await mkdir(hostsDirectory, { recursive: true });
    await writeFile(join(hostsDirectory, 'profile-b.json'), '{}');
    await writeFile(join(hostsDirectory, 'notes.txt'), 'ignored');
    await mkdir(join(hostsDirectory, 'directory.json'));
    await writeFile(join(hostsDirectory, 'profile-a.json'), '{}');

    assert.deepEqual(await discover(), ['profile-a', 'profile-b']);
  });
});

test('connect routes concurrent calls by id and parses fragmented, combined event and response frames', async () => {
  await withLocalAppData(async (hostsDirectory) => {
    const received: Request[] = [];
    let responded = false;
    const pipe = await createPipeServer((socket) => {
      readRequests(socket, (request) => {
        received.push(request);
        if (received.length !== 2 || responded) {
          return;
        }
        responded = true;

        const outbound = Buffer.concat([
          writeFrame({ id: received[1]!.id, result: { method: received[1]!.method } }),
          writeFrame({ event: 'notice', params: { message: 'bridge ready' } }),
          writeFrame({ id: received[0]!.id, result: { method: received[0]!.method } }),
        ]);
        setTimeout(() => {
          socket.write(outbound.subarray(0, 2));
          setTimeout(() => {
            socket.write(outbound.subarray(2, 11));
            setTimeout(() => socket.write(outbound.subarray(11)), 5);
          }, 5);
        }, 50);
      });
    });

    let wire: Wire | undefined;
    try {
      await writeProfileConfig(hostsDirectory, 'concurrent', pipe.path);
      wire = await connect('concurrent');
      const events: Array<{ event: string; params: Record<string, unknown> }> = [];
      wire.subscribe((message) => events.push(message));

      const first = wire.call<{ method: string }>('first', { order: 1 }, 0);
      const second = wire.call<{ method: string }>('second', { order: 2 }, 1_000);
      assert.deepEqual(await Promise.all([first, second]), [
        { method: 'first' },
        { method: 'second' },
      ]);
      assert.deepEqual(events, [{ event: 'notice', params: { message: 'bridge ready' } }]);
      assert.equal(wire.connected, true);
      assert.deepEqual(received.map((request) => request.method).sort(), ['first', 'second']);
    } finally {
      wire?.close();
      await pipe.close();
    }
  });
});

test('timeout rejects one call without retrying and a late response is ignored', async () => {
  await withLocalAppData(async (hostsDirectory) => {
    let requestCount = 0;
    let socket: Socket | undefined;
    const pipe = await createPipeServer((client) => {
      socket = client;
      readRequests(client, (request) => {
        requestCount += 1;
        if (request.method === 'slow') {
          setTimeout(() => client.write(writeFrame({ id: request.id, result: 'late' })), 60);
        } else {
          client.write(writeFrame({ id: request.id, result: 'ok' }));
        }
      });
    });

    let wire: Wire | undefined;
    try {
      await writeProfileConfig(hostsDirectory, 'timeout', pipe.path);
      wire = await connect('timeout');
      await assert.rejects(wire.call('slow', {}, 15), /Timed out waiting for slow/);
      assert.equal(await wire.call('after-timeout', {}, 1_000), 'ok');
      await new Promise((resolve) => setTimeout(resolve, 70));
      assert.equal(requestCount, 2);
      assert.equal(wire.connected, true);
    } finally {
      wire?.close();
      socket?.destroy();
      await pipe.close();
    }
  });
});

test('a bridge error response rejects its matching call', async () => {
  await withLocalAppData(async (hostsDirectory) => {
    const pipe = await createPipeServer((socket) => {
      readRequests(socket, (request) => {
        socket.write(writeFrame({ id: request.id, error: 'request denied' }));
      });
    });

    let wire: Wire | undefined;
    try {
      await writeProfileConfig(hostsDirectory, 'error', pipe.path);
      wire = await connect('error');
      await assert.rejects(wire.call('failure'), /request denied/);
      assert.equal(wire.connected, true);
    } finally {
      wire?.close();
      await pipe.close();
    }
  });
});

test('disconnect rejects an in-flight call and emits one disconnect event', async () => {
  await withLocalAppData(async (hostsDirectory) => {
    const pipe = await createPipeServer((socket) => {
      readRequests(socket, () => socket.destroy());
    });

    let wire: Wire | undefined;
    try {
      await writeProfileConfig(hostsDirectory, 'disconnect', pipe.path);
      wire = await connect('disconnect');
      const events: string[] = [];
      wire.subscribe((message) => events.push(message.event));

      await assert.rejects(wire.call('hang', {}, 0), /Wire disconnected/);
      assert.equal(wire.connected, false);
      assert.deepEqual(events, ['disconnect']);
    } finally {
      wire?.close();
      await pipe.close();
    }
  });
});
