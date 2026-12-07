// A TCP proxy in front of Postgres that reads the client's protocol messages, so a fault can be tied
// to a statement rather than to a moment in time:
//   - swallowBegin: a BEGIN is never delivered (a stalled network for exactly that statement);
//     pg's query_timeout then fails it on the client;
//   - cutAfterCommit(n): the next n COMMITs ARE delivered and executed by the server, and the
//     connection is closed before the server's answer reaches the client.
// Only the client-to-server direction is parsed; frames are forwarded unchanged otherwise.
import { createServer, Socket } from 'node:net';

const SSL_REQUEST = 80877103;
const GSSENC_REQUEST = 80877104;

/** SQL text of a simple Query ('Q') or a Parse ('P', after the statement name) message. */
function sqlOf(type, frame) {
  const body = frame.subarray(5);
  if (type === 'Q') {
    return body.subarray(0, body.indexOf(0)).toString('utf8');
  }
  if (type === 'P') {
    const afterName = body.indexOf(0) + 1;
    return body.subarray(afterName, body.indexOf(0, afterName)).toString('utf8');
  }
  return undefined;
}

/** The command tag of the first CommandComplete ('C') in a server chunk, if any. */
function commandTagOf(chunk) {
  for (let at = 0; at + 5 <= chunk.length; ) {
    const length = chunk.readInt32BE(at + 1);
    if (chunk[at] === 0x43) {
      const tag = chunk.subarray(at + 5, at + 1 + length);
      return tag.subarray(0, tag.indexOf(0)).toString('utf8');
    }
    at += 1 + length;
  }
  return undefined;
}

export async function startPgProxy(target) {
  const state = {
    swallowBegin: false,
    swallowedBegins: 0,
    commitsToCut: 0,
    /** Command tags the server sent in reply to a cut COMMIT (they never reached the client). */
    undeliveredReplies: [],
  };
  const sockets = new Set();

  const server = createServer((client) => {
    const upstream = new Socket();
    upstream.connect(target.port, target.host);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => undefined);
    }
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());

    let pending = Buffer.alloc(0);
    let startupDone = false;
    let swallowUntilSync = false;
    let cutOnNextReply = false;

    client.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      const forward = [];
      for (;;) {
        if (!startupDone) {
          // Startup, SSLRequest and GSSENCRequest have no type byte: length, then a code.
          if (pending.length < 8) break;
          const length = pending.readInt32BE(0);
          if (pending.length < length) break;
          const code = pending.readInt32BE(4);
          forward.push(pending.subarray(0, length));
          pending = pending.subarray(length);
          startupDone = code !== SSL_REQUEST && code !== GSSENC_REQUEST;
          continue;
        }
        if (pending.length < 5) break;
        const length = pending.readInt32BE(1);
        if (pending.length < 1 + length) break;
        const type = String.fromCharCode(pending[0]);
        const frame = pending.subarray(0, 1 + length);
        pending = pending.subarray(1 + length);
        if (swallowUntilSync) {
          // The rest of a swallowed extended-protocol BEGIN (Bind/Describe/Execute) up to its Sync.
          swallowUntilSync = type !== 'S';
          continue;
        }
        const text = sqlOf(type, frame);
        if (text !== undefined && state.swallowBegin && /^\s*begin\b/i.test(text)) {
          state.swallowedBegins += 1;
          swallowUntilSync = type === 'P';
          continue;
        }
        if (text !== undefined && state.commitsToCut > 0 && /^\s*commit\b/i.test(text)) {
          state.commitsToCut -= 1;
          cutOnNextReply = true;
        }
        forward.push(frame);
      }
      if (forward.length > 0) {
        upstream.write(Buffer.concat(forward));
      }
    });
    upstream.on('data', (chunk) => {
      if (cutOnNextReply) {
        // The server has executed COMMIT and is answering: the client never gets the answer.
        state.undeliveredReplies.push(commandTagOf(chunk) ?? '(no command tag)');
        client.destroy();
        upstream.destroy();
        return;
      }
      client.write(chunk);
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    state,
    port: server.address().port,
    /** `postgres://…` of the target, rewritten to go through the proxy. */
    urlFor(url) {
      const parsed = new URL(url);
      parsed.hostname = '127.0.0.1';
      parsed.port = String(server.address().port);
      return parsed.toString();
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** `{ host, port }` of a `postgres://` URL. */
export function targetOf(url) {
  const parsed = new URL(url);
  return { host: parsed.hostname, port: Number(parsed.port || 5432) };
}
