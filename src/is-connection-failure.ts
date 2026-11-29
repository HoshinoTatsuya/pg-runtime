import { SESSION_ENDING_SQLSTATE } from './constants/session-ending-sqlstate.constant';
import { errorChain } from './error-chain';

/**
 * The failure is a connection break, not a server answer to a query: there is no server failure
 * (`severity` + `code`) in the chain at all (socket, "Connection terminated",
 * "not queryable"), or it is FATAL/PANIC, class 08 or 57P01–57P03. A server
 * that answered ERROR is alive and did not close the session.
 */
export function isConnectionFailure(error: unknown): boolean {
  const server = errorChain(error).find(
    (link): link is { severity: string; code: string } =>
      typeof (link as { severity?: unknown }).severity === 'string' &&
      typeof (link as { code?: unknown }).code === 'string',
  );
  if (server === undefined) {
    return true;
  }
  return (
    server.severity === 'FATAL' ||
    server.severity === 'PANIC' ||
    server.code.startsWith('08') ||
    SESSION_ENDING_SQLSTATE.includes(server.code)
  );
}
