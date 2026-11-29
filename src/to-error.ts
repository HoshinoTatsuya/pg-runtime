import { safeText } from './safe-text';

/** The failure as an `Error`: the pool's `release(error)` and the observer expect an Error. The original value is in `cause`. */
export function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(safeText(value), { cause: value });
}
