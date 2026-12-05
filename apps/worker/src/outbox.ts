import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { Db, OutboxEvent } from './push.js';
import { callIsRinging } from './call-delivery.ts';
import { perfStage, perfTraceEnabled } from '../../../packages/backend-policy/perf-trace.mjs';

export const defaultBatchSize = { realtime: 100, push: 20 } as const;
export const maximumBatchSize = { realtime: 250, push: 100 } as const;

/** Some events of a batch were delivered. Only `failedIds` are rescheduled. */
export class PartialDeliveryError extends Error {
  readonly code: string;
  readonly failedIds: string[];
  constructor(code: string, failedIds: string[]) {
    super(code === 'REALTIME_SUBSCRIBER_UNAVAILABLE' ? 'No realtime subscriber' : 'Realtime publish failed');
    this.code = code;
    this.failedIds = failedIds;
    this.name = 'PartialDeliveryError';
  }
}

export async function deliverOutbox(
  db: pg.Pool, channel: 'push' | 'realtime',
  deliver: (events: OutboxEvent[]) => Promise<void>,
  batchSize: number = defaultBatchSize[channel],
): Promise<boolean> {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > maximumBatchSize[channel]) {
    throw Object.assign(new Error('Invalid outbox batch size'), { code: 'INVALID_OUTBOX_BATCH_SIZE' });
  }
  const token = randomUUID();
  const claim = await db.query<OutboxEvent & { age_ms?: string }>(`
    WITH due AS (
      SELECT id FROM outbox_events
      WHERE ${channel}_published_at IS NULL
        AND ${channel}_dead_at IS NULL
        AND (${channel}_lease_until IS NULL OR ${channel}_lease_until<=statement_timestamp())
      ORDER BY id LIMIT $2 FOR NO KEY UPDATE SKIP LOCKED
    )
    UPDATE outbox_events e SET ${channel}_lease_token=$1,
      ${channel}_lease_until=statement_timestamp()+interval '3 minutes'
    FROM due WHERE e.id=due.id RETURNING e.id,e.event_type,e.aggregate_id,e.payload
      ${perfTraceEnabled ? ',extract(epoch FROM clock_timestamp()-e.created_at)*1000 AS age_ms' : ''}
  `, [token, batchSize]);
  if (!claim.rowCount) return false;
  const events = claim.rows.sort((a,b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
  if (perfTraceEnabled) {
    for (const event of events) if (event.event_type === 'offer.created') perfStage(`worker.outbox_claim_${channel}`, Number(event.age_ms));
  }
  const ids = events.map(event => String(event.id));
  // The realtime and push channels update the same rows. Both must lock them in id order:
  // a bare multi-row UPDATE locks in plan order, and two different orders deadlock.
  // The uncorrelated subquery takes every lock, in order, before the first row is updated.
  // Do not turn it into UPDATE ... FROM a locking CTE: after a concurrent update that
  // form silently left rows of the batch unchanged.
  const updateOwned = (owned: string[], assignments: string) => db.query(`
    UPDATE outbox_events SET ${assignments}
    WHERE id=ANY($1::bigint[]) AND ${channel}_lease_token=$2
      AND (SELECT count(*) FROM (
        SELECT id FROM outbox_events
        WHERE id=ANY($1::bigint[]) AND ${channel}_lease_token=$2
        ORDER BY id FOR NO KEY UPDATE
      ) locked) > 0
  `,[owned,token]);
  const acknowledge = (delivered: string[]) => updateOwned(delivered,`
    ${channel}_published_at=statement_timestamp(),
    ${channel}_lease_token=NULL,${channel}_lease_until=NULL`);
  // No database session or row lock is held while contacting external services.
  try {
    await deliver(events);
  } catch (error) {
    const failed = error instanceof PartialDeliveryError ? ids.filter(id => error.failedIds.includes(id)) : ids;
    if (failed.length < ids.length) await acknowledge(ids.filter(id => !failed.includes(id)));
    await updateOwned(failed,`
      ${channel}_attempts=${channel}_attempts+1,
      ${channel}_dead_at=CASE WHEN ${channel}_attempts+1>=12 THEN statement_timestamp() END,
      ${channel}_lease_token=NULL,
      ${channel}_lease_until=statement_timestamp()
        + (least(600,power(2,least(10,${channel}_attempts+1)))+random()*2)*interval '1 second'`);
    throw error;
  }
  await acknowledge(ids);
  return true;
}

interface RealtimeTransport {
  publish(channel: string, message: string): Promise<number>;
  pipeline?(): {
    publish(channel: string, message: string): unknown;
    exec(): Promise<[Error | null, unknown][] | null>;
  };
}

/** Publishes a claimed batch in id order over one pipeline. Delivery stays at-least-once. */
export async function publishRealtimeEvents(db: Db, transport: RealtimeTransport, events: OutboxEvent[]): Promise<void> {
  const pending: { id: string; entity: string; message: string }[] = [];
  for (const event of events) {
    const payload = event.payload;
    if (payload?.expiresAt && Date.parse(payload.expiresAt) <= Date.now()) continue;
    if (event.event_type === 'call.incoming' &&
        !await callIsRinging(db, payload?.callId, payload?.recipientUserId, payload?.sessionVersion)) continue;
    const eventId = payload?.eventId || String(event.id);
    pending.push({ id: String(event.id),
      entity: String(event.aggregate_id ?? event.id),
      message: JSON.stringify({ eventId, type: event.event_type, payload }) });
  }
  if (!pending.length) return;

  const started = performance.now();
  let replies: [Error | null, unknown][] = [];
  if (transport.pipeline) {
    const pipeline = transport.pipeline();
    for (const item of pending) pipeline.publish('tamreedy:events', item.message);
    const results = await pipeline.exec();
    if (!results || results.length !== pending.length) {
      throw Object.assign(new Error('Incomplete publish pipeline'), { code: 'REALTIME_PUBLISH_INCOMPLETE' });
    }
    replies = results;
  } else {
    for (const item of pending) {
      try { replies.push([null, await transport.publish('tamreedy:events', item.message)]); }
      catch (error) { replies.push([error as Error, 0]); }
    }
  }
  perfStage('worker.redis_publish_batch', performance.now() - started);

  // A disconnected API subscriber must not turn a due event into a published event. Once an event of an
  // entity fails, its later events are retried with it so an older state is never delivered last.
  const failed: string[] = [];
  const blocked = new Set<string>();
  let code = 'REALTIME_SUBSCRIBER_UNAVAILABLE';
  pending.forEach((item, index) => {
    const [error, subscribers] = replies[index]!;
    if (!error && Number(subscribers) >= 1 && !blocked.has(item.entity)) return;
    if (error) code = 'REALTIME_PUBLISH_FAILED';
    blocked.add(item.entity);
    failed.push(item.id);
  });
  if (failed.length) throw new PartialDeliveryError(code, failed);
}
