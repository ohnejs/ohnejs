import { ok, rejects, strictEqual } from 'node:assert';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { type AddressInfo, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { isOhneError } from '../../../src/ohne/error/ohne-error.ts';
import { listen } from '../../../src/ohne/serve/_listen.ts';

const child = `
import { createServer } from 'node:http';
import { listen } from ${JSON.stringify(new URL('../../../src/ohne/serve/_listen.ts', import.meta.url).href)};
const server = createServer((req, res) => res.end(String(process.env.LISTEN_FDS)));
await listen(server, 0, '127.0.0.1').then(
  () => process.send(server.address().port),
  (error) => process.send(error.title),
);
`;

/**
 * Spawns a process that passes `socket` as fd 3 and calls `listen` there under `env`.
 * Closes this process's copy of `socket`, so only the child accepts on it.
 * Resolves with the port it bound, or the title of its rejection, and a fn that stops it.
 */
async function spawnActivated(
  socket: ReturnType<typeof createNetServer>,
  env: Record<string, string>,
): Promise<{ port: number | string; stop: () => void }> {
  const fd = (socket as unknown as { _handle: { fd: number } })._handle.fd;
  const proc = spawn(process.execPath, ['--input-type=module', '-e', child], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'inherit', 'inherit', fd, 'ipc'],
  });
  const [port] = (await once(proc, 'message')) as [number | string];
  socket.close();
  return { port, stop: () => proc.kill() };
}

/**
 * Closes `server`, resolving once it has stopped listening.
 */
function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe('listen', () => {
  it('resolves with the bound address', async () => {
    const server = createServer();
    try {
      const address = await listen(server, 0);
      strictEqual(address.port, (server.address() as AddressInfo).port);
      ok(address.port > 0);
    } finally {
      await close(server);
    }
  });

  it('rejects a taken port with a block that names the port', async () => {
    const stormwind = createServer();
    const { port } = await listen(stormwind, 0);
    const orgrimmar = createServer();
    try {
      await rejects(listen(orgrimmar, port), (error) => {
        ok(isOhneError(error));
        strictEqual(error.title, `Port \`${port}\` is already in use`);
        strictEqual(error.path, undefined);
        return true;
      });
      strictEqual(orgrimmar.listening, false);
    } finally {
      await close(stormwind);
    }
  });

  it('takes the socket systemd passed as fd 3 and hides it from children', async () => {
    const socket = createNetServer();
    socket.listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const { port } = socket.address() as AddressInfo;
    const { port: bound, stop } = await spawnActivated(socket, { LISTEN_FDS: '1' });
    try {
      strictEqual(bound, port);
      strictEqual(await (await fetch(`http://127.0.0.1:${port}/`)).text(), 'undefined');
    } finally {
      stop();
    }
  });

  it('ignores a socket passed to another process', async () => {
    const socket = createNetServer();
    socket.listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const { port } = socket.address() as AddressInfo;
    const { port: bound, stop } = await spawnActivated(socket, {
      LISTEN_FDS: '1',
      LISTEN_PID: '1',
    });
    try {
      ok(bound !== port);
    } finally {
      stop();
    }
  });

  it('rejects an activated socket that is not TCP', async () => {
    const socket = createNetServer();
    socket.listen(join(tmpdir(), `ohne-listen-${process.pid}.sock`));
    await once(socket, 'listening');
    const { port: title, stop } = await spawnActivated(socket, { LISTEN_FDS: '1' });
    stop();
    strictEqual(title, 'The activated socket is not a TCP socket');
  });
});
