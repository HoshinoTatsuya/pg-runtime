import { WORK_LISTENER_CLEANUPS } from './constants/work-listener-cleanups.constant';

/**
 * Removes the listeners the work attached to the connection it was given and did not
 * remove: the connection returns to the pool and goes to the next owner, and the
 * closure of the previous work must not receive its events and pile up until
 * MaxListenersExceededWarning. Package and pool listeners are not touched. A repeated
 * call and a call on a connection without a wrapper do nothing.
 */
export function removeWorkListeners(guarded: object): void {
  WORK_LISTENER_CLEANUPS.get(guarded)?.();
  WORK_LISTENER_CLEANUPS.delete(guarded);
}
