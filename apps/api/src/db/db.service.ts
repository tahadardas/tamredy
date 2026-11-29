import { OperationalMetricsService } from '../observability/operational-metrics.service.js';
import { Injectable, OnModuleDestroy, Optional } from '@nestjs/common';
import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';

@Injectable()
export class DbService implements OnModuleDestroy {
  private readonly pool: Pool;
  constructor(@Optional() private readonly metrics?: OperationalMetricsService) {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
    this.pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: Number(process.env.DATABASE_POOL_MAX ?? 20),
      min: Number(process.env.DATABASE_POOL_MIN ?? 0),
      statement_timeout: Number(process.env.DATABASE_STATEMENT_TIMEOUT_MS ?? 10_000),
      connectionTimeoutMillis: Number(process.env.DATABASE_CONNECTION_TIMEOUT_MS ?? 3_000),
      idleTimeoutMillis: Number(process.env.DATABASE_IDLE_TIMEOUT_MS ?? 30_000),
      maxLifetimeSeconds: Number(process.env.DATABASE_CONNECTION_MAX_LIFETIME_SECONDS ?? 1_800),
    });
    this.pool.on('error', error=>{
      const code='code' in error && typeof error.code==='string' && /^[A-Z0-9_]{1,40}$/.test(error.code)
        ? error.code : 'DATABASE_CONNECTION_FAILED';
      console.error(JSON.stringify({service:'tamreedy-api',event:'database.pool_error',code}));
    });
  }
  async query<T extends QueryResultRow = any>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
    if (!this.metrics) return this.pool.query<T>(sql,params);
    const client = await this.acquire();
    let failure: Error|undefined;
    try { return await client.query<T>(sql,params); }
    catch (error) {
      failure=error instanceof Error?error:undefined;
      throw error;
    } finally { client.release(failure); }
  }

  private acquire():Promise<PoolClient> {
    return this.metrics ? this.metrics.time('database_pool_wait',()=>this.pool.connect()) : this.pool.connect();
  }
  poolStats() {
    return {
      max: Number(process.env.DATABASE_POOL_MAX ?? 20),
      totalCount: this.pool.totalCount,
      idleCount: this.pool.idleCount,
      waitingCount: this.pool.waitingCount,
    };
  }
  async transaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.acquire();
    try {
      await client.query('BEGIN');
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally { client.release(); }
  }
  async onModuleDestroy(): Promise<void> { await this.pool.end(); }
}
