import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import {DbService} from '../dist/db/db.service.js';
import {PromoService} from '../dist/pricing/promo.service.js';
import {RequestsService} from '../dist/requests/requests.service.js';
import {collectDispatchCandidates} from '../../worker/dist/dispatch-candidates.js';
import {doDispatch} from '../../worker/dist/dispatch.js';
import {Wakeup} from '../../worker/dist/wakeup.js';

const url=process.env.TEST_DATABASE_URL;
const until=async(check,ms=5000)=>{
  const end=Date.now()+ms;
  while(!await check()) { if(Date.now()>end) throw new Error('timeout'); await new Promise(r=>setTimeout(r,20)); }
};

test('RC9 batched request creation, offer reconciliation and commit-bound wake-up on PostgreSQL',{
  skip:!url&&'Requires a disposable migrated PostgreSQL database',timeout:60_000,
},async t=>{
  const parsed=new URL(url);
  assert.equal(parsed.hostname,'127.0.0.1');
  assert.match(parsed.pathname,/^\/tamreedy_test/);
  const previous=process.env.DATABASE_URL;
  process.env.DATABASE_URL=url;
  const db=new DbService();
  const pool=new pg.Pool({connectionString:url,max:3});
  const wakeup=Wakeup.forDatabase(url,()=>{});
  t.after(async()=>{
    await wakeup.stop();await db.onModuleDestroy();await pool.end();
    if(previous===undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL=previous;
  });
  const patient=(await pool.query(`INSERT INTO users(phone_e164,role,display_name)
    VALUES($1,'PATIENT','مريض اصطناعي') RETURNING id`,['+999'+String(Date.now()).slice(-10)])).rows[0].id;
  const beneficiary=(await pool.query(`INSERT INTO beneficiaries(owner_user_id,display_name,consent_status)
    VALUES($1,'مستفيد اصطناعي','GRANTED') RETURNING id`,[patient])).rows[0].id;
  const services=[];
  for (const price of [100,250,75]) {
    services.push((await pool.query(`INSERT INTO services(code,title_ar,price_amount,currency_code,commission_bps,
      active,dispatch_approved) VALUES($1,'خدمة اختبار',$2,'SYP_NEW',2000,true,true) RETURNING id`,
    ['RC9-'+randomUUID().slice(0,12),price])).rows[0].id);
  }
  const requests=new RequestsService(db,new PromoService(db));
  const dto={beneficiaryId:beneficiary,latitude:33.5,longitude:36.25,locationSource:'MANUAL_PIN',
    addressText:'عنوان اصطناعي',nonEmergencyConfirmed:true,
    items:services.map((serviceId,index)=>({serviceId,quantity:index+1}))};

  await wakeup.start();
  const seen={dispatch:wakeup.generation('dispatch'),outbox:wakeup.generation('outbox')};
  const key=randomUUID();
  const created=await requests.create(patient,dto,key);
  await until(()=>wakeup.generation('dispatch')>seen.dispatch && wakeup.generation('outbox')>seen.outbox);

  assert.equal(created.items.length,3);
  assert.deepEqual(created.items.map(item=>item.service_id),services);
  assert.deepEqual(created.items.map(item=>item.unit_price),['100.00','250.00','75.00']);
  assert.equal(Number(created.price_amount),100+500+225);
  assert.equal(created.status,'OFFERING');
  const replay=await requests.create(patient,dto,key);
  assert.equal(replay.replayed,true);
  assert.equal(replay.id,created.id);
  await assert.rejects(requests.create(patient,{...dto,addressText:'مختلف'},key));
  const counts=(await pool.query(`SELECT
    (SELECT count(*)::int FROM care_requests WHERE requester_user_id=$1) AS requests,
    (SELECT count(*)::int FROM care_request_items WHERE request_id=$2) AS items,
    (SELECT count(*)::int FROM dispatch_jobs WHERE request_id=$2) AS jobs,
    (SELECT count(*)::int FROM outbox_events WHERE aggregate_id=$2 AND event_type='request.created') AS events,
    (SELECT count(*)::int FROM request_events WHERE request_id=$2) AS audit`,[patient,created.id])).rows[0];
  assert.deepEqual(counts,{requests:1,items:3,jobs:1,events:1,audit:1});

  // Concurrent duplicates of one key create exactly one request.
  const duplicateKey=randomUUID();
  const twins=await Promise.all([requests.create(patient,dto,duplicateKey),requests.create(patient,dto,duplicateKey)]);
  assert.equal(twins[0].id,twins[1].id);
  assert.deepEqual(twins.map(item=>item.replayed).sort(),[false,true]);

  // Paused intake is read inside the transaction.
  const orders=(await pool.query("SELECT value FROM app_settings WHERE key='orders'")).rows[0]?.value;
  await pool.query(`INSERT INTO app_settings(key,value) VALUES('orders','{"accepting":false}'::jsonb)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
  await assert.rejects(requests.create(patient,dto,randomUUID()),error=>error.getStatus?.()===503);
  if(orders) await pool.query("UPDATE app_settings SET value=$1 WHERE key='orders'",[JSON.stringify(orders)]);
  else await pool.query("DELETE FROM app_settings WHERE key='orders'");

  // A rolled back job never wakes a worker; a committed one does.
  await new Promise(r=>setTimeout(r,200));
  const quiet=wakeup.generation('dispatch');
  const touch='UPDATE dispatch_jobs SET next_run_at=statement_timestamp() WHERE request_id=$1';
  await assert.rejects(db.transaction(async q=>{await q.query(touch,[created.id]);throw new Error('abort');}),/abort/);
  await new Promise(r=>setTimeout(r,300));
  assert.equal(wakeup.generation('dispatch'),quiet);
  await db.transaction(q=>q.query(touch,[created.id]));
  await until(()=>wakeup.generation('dispatch')>quiet);

  // Candidate classification: an already offered nurse is not evaluated or offered twice.
  let offeredNurse;
  const client=await pool.connect();
  let released=false;
  const release=()=>{if(!released){released=true;client.release(true);}};
  t.signal.addEventListener('abort',release);
  const nurseUser=(await pool.query(`INSERT INTO users(phone_e164,role,display_name)
    VALUES($1,'NURSE','ممرض اصطناعي') RETURNING id`,['+998'+String(Date.now()).slice(-10)])).rows[0].id;
  const nurse=(await pool.query(`INSERT INTO nurses(user_id,verified) VALUES($1,false) RETURNING id`,[nurseUser])).rows[0].id;
  await pool.query(`INSERT INTO nurse_locations(nurse_id,location,accuracy_m,location_source,captured_at,received_at,sequence_number)
    VALUES($1,ST_SetSRID(ST_MakePoint(36.25,33.5),4326)::geography,5,'GPS',now(),now(),1)`,[nurse]);
  const mine=list=>list.find(item=>item.nurseId===nurse);
  try {
  await client.query('BEGIN');
  let found=mine(await collectDispatchCandidates(client,created.id,3000));
  assert.equal(found.classification,'CHEAP_FILTER_REJECTED');
  assert.deepEqual(found.reasons,['NURSE_NOT_VERIFIED']);
  await pool.query(`INSERT INTO request_offers(request_id,nurse_id,wave_no,expires_at,search_generation)
    VALUES($1,$2,1,now()+interval '1 minute','-infinity')`,[created.id,nurse]);
  found=mine(await collectDispatchCandidates(client,created.id,3000));
  assert.equal(found.classification,'ALREADY_OFFERED');
  assert.equal(found.alreadyOffered,true);
  offeredNurse=nurse;
  } finally { release(); }
  await doDispatch(pool);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM request_offers WHERE nurse_id=$1 AND request_id=$2',
    [offeredNurse,created.id])).rows[0].n,1);
});
