/**
 * Errors of the JS program itself, not of the network: without the server's `severity`/`code` they
 * would look like a break, and `connection-before-work` would retry them. Recognized
 * by name, not by `instanceof`: an error from another context (vm, jest) is not an
 * instance of the local TypeError.
 */
export const PROGRAM_ERROR_NAMES: readonly string[] = Object.freeze([
  'TypeError',
  'RangeError',
  'ReferenceError',
]);
