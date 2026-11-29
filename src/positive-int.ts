/** An integer > 0 or `undefined`; otherwise a refusal with the option name. 0 in Postgres means "no ceiling". */
export function positiveInt(name: string, value: number | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`transactionKeepingFailure: ${name} must be an integer greater than zero, got ${value}`);
  }
  return value;
}
