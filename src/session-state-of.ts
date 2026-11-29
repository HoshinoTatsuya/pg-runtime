import { SESSION_STATE_KIND } from './constants/session-state-kind.constant';
import type { SessionState } from './types/session-state.type';

/**
 * A snapshot from the check row (`SESSION_PROBE_SQL`). A missing column or one that is not
 * an array of strings is refused: "not read" must not become "nothing changed".
 */
export function sessionStateOf(row: unknown): SessionState {
  const state: Record<string, readonly string[]> = {};
  for (const kind of Object.values(SESSION_STATE_KIND)) {
    const value = (row as Record<string, unknown> | undefined)?.[kind];
    if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
      throw new Error(`server connection state check: column ${kind} was not read`);
    }
    state[kind] = value;
  }
  return state as SessionState;
}
