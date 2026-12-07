/**
 * A server error code (SQLSTATE): five digits or upper-case letters. Node.js socket errors also
 * carry a string `code` (`ECONNRESET`), which this does not match.
 */
export const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;
