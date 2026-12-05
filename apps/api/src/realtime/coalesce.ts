/**
 * Groups lookups requested in the same event-loop turn into one call. Nothing is cached: every lookup is
 * issued after it was asked for, and the next turn asks the database again.
 */
export function coalesce<K, V>(load: (keys: K[]) => Promise<V[]>, maximum = 200): (key: K) => Promise<V> {
  let queue: { key: K; resolve: (value: V) => void; reject: (error: unknown) => void }[] = [];
  const flush = () => {
    const waiting = queue;
    queue = [];
    for (let offset = 0; offset < waiting.length; offset += maximum) {
      const batch = waiting.slice(offset, offset + maximum);
      void load(batch.map(item => item.key)).then(values => {
        if (values.length !== batch.length) throw new Error('COALESCED_LOOKUP_INCOMPLETE');
        batch.forEach((item, index) => item.resolve(values[index]!));
      }).catch(error => batch.forEach(item => item.reject(error)));
    }
  };
  return key => new Promise<V>((resolve, reject) => {
    if (queue.push({ key, resolve, reject }) === 1) setImmediate(flush);
  });
}
