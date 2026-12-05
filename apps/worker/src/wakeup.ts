import pg from 'pg';
import { wakeChannel } from '../../../packages/backend-policy/wake-signal.mjs';

export type WakeChannel = 'dispatch' | 'outbox';
const pgChannels: Record<string, WakeChannel> = {
  [wakeChannel.dispatch]: 'dispatch',
  [wakeChannel.outbox]: 'outbox',
};

export interface ListenerClient {
  connect(): Promise<unknown>;
  query(sql: string): Promise<unknown>;
  on(event: 'notification', listener: (message: { channel: string }) => void): unknown;
  on(event: 'error' | 'end', listener: (error?: unknown) => void): unknown;
  end(): Promise<unknown>;
}

/**
 * One dedicated LISTEN connection per worker process (counted in the connection budget next to the pool).
 * Signals are coalesced into a generation counter per channel. A caller samples the generation before it
 * inspects its queue, so a signal that arrives while it is looking is never lost. Every wait is bounded:
 * with no listener the worker simply polls as before.
 */
export class Wakeup {
  private readonly generations: Record<WakeChannel, number> = { dispatch: 0, outbox: 0 };
  private readonly waiters = new Set<{ channel: WakeChannel; release: () => void }>();
  private client: ListenerClient | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private attempts = 0;
  private stopped = false;

  private readonly create: () => ListenerClient;
  private readonly report: (error: unknown) => void;

  constructor(create: () => ListenerClient, report: (error: unknown) => void = () => {}) {
    this.create = create;
    this.report = report;
  }

  static forDatabase(connectionString: string, report: (error: unknown) => void): Wakeup {
    return new Wakeup(() => new pg.Client({ connectionString, keepAlive: true,
      connectionTimeoutMillis: 3000 }) as unknown as ListenerClient, report);
  }

  get listening(): boolean { return this.client !== undefined; }

  generation(channel: WakeChannel): number { return this.generations[channel]; }

  signal(channel: WakeChannel): void {
    this.generations[channel]++;
    for (const waiter of [...this.waiters]) if (waiter.channel === channel) waiter.release();
  }

  waitForChange(channel: WakeChannel, seen: number, timeoutMs: number): Promise<void> {
    if (this.stopped || this.generations[channel] !== seen) return Promise.resolve();
    return new Promise(resolve => {
      const waiter = { channel, release: () => {
        clearTimeout(timer);
        this.waiters.delete(waiter);
        resolve();
      } };
      const timer = setTimeout(waiter.release, timeoutMs);
      this.waiters.add(waiter);
    });
  }

  async start(): Promise<void> {
    if (this.stopped) return;
    const client = this.create();
    let lost = false;
    const fail = (error?: unknown) => {
      if (lost) return;
      lost = true;
      if (this.client === client) this.client = undefined;
      void client.end().catch(() => {});
      if (this.stopped) return;
      this.report(error ?? Object.assign(new Error('Listener connection ended'), { code: 'WAKEUP_LISTENER_LOST' }));
      const delay = Math.min(5000, 250 * 2 ** Math.min(this.attempts++, 5));
      this.retry = setTimeout(() => void this.start(), delay);
    };
    client.on('error', fail);
    client.on('end', () => fail());
    client.on('notification', message => {
      const channel = pgChannels[message.channel];
      if (channel) this.signal(channel);
    });
    try {
      await client.connect();
      for (const name of Object.keys(pgChannels)) await client.query(`LISTEN ${name}`);
    } catch (error) {
      fail(error);
      return;
    }
    if (this.stopped || lost) { await client.end().catch(() => {}); return; }
    this.client = client;
    this.attempts = 0;
    // Anything committed while nobody was listening is picked up immediately.
    this.signal('dispatch');
    this.signal('outbox');
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.retry);
    for (const waiter of [...this.waiters]) waiter.release();
    const client = this.client;
    this.client = undefined;
    await client?.end().catch(() => {});
  }
}
