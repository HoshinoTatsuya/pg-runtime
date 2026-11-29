/** An advisory lock key for a query: an expression of `$1`, the parameter value and a label for messages. */
export interface AdvisoryLockKeySql {
  readonly expression: string;
  readonly value: string;
  readonly label: string;
}
