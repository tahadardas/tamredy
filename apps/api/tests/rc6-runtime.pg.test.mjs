import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {isBrokenDatabaseConnection} from '../dist/db/db.service.js';
import {LiveLocationService} from '../dist/live-location/live-location.service.js';
import {LocationValidator} from '../dist/live-location/location-validator.js';
import {OperationalMetricsService} from '../dist/observability/operational-metrics.service.js';
import {gpsDigest} from '../../../packages/backend-policy/location-checkpoint.mjs';

test('RC6 database connection classification preserves ordinary PostgreSQL errors',()=>{
  for (const code of ['23505','23503','23514','23P01','40001','40P01']) {
    assert.equal(isBrokenDatabaseConnection(Object.assign(new Error('statement'),{code})),false);
  }
  for (const code of ['08006','57P01','ECONNRESET','EPIPE']) {
    assert.equal(isBrokenDatabaseConnection(Object.assign(new Error('connection'),{code})),true);
  }
});

test('RC6 keeps accepted GPS when checkpoint scheduling fails and replays identical evidence',async()=>{
  const dto={latitude:33.5,longitude:36.25,accuracyMeters:5,sessionId:randomUUID(),
    sequenceNumber:1,capturedAt:new Date().toISOString(),locationSource:'GPS'};
  let previous;
  const geo={
    active:true,
    async current(){return previous??null;},
    async update(_nurse,point,capturedAt,receivedAt) {
      const digest=gpsDigest(point,capturedAt);
      if (previous) return {code:digest===previous.payloadDigest?2:0,receivedAt:previous.receivedAt,checkpointQueued:true};
      previous={...point,payloadDigest:digest,capturedAt,receivedAt};
      return {code:1,receivedAt};
    },
    async claimPersistenceWindow(){throw Error('Redis offline after commit');},
  };
  const persistence={async context(){return {nurseId:randomUUID(),hasPatientTracking:false};},
    async withAuthority(_nurse,_session,work){return work({});},
    async current(){return {latitude:dto.latitude,longitude:dto.longitude,sessionId:dto.sessionId,
      sequenceNumber:0,capturedAt:new Date(Date.parse(dto.capturedAt)-1000)};},
    async recordAccepted(){},async persist(){throw Error('unexpected checkpoint');}};
  const metrics=new OperationalMetricsService();
  const location=new LiveLocationService(geo,persistence,new LocationValidator(),{},metrics);
  const accepted=await location.ingest('nurse',dto.sessionId,dto);
  assert.equal(accepted.checkpointStatus,'DEFERRED');
  const replay=await location.ingest('nurse',dto.sessionId,dto);
  assert.equal(replay.replayed,true);
  assert.equal(replay.receivedAt,accepted.receivedAt);
  await assert.rejects(location.ingest('nurse',dto.sessionId,{...dto,latitude:33.51}),{status:409});
  assert.match(metrics.render(),/location_checkpoint_claim_failed_total 1/);
});

test('RC6 partitions financial history by assignment and protects the single live hold',{
  skip:!process.env.TEST_DATABASE_URL,
},async t=>{
  const url=new URL(process.env.TEST_DATABASE_URL);
  assert.equal(url.hostname,'127.0.0.1');
  assert.match(url.pathname,/^\/tamreedy_test_/);
  const pool=new pg.Pool({connectionString:url.href});
  const client=await pool.connect();
  t.after(async()=>{await client.query('ROLLBACK');client.release();await pool.end();});
  await client.query('BEGIN');
  const keys=(await client.query(`WITH u AS (
    INSERT INTO users(phone_e164,role) VALUES($1,'NURSE') RETURNING id
  ), patient AS (
    INSERT INTO users(phone_e164,role) VALUES($2,'PATIENT') RETURNING id
  ), n AS (
    INSERT INTO nurses(user_id) SELECT id FROM u RETURNING id
  ), b AS (
    INSERT INTO beneficiaries(owner_user_id,display_name,consent_status)
      SELECT id,'مستفيد اصطناعي','GRANTED' FROM patient RETURNING id,owner_user_id
  ), cr AS (
    INSERT INTO care_requests(requester_user_id,beneficiary_id,service_id,location,location_source,address_text,
      price_amount,currency_code,commission_bps)
    SELECT b.owner_user_id,b.id,(SELECT id FROM services LIMIT 1),
      ST_SetSRID(ST_MakePoint(36.2,33.5),4326)::geography,'MANUAL_PIN','دمشق',100,'SYP_NEW',0 FROM b RETURNING id
  ), accounts AS (
    INSERT INTO nurse_financial_currency_accounts(nurse_id,currency_code,financial_model,credit_limit)
      SELECT id,'SYP_NEW','RECEIVABLES',100 FROM n RETURNING id,nurse_id
  )
  SELECT cr.id AS request,accounts.id AS account,accounts.nurse_id FROM cr,accounts`,[randomUUID(),randomUUID()])).rows[0];
  const {FinancialReservationsService}=await import('../dist/wallet/financial-reservations.service.js');
  const reservations=new FinancialReservationsService();
  const assignee=async()=>(await client.query(`INSERT INTO request_assignments(request_id,nurse_id,status)
    VALUES($1,$2,'ACTIVE') RETURNING id`,[keys.request,keys.nurse_id])).rows[0].id;
  const input=assignmentId=>({requestId:keys.request,assignmentId,nurseId:keys.nurse_id,
    currencyAccountId:keys.account,currencyCode:'SYP_NEW',amount:0n,creditAmount:0n,prepaidAmount:0n});
  const first=await assignee();
  const hold1=await reservations.holdForAssignment(client,input(first));
  await client.query("UPDATE request_assignments SET status='RELEASED',released_at=now() WHERE id=$1",[first]);
  await reservations.releaseForRequest(client,keys.request,'ADMIN_RESOLUTION',undefined,first);
  const second=await assignee();
  const hold2=await reservations.holdForAssignment(client,input(second));
  assert.notEqual(hold1,hold2);
  assert.equal((await client.query("SELECT status FROM financial_reservations WHERE id=$1",[hold1])).rows[0].status,'RELEASED');
  assert.equal((await client.query("SELECT status FROM financial_reservations WHERE id=$1",[hold2])).rows[0].status,'HELD');
});

test('RC6 offer paging keeps a single committed-set revision for 45 offers',{
  skip:!process.env.TEST_DATABASE_URL,
},async t=>{
  const url=new URL(process.env.TEST_DATABASE_URL);
  assert.equal(url.hostname,'127.0.0.1');
  assert.match(url.pathname,/^\/tamreedy_test_/);
  const pool=new pg.Pool({connectionString:url.href});
  const client=await pool.connect();
  t.after(async()=>{await client.query('ROLLBACK');client.release();await pool.end();});
  await client.query('BEGIN');
  const r=await client.query(`WITH auth AS (
    INSERT INTO users(phone_e164,role) VALUES($1,'NURSE'),($2,'PATIENT') RETURNING id,role
  ), n AS (
    INSERT INTO nurses(user_id) SELECT id FROM auth WHERE role='NURSE' RETURNING id,user_id
  ), b AS (
    INSERT INTO beneficiaries(owner_user_id,display_name,consent_status)
      SELECT id,'مستفيد اصطناعي','GRANTED' FROM auth WHERE role='PATIENT' RETURNING id,owner_user_id
  ), orders AS (
    INSERT INTO care_requests(requester_user_id,beneficiary_id,service_id,location,location_source,address_text,
      price_amount,currency_code,commission_bps)
    SELECT b.owner_user_id,b.id,(SELECT id FROM services LIMIT 1),
      ST_SetSRID(ST_MakePoint(36.2,33.5),4326)::geography,'MANUAL_PIN','دمشق',100,'SYP_NEW',0
    FROM b CROSS JOIN generate_series(1,45) RETURNING id
  ), created AS (
    INSERT INTO request_offers(request_id,nurse_id,wave_no,expires_at)
      SELECT orders.id,n.id,1,now()+interval '60 seconds' FROM orders,n RETURNING id
  )
  SELECT n.user_id,(SELECT count(*)::integer FROM created) AS offers FROM n`,[randomUUID(),randomUUID()]);
  assert.equal(r.rows[0].offers,45);
  const {DispatchService}=await import('../dist/dispatch/dispatch.service.js');
  const dispatch=new DispatchService(client);
  const user=r.rows[0].user_id;
  const first=await dispatch.offerPage(user,null);
  assert.equal(first.items.length,20);
  assert.equal(first.hasMore,true);
  const second=await dispatch.offerPage(user,first.nextCursor,first.snapshotId);
  const third=await dispatch.offerPage(user,second.nextCursor,second.snapshotId);
  assert.equal(third.complete,true);
  assert.equal(third.items.length,5);
  assert.equal(third.snapshotId,first.snapshotId);
  const all=[...first.items,...second.items,...third.items];
  assert.equal(new Set(all.map(row=>row.id)).size,45);
  assert.ok(all.every(row=>!('patient_lat' in row)&&!('patient_lng' in row)));
  await client.query("UPDATE request_offers SET status='CLOSED' WHERE id=$1",[all[0].id]);
  await assert.rejects(dispatch.offerPage(user,first.nextCursor,first.snapshotId),{status:409});
});
