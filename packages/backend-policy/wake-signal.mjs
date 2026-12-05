/**
 * Worker wake-up hints sent AFTER a transaction has committed, in their own statement. NOTIFY issued inside a
 * writing transaction holds a database-wide lock through its commit and serializes concurrent commits, so it is
 * deliberately not a trigger. dispatch_jobs and outbox_events stay the durable queues and workers keep polling.
 */
export const wakeChannel = { dispatch: 'tamreedy_dispatch_ready', outbox: 'tamreedy_outbox_ready' };

/** The channels whose queue a statement adds due work to. */
export function wakeChannelsFor(sql) {
  if (typeof sql !== 'string') return [];
  const channels = [];
  if (/(?:INSERT\s+INTO|UPDATE)\s+dispatch_jobs\b/i.test(sql)) channels.push(wakeChannel.dispatch);
  if (/INSERT\s+INTO\s+outbox_events\b/i.test(sql)) channels.push(wakeChannel.outbox);
  return channels;
}

/** Single-flight sender: signals raised while one is in flight are merged into the next statement. */
export function createWakeSender(run) {
  const pending = new Set();
  let sending = null;
  async function drain() {
    while (pending.size) {
      const channels = [...pending];
      pending.clear();
      try { await run('SELECT pg_notify(channel,\'\') FROM unnest($1::text[]) AS channel', [channels]); }
      catch { /* polling picks the work up; a hint is never worth failing the committed operation */ }
    }
    sending = null;
  }
  return channels => {
    for (const channel of channels) pending.add(channel);
    if (pending.size && !sending) sending = drain();
    return sending ?? Promise.resolve();
  };
}
