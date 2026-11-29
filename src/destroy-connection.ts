import type { PoolClient } from 'pg';

/**
 * Close the connection's socket immediately. The pool's `release(error)` calls `client.end()`:
 * it sends Terminate and waits for the server's answer; on a frozen network the socket would stay
 * open (and hold the event loop) until the TCP timeout. The socket is taken by shape:
 * in pg it is `client.connection.stream`.
 */
export function destroyConnection(client: PoolClient): void {
  const stream = (client as unknown as { connection?: { stream?: { destroy?: () => void } } }).connection
    ?.stream;
  stream?.destroy?.();
}
