/**
 * An element of the connection state snapshot of the form `name = value`
 * (`SESSION_PROBE_SQL`): the name is up to the first ` = ` (setting names and
 * `session_user`/`current_user` contain no spaces). Any other form is refused: "not
 * parsed" must not become "nothing to restore".
 */
export function probeAssignment(item: string): readonly [string, string] {
  const at = item.indexOf(' = ');
  if (at <= 0) {
    throw new Error(`connection state snapshot not parsed: "${item}"`);
  }
  return [item.slice(0, at), item.slice(at + 3)];
}
