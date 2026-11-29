/** Observer call: its failure does not change the transaction outcome (a metric must not break a write). */
export function notifyObserver<E>(callback: ((event: E) => void) | undefined, event: E): void {
  if (callback === undefined) {
    return;
  }
  try {
    callback(event);
  } catch {
    // The observer is not part of the transaction.
  }
}
