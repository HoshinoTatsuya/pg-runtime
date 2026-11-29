import { SESSION_RESET_SQL } from './constants/session-reset.constant';
import { SESSION_STATE_KIND } from './constants/session-state-kind.constant';
import { dollarQuoted } from './dollar-quoted';
import { probeAssignment } from './probe-assignment';
import { quotedIdentifier } from './quoted-identifier';
import type { SessionState } from './types/session-state.type';

/**
 * Session cleanup query that returns the connection to the `connect` baseline:
 * `SESSION_RESET_SQL` (removes everything session-level, including what was set on connect) and
 * then restoring the snapshot taken by `SESSION_PROBE_SQL` in the connection's first
 * transaction: Postgres settings (`set_config(…, false)`), the session
 * role and `SET ROLE`, `LISTEN` subscriptions. Order: settings while the session runs as the
 * original user (it has the most privileges to set them), then
 * `session_authorization`, then `role` (changing the session user resets the role).
 * All in one simple query, in one implicit transaction: `UNLISTEN *` and the
 * repeated `LISTEN` are applied together when it commits, and channel notifications
 * between them are not lost.
 *
 * Temporary objects, WITH HOLD cursors and session advisory locks cannot be restored
 * (table contents, cursor position, lock ownership): if they are in
 * the snapshot, it is a refusal, not a silent loss. The cleanup does not remove prepared
 * statements: they survive it anyway.
 */
export function sessionResetSql(baseline: SessionState): string {
  const unrestorable = [
    SESSION_STATE_KIND.temporaryObject,
    SESSION_STATE_KIND.holdableCursor,
    SESSION_STATE_KIND.advisoryLock,
  ].flatMap((kind) => baseline[kind].map((item) => `${kind}: ${item}`));
  if (unrestorable.length > 0) {
    throw new Error(
      `transactionKeepingFailure: resetSession cannot return the connection to its state after connect: it already ` +
        `has what the cleanup would remove irreversibly (${unrestorable.join('; ')}). Create these in a transaction ` +
        `(ON COMMIT DROP, pg_advisory_xact_lock) or set sessionBaseline: 'defaults'`,
    );
  }
  const statements = [SESSION_RESET_SQL];
  const settings = baseline[SESSION_STATE_KIND.setting].map(probeAssignment);
  if (settings.length > 0) {
    statements.push(
      `SELECT ${settings
        .map(([name, value]) => `pg_catalog.set_config(${dollarQuoted(name)}, ${dollarQuoted(value)}, false)`)
        .join(', ')}`,
    );
  }
  const role = new Map(baseline[SESSION_STATE_KIND.role].map(probeAssignment));
  const sessionUser = role.get('session_user');
  const currentUser = role.get('current_user');
  if (sessionUser === undefined || currentUser === undefined || role.size !== 2) {
    throw new Error('connection state snapshot not parsed: no session_user or current_user');
  }
  // After `SET SESSION AUTHORIZATION DEFAULT` the session user is the one who logged in;
  // change it only if it was changed on connect.
  statements.push(
    `SELECT pg_catalog.set_config('session_authorization', ${dollarQuoted(sessionUser)}, false) ` +
      `WHERE session_user OPERATOR(pg_catalog.<>) ${dollarQuoted(sessionUser)}`,
  );
  if (currentUser !== sessionUser) {
    statements.push(`SELECT pg_catalog.set_config('role', ${dollarQuoted(currentUser)}, false)`);
  }
  for (const channel of baseline[SESSION_STATE_KIND.listenChannel]) {
    statements.push(`LISTEN ${quotedIdentifier(channel)}`);
  }
  return statements.join('; ');
}
