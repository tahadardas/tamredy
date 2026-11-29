import {TrackingAuthorizationService} from '../dist/live-location/tracking-authorization.service.js';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import Redis from 'ioredis';
import { AppModule } from '../dist/app.module.js';
import {LiveGateway} from '../dist/realtime/live.gateway.js';
import { RateLimitPolicyService } from '../dist/rate-limit/rate-limit-policy.service.js';

const database=process.env.TEST_DATABASE_URL;
const redisUrl=process.env.TEST_REDIS_URL;
const options={skip:!database || !redisUrl,timeout:45_000};

async function socketAt(base,token) {
  const ws=new WebSocket(base.replace(/^http/,'ws')+'/socket.io/?EIO=4&transport=websocket');
  const waiters=new Map();
  ws.addEventListener('message',({data})=>{
    const packet=String(data);
    if (packet.startsWith('0')) ws.send('40/live,'+JSON.stringify({token,appType:'NURSE_APP'}));
    else if (packet==='2') ws.send('3');
    else if (packet.startsWith('42/live,')) {
      const [type,payload]=JSON.parse(packet.slice(8));
      waiters.get(type)?.(payload);
    }
  });
  const next=(name)=>new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{waiters.delete(name);reject(new Error('Socket event timeout: '+name));},3000);
    waiters.set(name,payload=>{clearTimeout(timer);waiters.delete(name);resolve(payload);});
  });
  await next('connected');
  return {ws,next};
}

test('RC5 authenticated HTTP and GPS quotas span two API replicas and socket sessions',options,async t=>{
  for (const endpoint of [database,redisUrl]) assert.equal(new URL(endpoint).hostname,'127.0.0.1');
  assert.match(new URL(database).pathname,/^\/tamreedy_test_/);
  assert.notEqual(process.env.NODE_ENV,'production');
  Object.assign(process.env,{JWT_SECRET:randomBytes(32).toString('hex'),DATABASE_URL:database,REDIS_URL:redisUrl,
    NODE_ENV:'test',REALTIME_ENABLED:'true',PUSH_ENABLED:'false',VOICE_ENABLED:'false',
    LIVE_LOCATION_REDIS_ENABLED:'true',LOCATION_POSTGRES_FALLBACK_ENABLED:'false',RATE_LIMIT_LOCATION_UPDATE:'3',
    RATE_LIMIT_NORMAL_READ:'3'});
  const db=new pg.Pool({connectionString:database});
  t.after(()=>db.end());
  const redis=new Redis(redisUrl);
  t.after(()=>redis.disconnect());
  const tag=randomUUID();
  const users=(await db.query(`INSERT INTO users(phone_e164,role) SELECT $1||i,'PATIENT'
    FROM generate_series(1,100) i RETURNING id`,[tag])).rows;
  const nurse=(await db.query(`WITH u AS (
    INSERT INTO users(phone_e164,role) VALUES($1,'NURSE') RETURNING id
  ), n AS (
    INSERT INTO nurses(user_id,availability_intent,work_status) SELECT id,'AVAILABLE','AVAILABLE' FROM u
  ) INSERT INTO device_sessions(user_id,device_id,app_kind) SELECT u.id,$1,'nurse' FROM u
  RETURNING id,user_id`,[randomUUID()])).rows[0];
  const apps=[];
  t.after(async()=>{for (const app of apps) await app.close();});
  async function start() {
    const app=await NestFactory.create(AppModule,{logger:false,abortOnError:false});
    apps.push(app);
    app.useGlobalPipes(new ValidationPipe({whitelist:true,forbidNonWhitelisted:true,transform:true}));
    await app.listen(0,'127.0.0.1');
    return app.getUrl();
  }
  const [one,two]=await Promise.all([start(),start()]);
  async function redisReady(app) {
    const probe=randomUUID();
    for (let attempt=0;attempt<30;attempt++) {
      try {
        await app.get(RateLimitPolicyService).enforce('AUTH_LOGIN',probe,'account');
        return;
      } catch (error) {
        if (error.getStatus()!==503) throw error;
        await new Promise(resolve=>setTimeout(resolve,25));
      }
    }
    assert.fail('Redis rate limit never became ready');
  }
  await Promise.all(apps.map(redisReady));
  const token=(id,session)=>jwt.sign(session?{dsi:session,sgen:1}:{},process.env.JWT_SECRET,{
    subject:id,issuer:'tamreedy-api',audience:'tamreedy-mobile',expiresIn:'5m'});
  const http=(base,path,bearer,method='GET',body)=>fetch(base+path,{method,headers:{
    authorization:'Bearer '+bearer,'content-type':'application/json'},
    ...(body?{body:JSON.stringify(body)}:{})});
  const mine='/v1/requests/mine';
  const readings=await Promise.all(users.map(({id},index)=>http(index%2?one:two,mine,token(id))));
  await Promise.all(readings.map(response=>response.arrayBuffer()));
  assert.equal(readings.filter(r=>r.status===200).length,100);
  const same=token(users[0].id);
  for (const base of [one,two]) {
    const response=await http(base,mine,same);
    assert.equal(response.status,200);
    await response.arrayBuffer();
  }
  const limited=await http(two,mine,same);
  assert.equal(limited.status,429);
  assert.equal((await limited.json()).code,'RATE_LIMIT_EXCEEDED');
  assert.ok(Number(limited.headers.get('Retry-After'))>0);

  const nurseToken=token(nurse.user_id,nurse.id);
  const first=await socketAt(one,nurseToken); const second=await socketAt(two,nurseToken);
  t.after(()=>{first.ws.close();second.ws.close();});
  const eventId=randomUUID();
  const received=second.next('notification.created');
  const started=performance.now();
  const origin=await Promise.all(apps.map(app=>app.getUrl()));
  await apps[origin.indexOf(one)].get(LiveGateway).sendToUser(nurse.user_id,'notification.created',{eventId});
  const privateEvent=await received;
  assert.equal(privateEvent.eventId,eventId);
  assert.equal(privateEvent.recipientUserId,nurse.user_id);
  const propagationMs=performance.now()-started;
  assert.ok(propagationMs<1000,`Replica propagation: ${propagationMs} ms`);
  t.diagnostic(`RC5 Redis replica propagation: ${propagationMs.toFixed(1)} ms`);

  const gpsEpoch=Date.now()-1000;
  const gps=sequence=>({latitude:33.5,longitude:36.25,accuracyMeters:5,capturedAt:new Date(gpsEpoch+100*sequence).toISOString(),
    sequenceNumber:sequence,sessionId:nurse.id,locationSource:'GPS'});
  const location='/v1/nurse/me/location';
  const firstHttp=await http(one,location,nurseToken,'PUT',gps(1));
  assert.equal(firstHttp.status,200,await firstHttp.text());
  const send=async (socket,sequence,ack)=>{
    const incoming=Promise.race([
      socket.next('location.ack').then(payload=>['location.ack',payload]),
      socket.next('location.rejected').then(payload=>['location.rejected',payload]),
      socket.next('exception').then(payload=>['exception',payload]),
    ]);
    socket.ws.send('42/live,'+JSON.stringify(['location.update',gps(sequence)]));
    const [observed,payload]=await incoming;
    assert.equal(observed,ack,JSON.stringify(payload));
    return payload;
  };
  assert.equal((await send(first,2,'location.ack')).sequenceNumber,2);
  assert.equal((await send(second,3,'location.ack')).sequenceNumber,3);
  const blocked=await http(two,location,nurseToken,'PUT',gps(4));
  assert.equal(blocked.status,429,await blocked.clone().text());
  assert.ok(Number(blocked.headers.get('Retry-After'))>0);
  await blocked.arrayBuffer();
  assert.equal((await send(second,4,'location.rejected')).code,'LOCATION_RATE_LIMITED');
  const total=(await redis.hgetall('live:location:'+(await db.query('SELECT id FROM nurses WHERE user_id=$1',[nurse.user_id])).rows[0].id));
  assert.equal(total.sequenceNumber,'3');
});

test('RC5 financial positions separate outstanding dues, held credit and prepaid models',{
  skip:!database,
},async t=>{
  const db=new pg.Pool({connectionString:database});
  t.after(()=>db.end());
  assert.equal(new URL(database).hostname,'127.0.0.1');
  assert.match(new URL(database).pathname,/^\/tamreedy_test_/);
  const inspect=async (model,balance,heldPrepaid,heldCredit,limit,net,uncovered)=>(await db.query(
    'SELECT * FROM nurse_financial_position_policy($1,$2,$3,$4,$5,$6,$7,false,false)',
    [model,balance,heldPrepaid,heldCredit,limit,net,uncovered])).rows[0];
  const zero=await inspect('RECEIVABLES',0,0,0,0,0,0);
  assert.equal(Number(zero.available_credit),0);
  assert.equal(zero.blocked,false);
  assert.ok((await inspect('RECEIVABLES',0,0,1,0,0,0)).reason_codes.includes('CREDIT_LIMIT_EXCEEDED'));
  const prepaid=await inspect('PREPAID',40,10,0,100,50,0);
  assert.equal(Number(prepaid.available_prepaid),30);
  assert.equal(Number(prepaid.outstanding_dues),50);
  assert.equal(Number(prepaid.available_credit),0);
  assert.equal(prepaid.blocked,false);
  const hybrid=await inspect('HYBRID',40,10,30,100,-50,0);
  assert.equal(Number(hybrid.available_credit),70);
  assert.equal(Number(hybrid.outstanding_dues),0);
  assert.ok((await inspect('PREPAID',40,10,0,0,0,1)).reason_codes.includes('UNCOVERED_COMMISSION'));
});

test('RC5 live patient tracking enforces the request accuracy and freshness policy',async()=>{
  const track=new TrackingAuthorizationService({async query(){return {rows:[{
    request_id:'r',assignment_id:'a',patient_user_id:'p',max_age:30,max_accuracy:20,
  }]};}});
  const point={latitude:33.5,longitude:36.25,accuracyMeters:15,capturedAt:new Date(),recordedAt:new Date()};
  assert.deepEqual(await track.recipient('n',point),{requestId:'r',assignmentId:'a',patientUserId:'p'});
  assert.equal(await track.recipient('n',{...point,accuracyMeters:25}),null);
  assert.equal(await track.recipient('n',{...point,capturedAt:new Date(Date.now()-40_000)}),null);
});
