import type { SessionStateKind } from './session-state-kind.type';

/** A server connection state snapshot: a sorted list for each kind. */
export type SessionState = Readonly<Record<SessionStateKind, readonly string[]>>;
