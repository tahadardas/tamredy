import { OperationalMetricsService } from '../observability/operational-metrics.service.js';
import { Injectable, OnModuleDestroy, Optional } from '@nestjs/common';
import { perfStage } from '../../../../packages/backend-policy/perf-trace.mjs';
import { createWakeSender, wakeChannelsFor } from '../../../../packages/backend-policy/wake-signal.mjs';
import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';

const connectionFailureCodes = new Set(['57P01','57P02','57P03','ECONNRESET','ECONNREFUSED','EPIPE','ETIMEDOUT']);

export function isBrokenDatabaseConnection(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code=String((error as Error & {code?: string}).code??'');
  return code.startsWith('08') || connectionFailureCodes.has(code) ||
    (!code && /^(Connection terminated(?: unexpectedly)?|Client has encountered a connection error and is not queryable)$/.test(error.message));
}

function setting(name:string, fallback:number, minimum:number, maximum:number):number {
  const raw=process.env[name]??String(fallback);
  const value=Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value<minimum || value>maximum) {
    throw new Error('INVALID_'+name);
  }
  return value;
}

@Injectable()
export class DbService implements OnModuleDestroy {
  private readonly pool: Pool;
  private readonly poolMax: number;
  private readonly wake=createWakeSender((sql,params)=>this.pool.query(sql,params));
  constructor(@Optional() private readonly metrics?: OperationalMetricsService) {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
    this.poolMax=setting('DATABASE_POOL_MAX',20,1,100);
    this.pool=new Pool({
      connectionString:process.env.DATABASE_URL,
      max:this.poolMax,
      min:setting('DATABASE_POOL_MIN',0,0,this.poolMax),
      statement_timeout:setting('DATABASE_STATEMENT_TIMEOUT_MS',10_000,1,2_147_483_647),
      connectionTimeoutMillis:setting('DATABASE_CONNECTION_TIMEOUT_MS',3_000,1,2_147_483_647),
      idleTimeoutMillis:setting('DATABASE_IDLE_TIMEOUT_MS',30_000,1,2_147_483_647),
      maxLifetimeSeconds:setting('DATABASE_CONNECTION_MAX_LIFETIME_SECONDS',1_800,1,2_147_483),
    });
    this.metrics?.attachDatabasePool(()=>this.poolStats());
    this.pool.on('connect',()=>perfStage('api.db_connection_opened',0));
    this.pool.on('error', error=>{
      this.metrics?.increment('database_connection_errors_total');
      const code='code' in error && typeof error.code==='string' && /^[A-Z0-9_]{1,40}$/.test(error.code)
        ? error.code : 'DATABASE_CONNECTION_FAILED';
      console.error(JSON.stringify({service:'tamreedy-api',event:'database.pool_error',code}));
    });
  }
  async query<T extends QueryResultRow = any>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
    const client=await this.acquire();
    let destroy=false;
    const started=performance.now();
    try {
      const result=await client.query<T>(sql,params);
      const channels=wakeChannelsFor(sql);
      if (channels.length) void this.wake(channels);
      return result;
    } catch (error) {
      destroy=this.connectionFailed(error);
      throw error;
    } finally {
      this.metrics?.observe('database_query_duration',performance.now()-started);
      client.release(destroy);
    }
  }

  private connectionFailed(error:unknown):boolean {
    const broken=isBrokenDatabaseConnection(error);
    if (broken) this.metrics?.increment('database_connection_errors_total');
    return broken;
  }

  private async acquire():Promise<PoolClient> {
    const started=performance.now();
    try { return await this.pool.connect(); }
    catch (error) {
      this.metrics?.increment('database_connection_errors_total');
      throw error;
    } finally {
      this.metrics?.observe('database_pool_wait',performance.now()-started);
      perfStage('api.db_pool_acquire',performance.now()-started);
    }
  }

  poolStats() {
    return {
      max: this.poolMax,
      totalCount: this.pool.totalCount,
      idleCount: this.pool.idleCount,
      waitingCount: this.pool.waitingCount,
    };
  }
  async transaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.acquire();
    let transactionStarted=false;
    let destroy=false;
    const channels=new Set<string>();
    const original=client.query;
    client.query=((...args:unknown[])=>{
      for (const channel of wakeChannelsFor(args[0])) channels.add(channel);
      return Reflect.apply(original,client,args);
    }) as PoolClient['query'];
    try {
      await client.query('BEGIN');
      transactionStarted=true;
      const result=await run(client);
      await client.query('COMMIT');
      transactionStarted=false;
      // Only committed work wakes a worker; a rollback never reaches this line.
      if (channels.size) void this.wake(channels);
      return result;
    } catch (error) {
      destroy=this.connectionFailed(error);
      if (transactionStarted && !destroy) {
        try { await client.query('ROLLBACK'); }
        catch {
          destroy=true;
          this.metrics?.increment('database_rollback_failures_total');
        }
      }
      throw error;
    } finally { client.query=original; client.release(destroy); }
  }
  async onModuleDestroy(): Promise<void> { await this.pool.end(); }
}
