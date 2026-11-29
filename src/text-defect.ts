/**
 * How the string would get corrupted on the way to the server: Postgres does not store NUL in
 * text (refusal 22021 in the middle of the caller's transaction), and the driver silently encodes a lone
 * surrogate as U+FFFD, so two different strings become one
 * (a lock key, a tenant). `undefined` means the string arrives as is.
 */
export function textDefect(value: string): string | undefined {
  if (value.includes('\u0000')) {
    return 'contains NUL (U+0000), which Postgres does not store in text';
  }
  // `isWellFormed` exists in Node 20+ (ES2024); the package lib is ES2023.
  if (!(value as string & { isWellFormed(): boolean }).isWellFormed()) {
    return 'contains a lone UTF-16 surrogate: the driver would replace it with U+FFFD, and different strings would match';
  }
  return undefined;
}
