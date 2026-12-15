/**
 * Git work of this DMCR, one after the other: a deploy's history commit and a saved release at the same moment ran into
 * each other's index lock, and the second was saved but not committed. A failed one does not stop the next.
 * Never call it from inside another one: it would wait for itself.
 */
let last: Promise<unknown> = Promise.resolve();
export function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const mine = last.then(work, work);
  last = mine.catch(() => undefined);
  return mine;
}
