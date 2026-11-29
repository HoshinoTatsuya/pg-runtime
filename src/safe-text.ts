/**
 * The text of a value for a failure message that does not throw itself: `message`
 * (of an Error and of an object of the same shape), otherwise `String(value)`, and if that
 * throws too (an object without a prototype, a throwing `Symbol.toPrimitive`, a Proxy),
 * `Object.prototype.toString`. A failure thrown while building the message would replace
 * the original one and break the connection cleanup that followed.
 */
export function safeText(value: unknown): string {
  try {
    const message = (value as { message?: unknown } | null | undefined)?.message;
    if (typeof message === 'string') {
      return message;
    }
  } catch {
    // The `message` getter threw; the text is taken differently.
  }
  try {
    return String(value);
  } catch {
    // The value does not convert to a string; the object tag below.
  }
  try {
    return Object.prototype.toString.call(value);
  } catch {
    return '[value without text]';
  }
}
