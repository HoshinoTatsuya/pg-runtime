/**
 * What the work left on the connection: no transaction, an open transaction
 * (including one aborted by a failure, 25P02), the connection did not answer (a break or
 * the query ceiling: the outcome cannot be known, the connection is destroyed) or the server
 * refused the check otherwise; "could not determine" counts as a refusal.
 */
export type OpenTransactionState =
  | { readonly state: 'closed' }
  | { readonly state: 'open' }
  | { readonly state: 'unreachable'; readonly error: Error }
  | { readonly state: 'failed'; readonly error: Error };
