import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import Redis from 'ioredis';
import { LiveLocationReadService } from '../dist/live-location/live-location-read.service.js';
import { publishRealtimeEvents } from '../../worker/dist/outbox.js';

const redisUrl = process.env.TEST_REDIS_URL;
test('Redis Pub/Sub reaches both API subscribers and location honors configured SQL fallback', {
  skip: !redisUrl && 'Requires an isolated Redis instance',
}, async t => {
  const url = new URL(redisUrl);
  assert.ok(['127.0.0.1','localhost','[::1]'].includes(url.hostname));
  assert.notEqual(redisUrl,process.env.REDIS_URL);
  const previous = process.env.LOCATION_POSTGRES_FALLBACK_ENABLED;
  t.after(() => {
    if (previous === undefined) delete process.env.LOCATION_POSTGRES_FALLBACK_ENABLED;
    else process.env.LOCATION_POSTGRES_FALLBACK_ENABLED = previous;
  });
  const publisher = new Redis(redisUrl);
  const left = new Redis(redisUrl), right = new Redis(redisUrl);
  const nurseId = randomUUID(), session = randomUUID();
  const key = 'live:location:'+nurseId;
  t.after(async () => {
    await publisher.del(key);
    await Promise.all([publisher.quit(),left.quit(),right.quit()]);
  });
  await Promise.all([left.subscribe('tamreedy:events'),right.subscribe('tamreedy:events')]);
  const eventId = randomUUID();
  const received = [left,right].map(client => new Promise(resolve => client.once('message',(_channel,message) => resolve(JSON.parse(message)))));
  await publishRealtimeEvents({query(){throw new Error('unexpected database lookup');}},publisher,[{
    id:'1',event_type:'offer.created',payload:{eventId,recipientUserId:nurseId,recipientRole:'NURSE',targetApp:'NURSE_APP'},
  }]);
  const messages = await Promise.race([
    Promise.all(received),
    new Promise((_,reject) => { const timer=setTimeout(() => reject(new Error('Missing Redis event')),2000);timer.unref(); }),
  ]);
  assert.deepEqual(messages.map(message => message.eventId),[eventId,eventId]);

  const now = Date.now();
  await publisher.hset(key,{latitude:'33.5',longitude:'36.25',accuracyMeters:'9',sequenceNumber:'1',
    capturedAtEpochMs:String(now),receivedAtEpochMs:String(now),sessionId:session});
  let sqlReads = 0;
  const db = {async query(_sql,[_nurses,sessions]) {
    sqlReads++;
    return {rows:[{nurse_id:nurseId,position:1,latitude:33.5,longitude:36.25,accuracy_m:10,
      received_at:new Date(now),captured_at:new Date(now-1000),sequence_number:0,session_id:session,
      durable_session_valid:true,cached_session_valid:sessions[0]===session}]};
  }};
  const geo = {active:true,connection:publisher};
  const reader = new LiveLocationReadService(db,geo);
  assert.equal((await reader.getNurseLocation(nurseId,undefined,session)).source,'redis');
  assert.equal(await reader.getNurseLocation(nurseId,undefined,randomUUID()),null);
  assert.equal(sqlReads,2);
  geo.connection = null;
  process.env.LOCATION_POSTGRES_FALLBACK_ENABLED = 'false';
  await assert.rejects(reader.getNurseLocation(nurseId),err => err.getResponse().code === 'LIVE_LOCATION_UNAVAILABLE');
  assert.equal(sqlReads,2);
  process.env.LOCATION_POSTGRES_FALLBACK_ENABLED = 'true';
  assert.equal((await reader.getNurseLocation(nurseId)).source,'postgres');
  assert.equal(sqlReads,3);
});
