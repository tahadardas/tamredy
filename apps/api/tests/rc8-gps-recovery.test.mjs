import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import Redis from 'ioredis';
import {buildPglite} from './helpers/migrated-pglite.mjs';
import {readLiveLocations,sameAcceptedLocation,decodeAcceptedLocation} from '../../../packages/backend-policy/live-location.mjs';
import {checkpointKey,checkpointQueue} from '../../../packages/backend-policy/location-checkpoint.mjs';
import {flushLocationCheckpoints} from '../../worker/dist/location-checkpoints.js';
import {reconcileLocationFences} from '../../worker/dist/location-reconciliation.js';

async function fixture(t) {
  const {db,pg}=await buildPglite();
  t.after(()=>pg.close());
  const user=(await db.query("INSERT INTO users(phone_e164,role) VALUES($1,'NURSE') RETURNING id",[randomUUID()])).rows[0].id;
  const nurse=(await db.query("INSERT INTO nurses(user_id) VALUES($1) RETURNING id",[user])).rows[0].id;
  const insertSession=async()=>(await db.query(
    "INSERT INTO device_sessions(user_id,device_id,app_kind) VALUES($1,$2,'nurse') RETURNING id",[user,randomUUID()],
  )).rows[0].id;
  const old=await insertSession(), session=await insertSession();
  const received=new Date(Date.now()-10000), captured=new Date(received-500);
  await db.query(`INSERT INTO nurse_locations(nurse_id,location,accuracy_m,captured_at,received_at,
    sequence_number,session_id,location_source,payload_digest,accepted_session_id,accepted_sequence_number,
    accepted_captured_at,accepted_received_at,accepted_payload_digest,accepted_latitude,accepted_longitude,
    accepted_accuracy_m,accepted_location_source)
    VALUES($1,36.1,14,$2,$2,100,$3,'GPS',$4,$5,105,$6,$7,$8,33.5,36.25,8,'GPS')`,
  [nurse,new Date(captured-1000),old,'1'.repeat(64),session,captured,received,'2'.repeat(64)]);
  const pool={query:db.query,async connect(){return {query:db.query,release(){}};}};
  return {db,nurse,old,session,captured,received,pool};
}

test('accepted GPS is canonical with a missing or mismatched cache and its own session',async t=>{
  const {db,nurse,old,session,captured,received}=await fixture(t);
  await db.query('UPDATE device_sessions SET revoked_at=now() WHERE id=$1',[old]);
  let cached={latitude:'33.5',longitude:'36.25',accuracyMeters:'8',capturedAtEpochMs:String(captured.getTime()),
    receivedAtEpochMs:String(received.getTime()),sessionId:session,sequenceNumber:'105',locationSource:'GPS',
    payloadDigest:'2'.repeat(64),ingestionVersion:'2'};
  const read=async allowPostgresFallback=>(await readLiveLocations({nurseIds:[nurse],
    redis:{async hgetall(){return cached;}},db,redisEnabled:true,allowPostgresFallback})).get(nurse);
  assert.equal((await read(false)).source,'redis');
  assert.equal(sameAcceptedLocation(await read(false),decodeAcceptedLocation((await db.query(
    'SELECT * FROM nurse_locations WHERE nurse_id=$1',[nurse],
  )).rows[0])),true);
  cached.longitude='36.875';
  assert.equal(await read(false),undefined);
  assert.equal((await read(true)).longitude,36.25);
  cached={};
  assert.equal((await read(true)).sequenceNumber,105);
  await db.query('UPDATE device_sessions SET revoked_at=now() WHERE id=$1',[session]);
  assert.equal(await read(true),undefined);
});

test('missing GPS hash, GEO, and due checkpoint recover from the last committed fix', {
  skip:!process.env.TEST_REDIS_URL&&'Requires isolated Redis',
},async t=>{
  const {db,nurse,session,captured,received,pool}=await fixture(t);
  const url=new URL(process.env.TEST_REDIS_URL);
  assert.equal(url.hostname,'127.0.0.1');
  url.pathname='/13';
  const redis=new Redis(url.href);
  const key=`live:location:${nurse}`;
  t.after(async()=>{
    await redis.del(key,checkpointKey(nurse));
    await redis.zrem(checkpointQueue,nurse);
    await redis.zrem('live:geo:nurses',nurse);
    await redis.zrem('live:geo:expiry',nurse);
    await redis.quit();
  });
  const assertRestored=async()=>{
    assert.equal(await redis.hget(key,'sequenceNumber'),'105');
    assert.equal(await redis.hget(key,'sessionId'),session);
    const [position]=await redis.geopos('live:geo:nurses',nurse);
    assert.ok(Math.abs(Number(position?.[0])-36.25)<0.00001);
    assert.ok(Math.abs(Number(position?.[1])-33.5)<0.00001);
    assert.ok(await redis.pttl(key)<=received.getTime()+150000-Date.now()+100);
  };
  await reconcileLocationFences(pool,redis);
  await assertRestored();
  await redis.zrem('live:geo:nurses',nurse);
  await reconcileLocationFences(pool,redis);
  await assertRestored();

  await redis.geoadd('live:geo:nurses',35.9,33.2,nurse);
  await reconcileLocationFences(pool,redis);
  await assertRestored();

  await redis.zadd(checkpointQueue,Date.now()-1,nurse);
  assert.equal(await redis.get(checkpointKey(nurse)),null);
  await flushLocationCheckpoints(pool,redis);
  assert.equal(await redis.zscore(checkpointQueue,nurse),null);
  const checkpoint=(await db.query('SELECT sequence_number,session_id,captured_at FROM nurse_locations WHERE nurse_id=$1',[nurse])).rows[0];
  assert.equal(checkpoint.sequence_number,105);
  assert.equal(checkpoint.session_id,session);
  assert.equal(new Date(checkpoint.captured_at).getTime(),captured.getTime());

  await redis.hset(key,'sequenceNumber','106','capturedAtEpochMs',captured.getTime()+1,'payloadDigest','3'.repeat(64));
  await reconcileLocationFences(pool,redis);
  assert.equal(await redis.hget(key,'sequenceNumber'),'106');
  await redis.del(key);
  await db.query("UPDATE nurse_locations SET accepted_received_at=now()-interval '10 minutes' WHERE nurse_id=$1",[nurse]);
  await reconcileLocationFences(pool,redis);
  assert.equal(await redis.exists(key),0);
});
