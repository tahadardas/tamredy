import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import {deliverOutbox} from '../src/outbox.ts';

const url=process.env.TEST_DATABASE_URL;
const until=async(check,ms=8000)=>{
  const end=Date.now()+ms;
  while(!await check()) { if(Date.now()>end) throw new Error('timeout'); await new Promise(r=>setTimeout(r,20)); }
};
const gate=()=>{let open;const wait=new Promise(resolve=>{open=resolve;});return {wait,open};};

// Both channels update the same rows. A private schema keeps other suites away from them,
// and opposite planner settings give the two sessions opposite natural scan orders.
async function fixture(t) {
  const parsed=new URL(url);
  assert.equal(parsed.hostname,'127.0.0.1');
  assert.match(parsed.pathname,/^\/tamreedy_test/);
  const schema='rc9_lock_'+randomUUID().replaceAll('-','').slice(0,16);
  const connect=(name,settings='')=>new pg.Pool({connectionString:url,max:2,application_name:schema+name,
    options:`-c search_path=${schema} ${settings}`});
  const observer=connect('_observer');
  const realtime=connect('_realtime','-c enable_seqscan=off -c enable_bitmapscan=off');
  const push=connect('_push','-c enable_indexscan=off -c enable_bitmapscan=off -c enable_indexonlyscan=off');
  t.after(async()=>{
    await realtime.end();await push.end();
    await observer.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await observer.end();
  });
  const channelColumns=['realtime','push'].map(c=>`${c}_published_at timestamptz,${c}_dead_at timestamptz,
    ${c}_lease_until timestamptz,${c}_lease_token uuid,${c}_attempts integer NOT NULL DEFAULT 0`).join(',');
  await observer.query(`CREATE SCHEMA ${schema}`);
  await observer.query(`CREATE TABLE outbox_events(id bigint PRIMARY KEY,event_type text NOT NULL,
    aggregate_id uuid,payload jsonb NOT NULL DEFAULT '{}',created_at timestamptz NOT NULL DEFAULT now(),${channelColumns})`);
  await observer.query(`INSERT INTO outbox_events(id,event_type)
    SELECT id,'request.updated' FROM generate_series(1,5) id`);
  const waiting=async()=>(await observer.query(`SELECT count(*)::int AS total FROM pg_stat_activity
    WHERE application_name IN ($1,$2) AND wait_event_type='Lock'`,[schema+'_realtime',schema+'_push'])).rows[0].total;
  return {observer,realtime,push,waiting};
}

/** Runs both channels into their final updates while a third session holds the middle row. */
async function collide({observer,realtime,push,waiting},finish) {
  const claimed={realtime:gate(),push:gate()}, release=gate();
  const run=(pool,channel)=>deliverOutbox(pool,channel,async()=>{
    claimed[channel].open();await release.wait;await finish();
  },5);
  // Claims run one after the other: concurrent claims of the same rows would skip each other.
  const first=run(realtime,'realtime');
  await claimed.realtime.wait;
  const second=run(push,'push');
  await claimed.push.wait;
  const settled=Promise.allSettled([first,second]);
  // Rewrite the heap in descending order so a sequential scan visits id 5 first.
  await observer.query(`WITH moved AS (DELETE FROM outbox_events RETURNING *)
    INSERT INTO outbox_events SELECT * FROM moved ORDER BY id DESC`);
  const blocker=await observer.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM outbox_events WHERE id=3 FOR NO KEY UPDATE');
    release.open();
    await until(async()=>await waiting()===2);
    await blocker.query('COMMIT');
  } finally { await blocker.query('ROLLBACK').catch(()=>{});blocker.release(); }
  return settled;
}

const skip=!url&&'Requires a disposable PostgreSQL database';

test('concurrent realtime and push acknowledgements do not deadlock',{skip,timeout:30_000},async t=>{
  const db=await fixture(t);
  const results=await collide(db,async()=>{});
  assert.deepEqual(results.map(r=>r.reason?.code??r.status),['fulfilled','fulfilled']);
  assert.equal((await db.observer.query(`SELECT count(*)::int AS total FROM outbox_events
    WHERE realtime_published_at IS NOT NULL AND push_published_at IS NOT NULL`)).rows[0].total,5);
});

test('concurrent realtime and push failure records do not deadlock',{skip,timeout:30_000},async t=>{
  const db=await fixture(t);
  const results=await collide(db,async()=>{throw new Error('provider down');});
  assert.deepEqual(results.map(r=>r.reason?.code??r.reason?.message),['provider down','provider down']);
  assert.equal((await db.observer.query(`SELECT count(*)::int AS total FROM outbox_events
    WHERE realtime_attempts=1 AND push_attempts=1
      AND realtime_lease_token IS NULL AND push_lease_token IS NULL`)).rows[0].total,5);
});

test('a claim is not blocked out by a delivery record referencing the event',{skip,timeout:30_000},async t=>{
  const db=await fixture(t);
  const reference=await db.observer.connect();
  const seen=[];
  try {
    await reference.query('BEGIN');
    // The row lock a foreign key check takes while notification_deliveries rows are inserted.
    await reference.query('SELECT id FROM outbox_events WHERE id=1 FOR KEY SHARE');
    await deliverOutbox(db.realtime,'realtime',async events=>{seen.push(...events.map(e=>String(e.id)));},5);
  } finally { await reference.query('ROLLBACK');reference.release(); }
  assert.deepEqual(seen,['1','2','3','4','5']);
});
