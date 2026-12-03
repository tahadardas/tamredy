import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import Redis from 'ioredis';
import {buildPglite} from './helpers/migrated-pglite.mjs';
import {LiveLocationService} from '../dist/live-location/live-location.service.js';
import {LiveLocationReadService} from '../dist/live-location/live-location-read.service.js';
import {GeoIndexService} from '../dist/live-location/geo-index.service.js';
import {LocationPersistenceService} from '../dist/live-location/location-persistence.service.js';
import {LocationValidator} from '../dist/live-location/location-validator.js';
import {OperationalMetricsService} from '../dist/observability/operational-metrics.service.js';
import {checkpointKey,checkpointQueue,gpsDigest} from '../../../packages/backend-policy/location-checkpoint.mjs';
import {isNewerLocation} from '../../../packages/backend-policy/live-location.mjs';

const responseCode=code=>error=>error.getResponse?.().code===code;

test('RC7-004 location ordering requires both captured time and a newer sequence within one session',()=>{
  const base={capturedAt:new Date(1000),sequenceNumber:100,sessionId:randomUUID()};
  for (const sequenceNumber of [1,99,100,101,105]) {
    for (const epoch of [999,1000,1001]) {
      const candidate={...base,capturedAt:new Date(epoch),sequenceNumber};
      assert.equal(isNewerLocation(candidate,base),epoch>1000&&sequenceNumber>100);
      assert.equal(isNewerLocation({...candidate,sessionId:randomUUID()},base),epoch>1000);
    }
  }
});

test('RC7-004 and RC7-005 reject stale cache, honor the fallback flag, and fence a durable sequence across API readers',async t=>{
  const fallback=process.env.LOCATION_POSTGRES_FALLBACK_ENABLED;
  t.after(()=>{
    if (fallback===undefined) delete process.env.LOCATION_POSTGRES_FALLBACK_ENABLED;
    else process.env.LOCATION_POSTGRES_FALLBACK_ENABLED=fallback;
  });
  const {pg,db}=await buildPglite();
  t.after(()=>pg.close());
  const user=(await db.query("INSERT INTO users(phone_e164,role) VALUES($1,'NURSE') RETURNING id",[randomUUID()])).rows[0].id;
  const nurse=(await db.query(`INSERT INTO nurses(user_id,availability_intent,work_status)
    VALUES($1,'AVAILABLE','AVAILABLE') RETURNING id`,[user])).rows[0].id;
  const session=(await db.query("INSERT INTO device_sessions(user_id,device_id,app_kind) VALUES($1,$2,'nurse') RETURNING id",
    [user,randomUUID()])).rows[0].id;
  const at=Date.now()-4000;
  const dto=(sequenceNumber,ms)=>({latitude:33.5,longitude:36.25,accuracyMeters:8,capturedAt:new Date(at+ms).toISOString(),
    sessionId:session,sequenceNumber,locationSource:'GPS'});
  let visible=dto(100,0);
  let redisAvailable=true;
  const geo={
    active:true,
    async current(){
      if (!redisAvailable) throw Error('Redis unavailable');
      const capturedAt=new Date(visible.capturedAt);
      return {...visible,capturedAt,receivedAt:capturedAt,payloadDigest:gpsDigest(visible,capturedAt)};
    },
    async update(){return {code:3};},
    connection:{async hgetall(){
      if (!redisAvailable) throw Error('Redis unavailable');
      const epoch=String(Date.parse(visible.capturedAt));
      return {latitude:'33.5',longitude:'36.25',accuracyMeters:'8',capturedAtEpochMs:epoch,receivedAtEpochMs:epoch,
        sequenceNumber:String(visible.sequenceNumber),sessionId:session,locationSource:'GPS',
        payloadDigest:gpsDigest(visible,new Date(visible.capturedAt))};
    }},
  };
  const writer=new LiveLocationService(geo,new LocationPersistenceService(db),new LocationValidator(),{},new OperationalMetricsService());
  const reader=new LiveLocationReadService(db,geo);
  const replicaReader=new LiveLocationReadService(db,geo);
  const acceptedPoint=dto(105,1000);
  process.env.LOCATION_POSTGRES_FALLBACK_ENABLED='false';
  assert.equal((await reader.getNurseLocation(nurse)).sequenceNumber,100);
  await assert.rejects(writer.ingest(user,session,acceptedPoint),responseCode('LOCATION_CHECKPOINT_CAPACITY_EXCEEDED'));
  assert.equal((await db.query('SELECT count(*)::int AS count FROM nurse_locations WHERE nurse_id=$1',[nurse])).rows[0].count,0);
  redisAvailable=false;
  await assert.rejects(writer.ingest(user,session,acceptedPoint),responseCode('LIVE_LOCATION_UNAVAILABLE'));
  process.env.LOCATION_POSTGRES_FALLBACK_ENABLED='true';
  const accepted=await writer.ingest(user,session,acceptedPoint);
  assert.equal(accepted.checkpointStatus,'PERSISTED');
  assert.equal((await writer.ingest(user,session,acceptedPoint)).replayed,true);
  await assert.rejects(writer.ingest(user,session,{...acceptedPoint,accuracyMeters:9}),{status:409});
  assert.equal((await db.query('SELECT reconciliation_required FROM nurse_locations WHERE nurse_id=$1',[nurse])).rows[0].reconciliation_required,true);
  redisAvailable=true;
  assert.equal((await replicaReader.getNurseLocation(nurse)).sequenceNumber,105);
  assert.equal((await reader.getNurseLocations([nurse,nurse])).get(nurse).sequenceNumber,105);
  process.env.LOCATION_POSTGRES_FALLBACK_ENABLED='false';
  assert.equal(await replicaReader.getNurseLocation(nurse),null);
  process.env.LOCATION_POSTGRES_FALLBACK_ENABLED='true';
  await db.query('UPDATE device_sessions SET revoked_at=now() WHERE id=$1',[session]);
  assert.equal(await replicaReader.getNurseLocation(nurse),null);
  await assert.rejects(writer.ingest(user,session,dto(106,2000)),responseCode('DEVICE_SESSION_MISMATCH'));
});

test('RC7-005 real Redis bounds the queue before changing the location and conditionally acknowledges only the exact pending payload',{
  skip:!process.env.TEST_REDIS_URL && 'Requires isolated Redis',
},async t=>{
  const url=new URL(process.env.TEST_REDIS_URL);
  assert.equal(url.hostname,'127.0.0.1');
  url.pathname='/14';
  const client=new Redis(url.href);

  const saved={enabled:process.env.LIVE_LOCATION_REDIS_ENABLED,url:process.env.REDIS_URL};
  process.env.LIVE_LOCATION_REDIS_ENABLED='true';
  process.env.REDIS_URL=url.href;
  const geo=new GeoIndexService();
  if (geo.connection.status!=='ready') await new Promise(resolve=>geo.connection.once('ready',resolve));
  assert.equal(await client.zcard(checkpointQueue),0);
  const identity=randomUUID();
  const members=Array.from({length:10000},(_,i)=>identity+':'+i);
  const target=randomUUID(),sessionId=randomUUID();
  const keys=['live:location:'+target,checkpointKey(target)];
  t.after(async()=>{
    try {
      for (let offset=0;offset<members.length;offset+=500) await client.zrem(checkpointQueue,...members.slice(offset,offset+500));
      await client.zrem(checkpointQueue,target);
      await client.zrem('live:geo:nurses',target);
      await client.zrem('live:geo:expiry',target);
      await client.del(...keys);
    } finally {
      await Promise.all([geo.onModuleDestroy(),client.quit()]);
      for (const [key,value] of [['LIVE_LOCATION_REDIS_ENABLED',saved.enabled],['REDIS_URL',saved.url]]) {
        if (value===undefined) delete process.env[key];
        else process.env[key]=value;
      }
    }
  });
  const now=new Date();
  for (let offset=0;offset<members.length;offset+=500) {
    await client.zadd(checkpointQueue,...members.slice(offset,offset+500).flatMap(id=>[now.getTime()+30000,id]));
  }
  const point=sequenceNumber=>({latitude:33.5,longitude:36.25,accuracyMeters:8,
    capturedAt:new Date(now.getTime()+sequenceNumber).toISOString(),sessionId,sequenceNumber,locationSource:'GPS'});
  const write=sequenceNumber=>{const dto=point(sequenceNumber);return geo.update(target,dto,new Date(dto.capturedAt),now);};
  assert.equal((await write(1)).code,3);
  assert.equal(await client.exists(...keys),0);
  assert.deepEqual(await client.geopos('live:geo:nurses',target),[null]);
  await client.zrem(checkpointQueue,members[0]);
  const first=await write(1);
  assert.equal(first.code,1);
  assert.equal(await client.zcard(checkpointQueue),10000);
  assert.equal(await client.ttl(checkpointKey(target)),-1);
  const second=await write(2);
  assert.equal(second.code,1);
  assert.equal(await client.zcard(checkpointQueue),10000);
  await geo.acknowledgePersistence(target,first.pending);
  assert.equal(await client.get(checkpointKey(target)),second.pending);
  await geo.acknowledgePersistence(target,second.pending);
  assert.equal(await client.get(checkpointKey(target)),null);
});
