import { type PoolClient, Query } from 'pg';

/**
 * A multi-statement query (simple protocol) that records the tags of
 * completed statements in `completed` (`COMMIT`, `ROLLBACK`, `SELECT 1`),
 * including when the query as a whole failed. This is how a check failure AFTER COMMIT
 * differs from a failure of COMMIT itself: the first already has the COMMIT tag.
 *
 * The query class is taken from the connection itself (`Client.Query` of its pg copy), not
 * from the package's copy: a monorepo may have two copies of pg.
 */
export function trackedQuery(client: PoolClient, text: string, completed: string[]): Promise<unknown> {
  const QueryClass = (client.constructor as { Query?: typeof Query }).Query ?? Query;
  return new Promise((resolve, reject) => {
    const query = new QueryClass(text, (error: Error | undefined, result: unknown) =>
      error === undefined || error === null ? resolve(result) : reject(error),
    );
    const handle = query as unknown as {
      handleCommandComplete: (message: { text?: string }, connection: unknown) => void;
    };
    const original = handle.handleCommandComplete.bind(query);
    handle.handleCommandComplete = (message, connection) => {
      completed.push(String(message.text ?? ''));
      original(message, connection);
    };
    client.query(query);
  });
}
