export const wakeChannel: { dispatch: string; outbox: string };
export function wakeChannelsFor(sql: unknown): string[];
export function createWakeSender(run: (sql: string, params: unknown[]) => Promise<unknown>): (channels: Iterable<string>) => Promise<void>;
