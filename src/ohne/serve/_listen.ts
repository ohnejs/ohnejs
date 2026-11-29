import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { coerceToString, isObject, isUndefined } from '../../utils/index.ts';
import { ohneError } from '../error/ohne-error.ts';

/**
 * Starts listening and resolves with the bound address.
 * Under systemd socket activation it takes the passed socket, fd 3, in place of `port` and `host`.
 * A port another process holds rejects with a block that names the port.
 * Any other bind error rejects as it is.
 */
export function listen(server: Server, port: number, host?: string): Promise<AddressInfo> {
  const activated = takeActivatedSocket();
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void =>
      reject(
        error.code === 'EADDRINUSE'
          ? ohneError({
              title: `Port \`${port}\` is already in use`,
              body: ['Another process is listening on it.', 'Stop that process and try again.'],
            })
          : error,
      );
    const onListening = (): void => {
      server.removeListener('error', onError);
      const address = server.address();
      if (isObject<AddressInfo>(address)) return resolve(address);
      server.close();
      reject(
        ohneError({
          title: 'The activated socket is not a TCP socket',
          body: ['Set `ListenStream=` in the systemd socket unit to an address and port.'],
        }),
      );
    };
    server.once('error', onError);
    if (activated) server.listen({ fd: 3 }, onListening);
    else server.listen(port, host, onListening);
  });
}

/**
 * Whether systemd passed this process exactly one socket.
 * Clears the activation env, so a child process never takes the socket for its own.
 */
function takeActivatedSocket(): boolean {
  const { LISTEN_FDS, LISTEN_PID } = process.env;
  if (isUndefined(LISTEN_FDS)) return false;
  delete process.env.LISTEN_FDS;
  delete process.env.LISTEN_PID;
  delete process.env.LISTEN_FDNAMES;
  return (
    LISTEN_FDS === '1' && (isUndefined(LISTEN_PID) || LISTEN_PID === coerceToString(process.pid))
  );
}
