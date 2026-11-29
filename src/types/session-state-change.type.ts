import type { SessionStateKind } from './session-state-kind.type';

/**
 * A change of server connection state during the transaction: `appeared` means
 * it appeared (a setting, with a new value), `disappeared` means it was gone (something foreign was
 * removed: `UNLISTEN *`, `CLOSE ALL`, `pg_advisory_unlock_all()`, `RESET`).
 */
export interface SessionStateChange {
  readonly kind: SessionStateKind;
  readonly item: string;
  readonly change: 'appeared' | 'disappeared';
}
