/** An SQL identifier in double quotes (case and any characters are preserved). */
export function quotedIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}
