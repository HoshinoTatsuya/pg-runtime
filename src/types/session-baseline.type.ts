import type { SESSION_BASELINE } from '../constants/session-baseline.constant';

/** Session cleanup baseline (`SESSION_BASELINE`). */
export type SessionBaseline = (typeof SESSION_BASELINE)[keyof typeof SESSION_BASELINE];
