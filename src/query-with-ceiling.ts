import type { PoolClient } from 'pg';

import { destroyConnection } from './destroy-connection';
import { toError } from './to-error';
import { trackedQuery } from './tracked-query';
import type { CeilingOutcome } from './types/ceiling-outcome.type';

/**
 * A service query with a ceiling: if it does not answer within `ceilingMs`, the socket is closed
 * (`onDestroy` is called BEFORE closing: a break we caused ourselves is
 * not a break by the server), and the outcome is a failure. The codes of warnings (`notice`)
 * that arrived during the query are in the outcome: ROLLBACK outside a transaction answers 25P01.
 * With `completed`: a multi-statement query that records the tags of completed statements
 * (`trackedQuery`); the server's answer is in the outcome's `result`. With `values`: a
 * single-statement query with `$n` parameters.
 */
export async function queryWithCeiling(
  client: PoolClient,
  text: string,
  ceilingMs: number,
  onDestroy: () => void,
  completed?: string[],
  values?: readonly unknown[],
): Promise<CeilingOutcome> {
  const notices: string[] = [];
  const onNotice = (notice: { code?: string | undefined }): void => {
    if (typeof notice.code === 'string') {
      notices.push(notice.code);
    }
  };
  client.on('notice', onNotice);
  let timer: NodeJS.Timeout | undefined;
  const pending: Promise<unknown> =
    completed === undefined
      ? values === undefined
        ? client.query(text)
        : client.query(text, [...values])
      : trackedQuery(client, text, completed);
  try {
    const silent = new Promise<'silent'>((resolve) => {
      timer = setTimeout(() => resolve('silent'), ceilingMs);
    });
    const answered = await Promise.race([pending.then((result) => ({ result })), silent]);
    if (answered === 'silent') {
      // A query failure after the socket is closed is expected; nobody waits for it.
      pending.catch(() => undefined);
      onDestroy();
      destroyConnection(client);
      return {
        ok: false,
        error: new Error(
          `${completed === undefined ? text : text.split(';')[0]}: no answer within ${ceilingMs} ms; the connection is destroyed`,
        ),
      };
    }
    return { ok: true, notices, result: answered.result };
  } catch (error) {
    return { ok: false, error: toError(error) };
  } finally {
    clearTimeout(timer);
    client.off('notice', onNotice);
  }
}
