/**
 * A failure and its causes: itself, `cause` (wrapFailure puts the original there),
 * `driverError`, no deeper than five links (a cycle in the chain does not hang the analysis).
 */
export function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  for (
    let current: unknown = error, depth = 0;
    current !== undefined && current !== null && depth < 5;
    depth += 1
  ) {
    chain.push(current);
    current =
      (current as { cause?: unknown; driverError?: unknown }).cause ??
      (current as { driverError?: unknown }).driverError;
  }
  return chain;
}
