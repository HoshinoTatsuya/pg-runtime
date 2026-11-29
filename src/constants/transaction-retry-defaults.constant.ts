export const TRANSACTION_RETRY_DEFAULTS = {
  /**
   * Base of the retry pause on 40001/40P01, ms. The order of magnitude is the time of a short
   * competing transaction: the rival manages to finish, and the retry does not
   * stretch the request noticeably.
   */
  BACKOFF_MS: 25,
} as const;
