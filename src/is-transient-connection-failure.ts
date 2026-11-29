import { PERMANENT_CONNECT_REFUSAL } from './constants/permanent-connect-refusal.constant';
import { PROGRAM_ERROR_NAMES } from './constants/program-error-names.constant';
import { errorChain } from './error-chain';
import { isConnectionFailure } from './is-connection-failure';

/**
 * A break that a retry may fix (`connection-before-work`): a break
 * (`isConnectionFailure`), except a program error (`TypeError`, `RangeError`,
 * `ReferenceError` in the chain: it has no server code, and it would look like a break
 * only because the code is missing) and a connection refusal that a
 * retry will not fix (`PERMANENT_CONNECT_REFUSAL`: password, role, database).
 *
 * Separate from `isConnectionFailure`: that one answers "did the server answer";
 * a COMMIT failure is judged by it as "outcome unknown", and a program error
 * in the middle of the answer to COMMIT must stay an unknown outcome.
 */
export function isTransientConnectionFailure(error: unknown): boolean {
  if (!isConnectionFailure(error)) {
    return false;
  }
  return !errorChain(error).some((link) => {
    const { name, code, severity } = (link ?? {}) as { name?: unknown; code?: unknown; severity?: unknown };
    if (typeof name === 'string' && PROGRAM_ERROR_NAMES.includes(name)) {
      return true;
    }
    return (
      typeof severity === 'string' &&
      typeof code === 'string' &&
      (PERMANENT_CONNECT_REFUSAL.codes.includes(code) ||
        PERMANENT_CONNECT_REFUSAL.classes.some((prefix) => code.startsWith(prefix)))
    );
  });
}
