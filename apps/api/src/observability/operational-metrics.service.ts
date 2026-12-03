import { Injectable } from '@nestjs/common';

const durationBuckets=[1,2.5,5,10,25,50,100,200,300,500,1000,2500] as const;
type DurationMetric='auth_duration'|'rate_limit_duration'|'database_pool_wait'|'request_lock_wait'|
  'nurse_lock_wait'|'eligibility_duration'|'commission_duration'|'reservation_duration'|
  'assignment_transaction_duration'|'outbox_insert_duration'|'assignment_insert_duration'|'database_query_duration';

@Injectable()
export class OperationalMetricsService {
  private readonly counters = new Map<string, number>();
  private readonly durations = new Map<DurationMetric,{count:number;sum:number;buckets:number[]}>();

  private databasePool?:()=>{totalCount:number;idleCount:number;waitingCount:number};

  attachDatabasePool(read:()=>{totalCount:number;idleCount:number;waitingCount:number}) {
    this.databasePool=read;
  }

  observe(name:DurationMetric, milliseconds:number):void {
    const value=this.durations.get(name) ?? {count:0,sum:0,buckets:durationBuckets.map(()=>0)};
    value.count++;
    value.sum+=milliseconds;
    durationBuckets.forEach((bound,index)=>{
      if (milliseconds<=bound) value.buckets[index]=(value.buckets[index]??0)+1;
    });
    this.durations.set(name,value);
  }

  async time<T>(name:DurationMetric, work:() => Promise<T>):Promise<T> {
    const started=performance.now();
    try { return await work(); }
    finally { this.observe(name,performance.now()-started); }
  }

  increment(name: 'location_updates_total'|'location_rejections_total'|'voice_calls_started_total'|'voice_signals_total'
    |'private_event_delivery_failures_total'|'realtime_malformed_messages_total'|'realtime_publish_failures_total'
    |'voice_signal_rejections_total'|'private_event_contract_rejections_total'
    |'database_connection_errors_total'|'database_rollback_failures_total'
    |'location_checkpoint_claim_failed_total'|'location_checkpoint_persist_failed_total'|'location_checkpoint_queue_full_total', amount = 1) {
    this.counters.set(name, (this.counters.get(name) ?? 0) + amount);
  }

  render(): string {
    const lines = ['# Tamreedy operational counters (process-local; aggregate by Prometheus)'];
    for (const [name, value] of [...this.counters.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`# TYPE tamreedy_${name} counter`, `tamreedy_${name} ${value}`);
    }
    for (const [name,value] of this.durations) {
      const prefix=`tamreedy_${name}_milliseconds`;
      lines.push(`# TYPE ${prefix} histogram`);
      durationBuckets.forEach((bound,index)=>lines.push(`${prefix}_bucket{le="${bound}"} ${value.buckets[index]}`));
      lines.push(`${prefix}_bucket{le="+Inf"} ${value.count}`,`${prefix}_count ${value.count}`,`${prefix}_sum ${value.sum}`);
    }
    lines.push(`# TYPE tamreedy_process_uptime_seconds gauge`, `tamreedy_process_uptime_seconds ${Math.floor(process.uptime())}`);
    const pool=this.databasePool?.();
    if (pool) {
      for (const [name,value] of Object.entries({waiting:pool.waitingCount,idle:pool.idleCount,active:pool.totalCount-pool.idleCount})) {
        lines.push(`# TYPE tamreedy_database_pool_${name} gauge`,`tamreedy_database_pool_${name} ${value}`);
      }
    }
    const memory = process.memoryUsage();
    lines.push(`# TYPE tamreedy_process_resident_memory_bytes gauge`, `tamreedy_process_resident_memory_bytes ${memory.rss}`);
    return `${lines.join('\n')}\n`;
  }
}
