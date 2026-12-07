/**
 * The `client_min_messages` level read by the second statement of `COMMIT_PROBE.sql` (its `level`
 * row), lower case; `undefined` if the answer has no such row.
 */
export function clientMinMessagesOf(result: unknown): string | undefined {
  if (!Array.isArray(result)) {
    return undefined;
  }
  const level = (result[1] as { rows?: Array<{ level?: unknown }> } | undefined)?.rows?.[0]?.level;
  return typeof level === 'string' ? level.toLowerCase() : undefined;
}
