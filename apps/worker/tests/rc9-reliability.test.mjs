import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {PGlite} from '@electric-sql/pglite';
import {describeFailure} from '../src/diagnostics.ts';
import {deliverOutbox,publishRealtimeEvents,PartialDeliveryError} from '../src/outbox.ts';
import {Wakeup} from '../src/wakeup.ts';

class FakeListener extends EventEmitter {
  queries=[]; ended=false;
  async connect() {}
  async query(sql) { this.queries.push(sql); }
  async end() { this.ended=true; }
}
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('wake-up: no lost signal, bounded polling fallback, reconnect and shutdown',async()=>{
  const clients=[];
  const reported=[];
  const wakeup=new Wakeup(()=>{const c=new FakeListener();clients.push(c);return c;},e=>reported.push(e));
  await wakeup.start();
  assert.deepEqual(clients[0].queries,['LISTEN tamreedy_dispatch_ready','LISTEN tamreedy_outbox_ready']);

  const seen=wakeup.generation('dispatch');
  clients[0].emit('notification',{channel:'tamreedy_dispatch_ready'}); // arrives while the queue is inspected
  let started=Date.now();
  await wakeup.waitForChange('dispatch',seen,5000);
  assert.ok(Date.now()-started<100,'a signal sampled before inspection must not be lost');

  started=Date.now();
  await wakeup.waitForChange('dispatch',wakeup.generation('dispatch'),60); // lost notification
  assert.ok(Date.now()-started>=50,'polling remains the fallback');

  const before=wakeup.generation('outbox');
  clients[0].emit('error',new Error('connection lost'));
  assert.equal(wakeup.listening,false);
  await pause(400);
  assert.equal(clients.length,2);
  assert.equal(wakeup.listening,true);
  assert.ok(wakeup.generation('outbox')>before,'reconnect triggers a catch-up pass');
  assert.equal(reported.length,1);

  const waiting=wakeup.waitForChange('outbox',wakeup.generation('outbox'),60_000);
  await wakeup.stop();
  await waiting;
  assert.equal(clients[1].ended,true);
});

async function outboxDatabase(t) {
  const db=new PGlite();
  t.after(()=>db.close());
  const migrations=new URL('../../../infra/db/migrations/',import.meta.url);
  for (const name of ['001_core','018_dispatch_diagnostics_and_deliveries','023_outbox_delivery_leases','058_delivery_retries_and_marketplace_paging']) {
    await db.exec(readFileSync(new URL(`${name}.sql`,migrations),'utf8')
      .replace(/CREATE INDEX idx_marketplace_approved_created[^;]*;/s,'').replace(/CREATE EXTENSION[^;]*;/g,'')
      .replaceAll('geography(Point,4326)','text').replace(/CREATE INDEX[^;]*GIST[^;]*;/g,''));
  }
  return db;
}

test('outbox partial failure acknowledges only delivered events and keeps entity order',async t=>{
  const db=await outboxDatabase(t);
  const a='11111111-1111-4111-8111-111111111111', b='22222222-2222-4222-8222-222222222222';
  for (const [type,entity] of [['one',a],['two',a],['three',b]]) {
    await db.query('INSERT INTO outbox_events(event_type,aggregate_id) VALUES($1,$2)',[type,entity]);
  }
  let batches=0;
  const transport={publish:async()=>{throw new Error('unused');},pipeline(){
    const messages=[];
    return {publish(_c,m){messages.push(JSON.parse(m).type);},async exec(){
      batches++;
      return messages.map(type=>type==='one'?[null,0]:[null,2]);
    }};
  }};
  await assert.rejects(deliverOutbox(db,'realtime',events=>publishRealtimeEvents(db,transport,events)),
    error=>error instanceof PartialDeliveryError && error.code==='REALTIME_SUBSCRIBER_UNAVAILABLE');
  const rows=(await db.query('SELECT event_type,realtime_published_at,realtime_attempts,realtime_lease_token FROM outbox_events ORDER BY id')).rows;
  assert.deepEqual(rows.map(r=>[r.event_type,r.realtime_published_at!==null,r.realtime_attempts]),
    [['one',false,1],['two',false,1],['three',true,0]]);
  assert.ok(rows.every(r=>r.realtime_lease_token===null));
  assert.equal(batches,1,'one pipeline per claimed batch');
});

test('outbox respects batch bounds and skips expired events',async t=>{
  const db=await outboxDatabase(t);
  await db.exec(`INSERT INTO outbox_events(event_type,aggregate_id,payload)
    SELECT 'offer.created',gen_random_uuid(),'{"expiresAt":"2000-01-01T00:00:00Z"}' FROM generate_series(1,5)`);
  await assert.rejects(deliverOutbox(db,'realtime',async()=>{},251),{code:'INVALID_OUTBOX_BATCH_SIZE'});
  await assert.rejects(deliverOutbox(db,'push',async()=>{},0),{code:'INVALID_OUTBOX_BATCH_SIZE'});
  let size=0;
  await deliverOutbox(db,'realtime',events=>{size=events.length;return publishRealtimeEvents(db,
    {publish:async()=>assert.fail('expired events are never published')},events);},3);
  assert.equal(size,3);
});

test('worker diagnostics expose a fixed vocabulary only',()=>{
  const secret='phone +963900000000 token eyJabc';
  const timeout=describeFailure('Dispatch-1',new Error('timeout exceeded when trying to connect '+secret));
  assert.equal(timeout.category,'DATABASE_POOL_TIMEOUT');
  assert.equal(timeout.code,'WORKER_OPERATION_FAILED');
  const sql=describeFailure('Push',Object.assign(new Error(secret),{code:'23505'}));
  assert.equal(sql.sqlState,'23505');
  const odd=describeFailure('Push',Object.assign(new Error(secret),{code:secret,name:secret}));
  assert.equal(odd.errorType,'UnknownError');
  for (const item of [timeout,sql,odd]) assert.ok(!JSON.stringify(item).includes('+963'));
});
