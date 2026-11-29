/**
 * Work connection wrapper → removal of the listeners the work attached and
 * did not remove. Filled by `guardedClient`, called by `removeWorkListeners` when the work
 * ends. A weak map: a wrapper that became unreachable goes away together with its entry.
 */
export const WORK_LISTENER_CLEANUPS = new WeakMap<object, () => void>();
