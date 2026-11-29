import type { SESSION_STATE_KIND } from '../constants/session-state-kind.constant';

/** A kind of server connection state (`SESSION_STATE_KIND`). */
export type SessionStateKind = (typeof SESSION_STATE_KIND)[keyof typeof SESSION_STATE_KIND];
