import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { randomBytes,randomUUID } from 'node:crypto';
import { cpus,totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';
import { writeFile } from 'node:fs/promises';

assert.notEqual(process.env.NODE_ENV,'production');
const database = new URL(process.env.DATABASE_URL);
assert.equal(database.hostname,'127.0.0.1');
assert.match(database.pathname,/^\/tamreedy_test_perf_rc6(?:_\w+)?$/);
const redisUrl=process.env.RC6_LOAD_REDIS_URL;
assert.equal(new URL(redisUrl).hostname,'127.0.0.1');
Object.assign(process.env,{NODE_ENV:'test',JWT_SECRET:randomBytes(48).toString('hex'),REDIS_URL:redisUrl,
  REALTIME_ENABLED:'false',PUSH_ENABLED:'false',VOICE_ENABLED:'false',LIVE_LOCATION_REDIS_ENABLED:'true',
  LOCATION_POSTGRES_FALLBACK_ENABLED:'false',OPEN_DISPATCH_ENABLED:'false',ACCOUNTING_CURRENCY_CODE:'SYP_NEW'});
const require = createRequire(new URL('../package.json',import.meta.url));
const {NestFactory}=require('@nestjs/core');
const {ValidationPipe}=require('@nestjs/common');
const pg=require('pg'), jwt=require('jsonwebtoken'), Redis=require('ioredis');
const {mkdir}=await import('node:fs/promises');
await mkdir('deploy/rc6-validation',{recursive:true});
const {AppModule}=await import('../dist/app.module.js');
const {DbService}=await import('../dist/db/db.service.js');
const {OperationalMetricsService}=await import('../dist/observability/operational-metrics.service.js');
const {doDispatch,dispatchInteger}=await import('../../worker/dist/dispatch.js');
const {closeLocationReader}=await import('../../worker/dist/live-location.js');
const {collectDispatchCandidates}=await import('../../worker/dist/dispatch-candidates.js');
const {deliverOutbox,publishRealtimeEvents}=await import('../../worker/dist/outbox.js');
const lanes=dispatchInteger('DISPATCH_CONCURRENCY',2,1,8);
const app=await NestFactory.create(AppModule,{logger:false,abortOnError:false});
app.useGlobalPipes(new ValidationPipe({whitelist:true,forbidNonWhitelisted:true,transform:true,transformOptions:{enableImplicitConversion:true}}));
await app.listen(0,'127.0.0.1');
const base=await app.getUrl();
const pool=new pg.Pool({connectionString:database.href,max:20});
const redis=new Redis(redisUrl);
const apiDb=app.get(DbService);
const subscribed=redis.duplicate();
await subscribed.subscribe('tamreedy:events');
const realtime=[];
subscribed.on('message',(_,data)=>{
  const payload=JSON.parse(data).payload;
  const created=Date.parse(payload?.createdAt??'');
  if (Number.isFinite(created)) realtime.push(Date.now()-created);
});
let peakWait=0,peakRss=0,started=performance.now();
const sampler=setInterval(()=>{peakWait=Math.max(peakWait,apiDb.poolStats().waitingCount);peakRss=Math.max(peakRss,process.memoryUsage().rss);},10);
const errors=[];
function stats(samples) {
  const sorted=[...samples].sort((a,b)=>a-b);
  const get=p=>sorted.length?Number(sorted[Math.ceil(p*sorted.length)-1].toFixed(3)):null;
  return {count:sorted.length,p50Ms:get(.5),p95Ms:get(.95),p99Ms:get(.99)};
}
const results=[];
const tag=randomUUID().replaceAll('-','');
let nextPhone=0;
const point='ST_SetSRID(ST_MakePoint(36.25,33.5),4326)::geography';
async function createPeople(patients,nurses,service) {
  const p=(await pool.query(`WITH patients AS (
    INSERT INTO users(phone_e164,role) SELECT $1||i,'PATIENT' FROM generate_series(1,$2::int) i RETURNING id
   ) INSERT INTO beneficiaries(owner_user_id,display_name,consent_status)
     SELECT id,'مريض تحميل اصطناعي','GRANTED' FROM patients RETURNING id,owner_user_id`,[tag+'-patient-'+nextPhone++,patients])).rows;
  const n=(await pool.query(`WITH usr AS (
     INSERT INTO users(phone_e164,role) SELECT $1||i,'NURSE' FROM generate_series(1,$2::int)i RETURNING id
    ), created AS (
     INSERT INTO nurses(user_id,verified,availability_intent,work_status,last_heartbeat_at)
     SELECT id,true,'AVAILABLE','AVAILABLE',now() FROM usr RETURNING id,user_id
    ), skills AS (
     INSERT INTO nurse_skills(nurse_id,service_id,approved) SELECT id,$3,true FROM created
    ), creds AS (
     INSERT INTO nurse_credentials(nurse_id,license_ref,expires_at,approved)
     SELECT id,'LOAD-'||id,now()+interval '1 year',true FROM created
    ), accounts AS (
     INSERT INTO nurse_financial_currency_accounts(nurse_id,currency_code,financial_model,credit_limit)
     SELECT id,'SYP_NEW','RECEIVABLES',10000 FROM created
    ), sessions AS (
     INSERT INTO device_sessions(user_id,device_id,app_kind) SELECT user_id,'load-'||id,'nurse' FROM created RETURNING id,user_id
    ) SELECT created.id,created.user_id,sessions.id AS session FROM created JOIN sessions USING(user_id)`,
    [tag+'-nurse-'+nextPhone++,nurses,service])).rows;
  return {p,n};
}
function token(user,session) {
  return jwt.sign(session?{dsi:session,sgen:1}:{},process.env.JWT_SECRET,{
    subject:user,issuer:'tamreedy-api',audience:'tamreedy-mobile',expiresIn:'10m'});
}
async function http(samples,label,path,user,session=null,body=null,method=body?'POST':'GET') {
  const time=performance.now();
  const response=await fetch(base+path,{method,headers:{authorization:'Bearer '+token(user,session),'content-type':'application/json',
    'idempotency-key':randomUUID(),'x-forwarded-for':'127.0.0.1'},...(body?{body:JSON.stringify(body)}:{})});
  (samples[label]??=[]).push(performance.now()-time);
  const value=await response.json();
  if (!response.ok) errors.push({label,httpStatus:response.status,code:value.code??value.message});
  return value;
}
const location=(session,sequence)=>({latitude:33.5,longitude:36.25,accuracyMeters:5,capturedAt:new Date().toISOString(),
  sequenceNumber:sequence,sessionId:session,locationSource:'GPS'});
async function level(name,patients,nurses,parallelGps=false) {
  const start=performance.now(), samples={};
  const service=(await pool.query(`INSERT INTO services(code,title_ar,price_amount,currency_code,active,dispatch_approved)
    VALUES($1,'خدمة اختبار أداء',100,'SYP_NEW',true,true) RETURNING id`,[tag+name])).rows[0].id;
  const {p,n}=await createPeople(patients,nurses,service);
  const nurseIds=n.map(row=>row.id);
  await Promise.all(n.map(row=>http(samples,'location','/v1/nurse/me/location',row.user_id,row.session,location(row.session,1),'PUT')));
  const createAndRead=Promise.all(p.map(async row=>{
    await http(samples,'read','/v1/requests/mine',row.owner_user_id);
    return http(samples,'create','/v1/requests',row.owner_user_id,null,{
      latitude:33.5,longitude:36.25,accuracyMeters:5,locationSource:'MANUAL_PIN',addressText:'عنوان اصطناعي',
      beneficiaryId:row.id,items:[{serviceId:service,quantity:1}],nonEmergencyConfirmed:true});
  }));
  const gps=async sequence=>Promise.all(n.map(row=>http(samples,'location','/v1/nurse/me/location',row.user_id,row.session,location(row.session,sequence),'PUT')));
  const gpsDuringCreate=parallelGps?gps(2):Promise.resolve();
  const orders=await createAndRead;
  await gpsDuringCreate;
  const ids=orders.map(row=>row.id).filter(Boolean);
  assert.equal(ids.length,patients);
  const realtimeStart=realtime.length;
  const publish=async()=>{
    while(await deliverOutbox(pool,'realtime',events=>publishRealtimeEvents(pool,redis,events))) {
      // Drain each bounded outbox batch through the normal publisher.
    }
  };
  const dispatch=async()=>{
    for (let offset=0;offset<patients;offset+=lanes) {
      const responses=await Promise.all(Array.from({length:Math.min(lanes,patients-offset)},()=>doDispatch(pool)));
      assert.ok(responses.every(Boolean));
      await publish();
    }
  };
  await Promise.all([dispatch(),parallelGps?gps(3):Promise.resolve()]);
  const delay=(await pool.query(`SELECT count(*)::int AS offers,
    extract(epoch FROM min(o.created_at)-r.created_at)*1000 AS first_ms,
    extract(epoch FROM max(o.created_at)-r.created_at)*1000 AS all_ms
    FROM care_requests r JOIN request_offers o ON o.request_id=r.id WHERE r.id=ANY($1::uuid[]) GROUP BY r.id`,[ids])).rows;
  assert.equal(delay.length,patients);
  assert.ok(delay.every(row=>row.offers===nurses),'An eligible nurse missed the offer');
  const acceptances=n.map(async (row,index)=>{
    const offer=(await pool.query('SELECT id FROM request_offers WHERE request_id=$1 AND nurse_id=$2',[ids[index],row.id])).rows[0];
    assert.ok(offer);
    return http(samples,'accept','/v1/nurse/offers/'+offer.id+'/accept',row.user_id,row.session,{});
  });
  await Promise.all([...acceptances,parallelGps?gps(4):Promise.resolve()]);
  const assigned=(await pool.query(`SELECT count(*)::int n,count(distinct request_id)::int requests
    FROM request_assignments WHERE request_id=ANY($1::uuid[]) AND status='ACTIVE'`,[ids])).rows[0];
  assert.deepEqual(assigned,{n:nurses,requests:nurses});
  const pings=[];
  for(let i=0;i<20;i++){const before=performance.now();await redis.ping();pings.push(performance.now()-before);}
  const count=Object.values(samples).flat().length;
  const seconds=(performance.now()-start)/1000;
  const snapshot={
    name,patients,nurses,http:Object.fromEntries(Object.entries(samples).map(([label,values])=>[label,stats(values)])),
    httpRequests:count,throughputPerSecond:Number((count/seconds).toFixed(2)),
    dispatch:stats(delay.map(row=>Number(row.first_ms))),
    allEligibleOffers:stats(delay.map(row=>Number(row.all_ms))),redisPing:stats(pings),uniqueAssignments:assigned.n,
    realtimeOutbox:stats(realtime.slice(realtimeStart)),dispatchConcurrency:lanes,
  };
  const holds=await pool.query(`SELECT count(*)::int AS count, count(DISTINCT assignment_id)::int AS distinct
    FROM financial_reservations WHERE reference_id=ANY($1::text[]) AND status='HELD'`,[ids]);
  assert.deepEqual(holds.rows[0],{count:nurses,distinct:nurses});
  results.push(snapshot);
  // Leave synthetic records intact while excluding completed scenarios from subsequent dispatch loops.
  await pool.query(`UPDATE dispatch_jobs SET next_run_at='infinity' WHERE request_id=ANY($1::uuid[])`,[ids]);
  await pool.query("UPDATE nurses SET availability_intent='OFFLINE' WHERE id=ANY($1::uuid[])",[nurseIds]);
  return ids[0];
}
try {
  const postgres=(await pool.query('SELECT version()')).rows[0].version;
  const redisVersion=(await redis.info('server')).match(/redis_version:([^\r\n]+)/)?.[1];
  const warm = await pool.connect(); try { await collectDispatchCandidates(warm,randomUUID(),3000); } finally { warm.release(); }
  await new Promise(resolve=>setTimeout(resolve,150));
  await redis.ping();
  await level('A',10,10);
  await level('B',50,30);
  const sample=await level('D',50,30,true);
  const client=await pool.connect();
  let plan;
  try {
    const original=client.query.bind(client);
    const reporter={query(sql,params){
      if(sql.includes('reputation AS MATERIALIZED')){
        return original('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+sql,params).then(r=>{
          plan=r.rows[0]['QUERY PLAN'][0];return {rows:[]};
        });
      }
      return original(sql,params);
    }};
    await collectDispatchCandidates(reporter,sample,3000);
  } finally {client.release();}
  assert.ok(plan);
  await writeFile('deploy/rc6-validation/dispatch-query-plan.json',JSON.stringify(plan,null,2)+'\n');
  const audit=await pool.query('SELECT count(*)::int n FROM financial_unbalanced_transactions');
  assert.equal(audit.rows[0].n,0);
  const queued=(await pool.query(`SELECT count(*)::int AS count,max(extract(epoch FROM now()-created_at)) AS oldest_seconds
    FROM outbox_events WHERE realtime_published_at IS NULL`)).rows[0];
  const report={sourceCommit:process.env.RC6_SOURCE,scope:'Loopback synthetic API, Redis GEO and PostGIS; actual worker dispatch and assignment; direct results only.',
    environment:{node:process.version,postgres,redis:redisVersion,cpu:cpus()[0]?.model,logicalCpus:cpus().length,ramBytes:totalmem()},
    levels:results,httpErrorCount:errors.length,httpErrors:errors,poolWaitPeak:peakWait,peakRssBytes:peakRss,
    unexpected429:errors.filter(item=>item.httpStatus===429).length,
    histograms:app.get(OperationalMetricsService).render().split('\n').filter(line=>line.includes('_milliseconds')),
    hostAppCpuMicroseconds:process.cpuUsage(),durationMs:performance.now()-started,
    expectedOutboxQueueWithRealtimeDeliveryOff:queued,explain:{planningMs:plan['Planning Time'],executionMs:plan['Execution Time']}};
  const gates={accept:300,create:500,read:300};
  const breaches=results.flatMap(level=>Object.entries(gates).flatMap(([name,limit])=>{
    const observed=level.http[name]?.p95Ms;
    return observed==null || observed>=limit?[{scenario:level.name,metric:name,observed,limit}]:[];
  }));
  const outcome={...report,poolMax:apiDb.poolStats().max,thresholdBreaches:breaches,
    status:errors.length || breaches.length?'FAILED':'PASS'};
  await writeFile('deploy/rc6-validation/load-rc6.json',JSON.stringify(outcome,null,2)+'\n');
  console.log(JSON.stringify(outcome));
  assert.equal(errors.length,0);
  assert.deepEqual(breaches,[]);
} catch(error) {
  if (results.length!==3) {
    await writeFile('deploy/rc6-validation/load-rc6.json',JSON.stringify({
      sourceCommit:process.env.RC6_SOURCE,poolMax:apiDb.poolStats().max,status:'FAILED',
      stage:'workload-invariant',message:error instanceof Error?error.message:'Unknown error',
      levels:results,httpErrors:errors,unexpected429:errors.filter(item=>item.httpStatus===429).length,
    },null,2)+'\n');
  }
  throw error;
} finally {
  clearInterval(sampler);
  await closeLocationReader();
  await subscribed.quit();
  await redis.quit();
  await pool.end();
  await app.close();
}
