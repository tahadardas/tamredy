import assert from 'node:assert/strict';
import {generateKeyPairSync, randomBytes, randomUUID} from 'node:crypto';
import {execFileSync,spawn} from 'node:child_process';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {cpus,platform,totalmem} from 'node:os';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {evaluate,inBatches,openLiveSocket,stats,until} from './rc7-load-metrics.mjs';

export async function runMixedLoad({release='rc7',runScenarios,evaluateScenarios}={}) {
  const releaseNumber=release.toUpperCase();
  const certifiedSource=process.env[releaseNumber+'_SOURCE'];
  assert.match(certifiedSource??'',/^[a-f0-9]{40}$/,'Specify the exact source SHA');
  assert.equal(process.env.NODE_ENV,'test','This program requires an isolated test process');
  const database=new URL(process.env.DATABASE_URL);
  const redisEndpoint=new URL(process.env[releaseNumber+'_LOAD_REDIS_URL']);
  assert.equal(database.hostname,'127.0.0.1');
  assert.match(database.pathname,new RegExp('^/tamreedy_test_perf_'+release+'(?:_\\w+)?$'));
  assert.equal(redisEndpoint.hostname,'127.0.0.1');
  assert.equal(redisEndpoint.protocol,'redis:');

  const {NestFactory}=await import('@nestjs/core');
  const {ValidationPipe}=await import('@nestjs/common');
  const {default:pg}=await import('pg');
  const {default:Redis}=await import('ioredis');
  const {default:jwt}=await import('jsonwebtoken');
  const certified=release!=='rc7';
  if (certified) assert.equal(execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),certifiedSource);
  const outDir='deploy/'+release+'-validation';
  const storage=await mkdtemp(join(tmpdir(),'tamreedy-'+release+'-load-'));
  const jwtSecret=randomBytes(48).toString('hex');
  const workers=[];
  const apps=[];
  const sockets=[];
  const socketsReport={connections:[],connected:0,peak:0,protocolErrors:0,crossAccountViolations:0,
    duplicateDeliveries:0,unexpectedDisconnects:0};
  const httpErrors=[];
  const scenarios=[];
  const testProvider={kind:'Synthetic FCM HTTP responses in worker process; no Firebase device delivery was exercised',
    expected:1500,observed:0};
  const fixtures={patients:50,nurses:30,sockets:500};
  // RC9 ships four dispatch lanes per worker inside the unchanged pool budget; earlier releases measured two.
  const pools={apiMax:20,workerMax:10,observerMax:4,apiReplicas:2,workers:2,
    dispatchLanesPerWorker:release==='rc7'||release==='rc8'?2:4};
  let stage='startup';
  let failure=null;
  let measurement;
  const topology={platform:platform(),node:process.version,cpu:cpus()[0]?.model??null,
    resourceProfile:process.env[releaseNumber+'_RESOURCE_PROFILE']??'Local host; no service limits declared',
    logicalCpus:cpus().length,ramBytes:totalmem(),pools};
  const observer=new pg.Pool({connectionString:database.href,max:pools.observerMax,statement_timeout:5000});
  const redis=new Redis(redisEndpoint.href,{enableOfflineQueue:true,maxRetriesPerRequest:1,commandTimeout:3000});
  redis.on('error',()=>{});
  const environment={
    DATABASE_URL:database.href,REDIS_URL:redisEndpoint.href,JWT_SECRET:jwtSecret,
    NODE_ENV:'test',AUTH_MODE:'password',UPLOADS_DIR:storage,DOCS_ENC_KEY:randomBytes(32).toString('hex'),
    AUTH_VERIFICATION_PROVIDER:'test',JWT_ISSUER:'tamreedy-rc7-load',JWT_AUDIENCE:'tamreedy-rc7-load-clients',
    TRUSTED_PROXY_CIDRS:'127.0.0.0/8,::1/128',DATABASE_POOL_MAX:String(pools.apiMax),DATABASE_POOL_MIN:'0',
    LIVE_LOCATION_REDIS_ENABLED:'true',LOCATION_POSTGRES_FALLBACK_ENABLED:'false',
    RATE_LIMIT_GPS_LOCAL_FALLBACK:'false',RATE_LIMIT_OPERATIONS_LOCAL_FALLBACK:'false',
    REALTIME_ENABLED:'true',PUSH_ENABLED:'true',VOICE_ENABLED:'true',OPEN_DISPATCH_ENABLED:'false',
    OPEN_MARKETPLACE_ENABLED:'true',SCHEDULED_VISITS_ENABLED:'true',GUARDIAN_NIGHT_POLICY_ENABLED:'false',
    FCM_SERVICE_ACCOUNT_FILE:'',WALLET_PROVIDER_ENABLED:'false',ACCOUNTING_CURRENCY_CODE:'SYP_NEW',
    DISPATCH_CONCURRENCY:String(pools.dispatchLanesPerWorker),DISPATCH_IDLE_POLL_MS:'250',
    ...(certified&&release!=='rc8'?{TAMREEDY_PERF_TRACE:'true'}:{}),
  };
  Object.assign(process.env,environment);

  const bases=[];
  const phoneTag=randomBytes(4).readUInt32BE()%10_000_000;
  const phone=(index)=>'+999'+String(phoneTag).padStart(7,'0')+String(index).padStart(3,'0');
  const actorAddress=index=>'198.51.100.'+(index+1);
  const measurements={};
  const expectedResponses=[];

  async function http(path,{token,body,method=body?'POST':'GET',address=actorAddress(0),metric,replica=0,expectedFailure}={}) {
    const started=performance.now();
    let response;
    let value;
    try {
      response=await fetch(new URL(path,bases[replica]),{method,signal:AbortSignal.timeout(10_000),headers:{
        ...(token?{authorization:'Bearer '+token}:{}),'idempotency-key':randomUUID(),
        'x-forwarded-for':address,...(body && !(body instanceof FormData)?{'content-type':'application/json'}:{}),
      },...(body?{body:body instanceof FormData?body:JSON.stringify(body)}:{})});
      if(response.status!==204) value=await response.json();
    } catch {
      httpErrors.push({stage,metric:metric??null,httpStatus:response?.status??null,code:'HTTP_TRANSPORT_OR_RESPONSE_ERROR'});
      throw new Error('Failed to obtain a valid fixture HTTP response');
    } finally {
      if(metric) (measurements[metric]??=[]).push(performance.now()-started);
    }
    if(!response.ok) {
      const code=typeof value?.code==='string'&&/^[A-Z_0-9]{1,60}$/.test(value.code)?value.code:null;
      if (expectedFailure?.(response.status,code)) {
        expectedResponses.push({stage,metric:metric??null,httpStatus:response.status,code});
        return {outcome:'EXPECTED_CONTENTION',status:response.status,code};
      }
      httpErrors.push({stage,metric:metric??null,httpStatus:response.status,code});
      throw new Error('Fixture HTTP request failed: '+response.status+(code?' '+code:''));
    }
    return value;
  }

  async function provision(usersAdmin, nurseAdmins, service, region) {
    async function activate(accountPhone,password,index,role) {
      const address=actorAddress(index);
      const deviceId='rc7-fixture-'+randomUUID();
      const signed=await http('/v1/auth/login',{address,body:{phone:accountPhone,password,deviceId,platform:'android'}});
      const fixturePassword='Rc7-fixture!'+randomUUID();
      const {accessToken:token}=await http('/v1/auth/change-password',{address,token:signed.accessToken,
        body:{currentPassword:password,newPassword:fixturePassword}});
      const claims=jwt.decode(token);
      assert.ok(claims.sub&&claims.dsi);
      const appType=role+'_APP';
      await http('/v1/devices',{address,token,body:{token:'rc7-fixture-'+randomUUID(),deviceId,platform:'android',appType}});
      return {userId:claims.sub,sessionId:claims.dsi,token,role,appType,address,replica:index%pools.apiReplicas,
        credentials:{phone:accountPhone,password:fixturePassword}};
    }

    const patientUsers=await inBatches(Array.from({length:fixtures.patients},(_,index)=>index),4,async index=>{
      const account=await http('/v1/admin/users',{token:usersAdmin,body:{phone:phone(index+100),role:'PATIENT',
        displayName:'مريض اختبار',beneficiaryName:'مستفيد اختبار'}});
      const user=await activate(account.phone,account.temporaryPassword,index+20,'PATIENT');
      const [beneficiary]=await http('/v1/beneficiaries/mine',user);
      return {...user,beneficiaryId:beneficiary.id};
    });
    const nurseUsers=await inBatches(Array.from({length:fixtures.nurses},(_,index)=>index),4,async index=>{
      const address=actorAddress(index+100);
      const docs=new FormData();
      for(const [key,value] of Object.entries({phone:phone(index+200),displayName:'ممرض اختبار',
        governorateId:region.governorate_id,areaId:region.id,docKind:'LICENSE',licenseRef:'rc7-'+randomUUID(),
        expiresAt:new Date(Date.now()+365*86_400_000).toISOString(),acceptTerms:'true'})) docs.set(key,value);
      const syntheticDocument=new Blob(['%PDF-1.4\nSynthetic RC7 test document'],{type:'application/pdf'});
      docs.set('idPhoto',syntheticDocument,'id-fixture.pdf');
      docs.set('document',syntheticDocument,'license-fixture.pdf');
      const application=await http('/v1/auth/nurse-applications',{address,body:docs});
      const staff=nurseAdmins[index%nurseAdmins.length];
      const approved=await http('/v1/admin/applications/'+application.id+'/approve',{token:staff,method:'POST'});
      assert.equal(approved.financialStatus,'FINANCIAL_SETUP_REQUIRED');
      await http('/v1/admin/nurses/'+approved.nurseId+'/financial-accounts',{token:staff,body:{
        currencyCode:'SYP_NEW',financialModel:'RECEIVABLES',creditLimit:'10000.00',
      }});
      await http('/v1/admin/nurses/'+approved.nurseId+'/skills',{token:staff,method:'PUT',body:{serviceIds:[service.id]}});
      return {...await activate(approved.account.phone,approved.account.defaultPassword,index+100,'NURSE'),nurseId:approved.nurseId};
    });
    return {patientUsers,nurseUsers};
  }

  function startWorker(account) {
    const child=spawn(process.execPath,[
      '--import',new URL('./rc7-push-fixture.mjs',import.meta.url).href,
      fileURLToPath(new URL('../../worker/dist/main.js',import.meta.url)),
    ],{env:{...process.env,...environment,FCM_SERVICE_ACCOUNT_JSON:JSON.stringify(account),
      TAMREEDY_RC7_PUSH_FIXTURE:'true',DATABASE_POOL_MAX:String(pools.workerMax)},stdio:['ignore','pipe','pipe']});
    let ready=false;
    let failed=false;
    child.on('error',()=>{failed=true;});
    child.stdout.on('data',data=>{
      if(data.toString().includes('"event":"worker.started"')) ready=true;
    });
    const workerIndex=workers.length;
    // Whole JSON lines only: a record may be split across chunks. Raw output is never retained.
    const lines=consume=>{
      let buffered='';
      return data=>{
        buffered+=data.toString();
        const complete=buffered.split('\n');
        buffered=complete.pop().slice(-4096);
        for(const line of complete) {
          if(!line.startsWith('{')) continue;
          try { consume(JSON.parse(line)); } catch { /* not a structured record */ }
        }
      };
    };
    const safe=value=>typeof value==='string'&&/^[A-Za-z0-9_.-]{1,60}$/.test(value)?value:null;
    const record=entry=>{
      if(entry.event==='perf.stage') recordStage(entry.stage,entry.ms);
      if(entry.event!=='job.failed') return;
      if(workerErrorCodes.length<200) workerErrorCodes.push(safe(entry.code)??'UNCLASSIFIED');
      if(workerFailures.length<200) workerFailures.push({workerIndex,
        job:typeof entry.job==='string'?entry.job.replace(/[^A-Za-z0-9 _.-]/g,'').slice(0,60):null,
        code:safe(entry.code),errorType:safe(entry.errorType),category:safe(entry.category),
        scenario:stage,timestamp:new Date().toISOString(),expectedFaultInjection:false});
    };
    child.stdout.on('data',lines(record));
    child.stderr.on('data',lines(record));
    workers.push(child);
    return until(()=>{
      if(failed||child.exitCode!==null) throw new Error('Worker exited before it became ready');
      return ready;
    },'Worker startup timed out');
  }

  const workerErrorCodes=[];
  const workerFailures=[];
  const stageSamples=new Map();
  function recordStage(name,ms) {
    if(typeof name!=='string'||!/^[a-z_.]{1,60}$/.test(name)||!Number.isFinite(ms)) return;
    // Kept per scenario as well: a cold first burst and a warm one are different measurements.
    for(const key of [name,stage+'/'+name]) {
      const samples=stageSamples.get(key)??[];
      if(samples.length<100_000) samples.push(ms);
      stageSamples.set(key,samples);
    }
  }
  let adminToken;
  const nurseAdminTokens=[];
  const records=new Map();
  const arrivals=new Map();
  const connectSpec=[];
  const runtime=new Set();
  let totalOfferReceipts=0;
  function observe(event,payload,identity,arrived,happenedAt) {
    if(event==='request.assigned'&&identity.role==='PATIENT') runtime.add(payload.requestId);
    if(event!=='offer.created'||identity.role!=='NURSE') return;
    if(typeof payload.offerId!=='string'||typeof payload.requestId!=='string'||
        !Number.isFinite(Date.parse(payload.createdAt))) {
      socketsReport.protocolErrors++;
      return;
    }
    if(Object.keys(payload).some(key=>/^(phone|address|beneficiary|clinical|medical)/i.test(key))) {
      socketsReport.crossAccountViolations++;
      return;
    }
    totalOfferReceipts++;
    if(!identity.primary) return;
    const byRecipient=arrivals.get(payload.requestId)??new Map();
    if(!byRecipient.has(identity.userId)) byRecipient.set(identity.userId,{
      offerId:payload.offerId,arrived,realtimeMs:Math.max(0,happenedAt-Date.parse(payload.createdAt)),
    });
    arrivals.set(payload.requestId,byRecipient);
  }
  function gps(user,sequence,metric) {
    return http('/v1/nurse/me/location',{...user,method:'PUT',metric,body:{
      latitude:33.5,longitude:36.25,accuracyMeters:5,capturedAt:new Date().toISOString(),
      sequenceNumber:sequence,sessionId:user.sessionId,locationSource:'GPS',
    }});
  }
  async function stopChild(child) {
    if(child.exitCode!==null||child.signalCode!==null) return;
    const closed=new Promise(resolve=>child.once('close',resolve));
    child.kill('SIGTERM');
    await Promise.race([closed,delay(2500)]);
    if(child.exitCode===null&&child.signalCode===null) child.kill('SIGKILL');
  }

  try {
    await mkdir(outDir,{recursive:true});
    assert.equal((await observer.query('SELECT count(*)::int AS n FROM users')).rows[0].n,0,'The isolated database must be freshly migrated');
    assert.equal(Number((await redis.pubsub('NUMSUB','tamreedy:events'))[1]),0,'The isolated Redis must have no active application subscribers');
    topology.postgres=(await observer.query('SELECT version()')).rows[0].version;
    topology.redis=(await redis.info('server')).match(/redis_version:([^\r\n]+)/)?.[1]??null;
    const {setPerfSink}=await import('../../../packages/backend-policy/perf-trace.mjs');
    setPerfSink(recordStage);
    const {AppModule}=await import('../dist/app.module.js');
    const {AuthService,hashPassword}=await import('../dist/auth/auth.service.js');
    const {DbService}=await import('../dist/db/db.service.js');
    for(let index=0;index<pools.apiReplicas;index++) {
      const api=await NestFactory.create(AppModule,{logger:false,abortOnError:false});
      apps.push(api);
      api.getHttpAdapter().getInstance().set('trust proxy',['127.0.0.0/8','::1/128']);
      api.useGlobalPipes(new ValidationPipe({whitelist:true,forbidNonWhitelisted:true,transform:true,
        transformOptions:{enableImplicitConversion:true}}));
      await api.listen(0,'127.0.0.1');
      bases.push(await api.getUrl());
    }
    await until(async()=>Number((await redis.pubsub('NUMSUB','tamreedy:events'))[1])===pools.apiReplicas,
      'API replicas did not subscribe to the event bus');

    stage='provisioning';
    for(let index=0;index<3;index++) {
      const password='Rc7-Admin!'+randomUUID();
      await observer.query("INSERT INTO users(phone_e164,role,display_name,password_hash) VALUES($1,'ADMIN','مشرف اختبار',$2)",
        [phone(index),hashPassword(password)]);
      const signed=await http('/v1/auth/login',{address:actorAddress(index),body:{phone:phone(index),password,
        deviceId:'rc7-admin-'+randomUUID(),platform:'web'}});
      if(index===0) adminToken=signed.accessToken;
      else nurseAdminTokens.push(signed.accessToken);
    }
    await http('/v1/admin/system-settings/nurse_financial_default_policy',{token:adminToken,method:'PUT',body:{enabled:false}});
    const service=(await observer.query(`INSERT INTO services(code,title_ar,price_amount,currency_code,commission_bps,active,
      dispatch_approved) VALUES('RC7-LOAD','خدمة اختبار أداء',100,'SYP_NEW',2000,true,true) RETURNING id`)).rows[0];
    const region=(await observer.query(`SELECT a.id,a.governorate_id FROM areas a JOIN governorates g ON g.id=a.governorate_id
      WHERE a.active AND g.active ORDER BY a.id LIMIT 1`)).rows[0];
    assert.ok(region,'A seeded active region is required');
    const {patientUsers,nurseUsers}=await provision(adminToken,nurseAdminTokens,service,region);

    stage='socket-setup';
    connectSpec.push(...[...patientUsers,...nurseUsers].map(user=>({...user,primary:true})));
    const auth=apps[0].get(AuthService);
    const apiDb=apps[0].get(DbService);
    const recipients=[...patientUsers,...nurseUsers];
    const extraUsers=Array.from({length:fixtures.sockets-recipients.length},(_,index)=>recipients[index%recipients.length]);
    connectSpec.push(...await inBatches(extraUsers,24,user=>apiDb.transaction(async q=>{
      const session=await auth.upsertDeviceSession(q,user.userId,'rc7-observer-'+randomUUID(),undefined,'android',user.role);
      assert.ok(session);
      const access=await auth.issue(q,user.userId,user.role,randomUUID(),session);
      return {...user,token:access.accessToken,primary:false};
    })));
    await inBatches(connectSpec,32,async user=>{
      const client=openLiveSocket(bases[user.replica],user,socketsReport,observe);
      sockets.push(client);
      await client.ready;
    });
    assert.equal(socketsReport.connected,fixtures.sockets);
    const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs8',format:'pem'},
      publicKeyEncoding:{type:'spki',format:'pem'}});
    const account={project_id:'tamreedy-rc7-test',client_email:'rc7-worker@test.invalid',private_key:privateKey};
    await Promise.all(Array.from({length:pools.workers},()=>startWorker(account)));

    if (runScenarios) {
      await runScenarios({
        http,gps,adminToken,patientUsers,nurseUsers,service,fixtures,topology,observer,redis,socketsReport,workers,apps,bases,
        records,arrivals,runtime,httpErrors,expectedResponses,measurements,scenarios,testProvider,
        setStage(value){stage=value;},
      });
      measurement=evaluateScenarios(scenarios,httpErrors,socketsReport,testProvider);
    } else {
      stage='mixed-workload';
      const prepared=await Promise.allSettled(nurseUsers.map(async user=>{
        await http('/v1/nurse/me/availability',{...user,method:'PUT',body:{availability:'AVAILABLE'}});
        await gps(user,1);
      }));
      assert.ok(prepared.every(result=>result.status==='fulfilled'),'At least one nurse could not initialize availability');
      const created=await Promise.allSettled(patientUsers.map(async user=>{
        await http('/v1/requests/mine',{...user,metric:'read'});
        const started=performance.now();
        const order=await http('/v1/requests',{...user,metric:'create',body:{
          latitude:33.5,longitude:36.25,accuracyMeters:5,locationSource:'MANUAL_PIN',addressText:'عنوان اختبار',
          beneficiaryId:user.beneficiaryId,items:[{serviceId:service.id,quantity:1}],nonEmergencyConfirmed:true,
        }});
        assert.ok(order.id);
        records.set(order.id,{started,userId:user.userId});
        return order.id;
      }).concat(nurseUsers.map(user=>gps(user,2,'gps'))));
      assert.ok(created.every(result=>result.status==='fulfilled'));
      assert.equal(records.size,fixtures.patients);
      const requestIds=[...records.keys()];

      stage='socket-delivery';
      try {
        await until(()=>requestIds.every(id=>arrivals.get(id)?.size===fixtures.nurses),
          'Not all initially eligible nurses observed actual Socket.IO offers',15_000);
      } catch {
        failure='Missing initially eligible Socket.IO offer receipts';
      }
      let missingSocketOffers=0;
      const firstOffers=[],allOffers=[],latencies=[];
      for(const [requestId,request] of records) {
        const received=[...(arrivals.get(requestId)?.values()??[])];
        missingSocketOffers+=fixtures.nurses-received.length;
        if(received.length) firstOffers.push(Math.min(...received.map(item=>item.arrived))-request.started);
        if(received.length===fixtures.nurses) allOffers.push(Math.max(...received.map(item=>item.arrived))-request.started);
        latencies.push(...received.map(item=>item.realtimeMs));
      }

      stage='acceptance';
      const accepted=await Promise.allSettled(nurseUsers.map(async(user,index)=>{
        const offer=arrivals.get(requestIds[index])?.get(user.userId);
        if(!offer) return false;
        await http('/v1/nurse/offers/'+offer.offerId+'/accept',{...user,metric:'accept',method:'POST',body:{}});
        return true;
      }));
      const counts=(await observer.query(`SELECT
        (SELECT count(*)::int FROM request_assignments WHERE request_id=ANY($1::uuid[]) AND status='ACTIVE') AS active,
        (SELECT count(*)::int FROM (SELECT request_id FROM request_assignments WHERE request_id=ANY($1::uuid[])
          GROUP BY request_id HAVING count(*)>1) duplicate_rows) AS duplicate_assignments,
        (SELECT count(*)::int FROM (SELECT assignment_id FROM financial_reservations
          WHERE reference_id=ANY($1::text[]) GROUP BY assignment_id HAVING count(*)>1) duplicate_rows) AS duplicate_holds,
        (SELECT count(*)::int FROM financial_reservations WHERE reference_id=ANY($1::text[]) AND status='HELD') AS holds,
        (SELECT count(*)::int FROM financial_unbalanced_transactions) AS ledger_errors`,[requestIds])).rows[0];
      if(accepted.some(result=>result.status==='rejected'||!result.value)||counts.active!==fixtures.nurses||
          counts.holds!==fixtures.nurses||counts.ledger_errors!==0) failure??='Assignment or ledger invariants did not hold';

      stage='push-test-provider';
      await until(async()=>{
        testProvider.observed=(await observer.query(`SELECT count(DISTINCT delivery.event_id)::int AS n
          FROM notification_deliveries delivery JOIN outbox_events ev ON ev.id=delivery.event_id
          WHERE ev.aggregate_id=ANY($1::uuid[]) AND ev.event_type='offer.created'
            AND delivery.channel='FCM_PUSH' AND delivery.status='SENT'`,[requestIds])).rows[0].n;
        return testProvider.observed===testProvider.expected;
      },'Synthetic provider was not called for every original offer',20_000).catch(error=>{failure??=error.message;});
      const assignmentsSeen=await until(()=>runtime.size===fixtures.nurses?runtime.size:0,
          'Some patients did not receive committed assignment events',10_000).catch(()=>runtime.size);
      if(assignmentsSeen!==fixtures.nurses) failure??='Missing patient assignment deliveries';

      const snapshot={name:'actual-http-worker-socket-and-gps',...fixtures,http:Object.fromEntries(
          Object.entries(measurements).map(([key,samples])=>[key,stats(samples)])),
        realtimeDelivery:stats(latencies),firstOffer:stats(firstOffers),allInitiallyEligibleOffers:stats(allOffers),
        duplicateAssignments:counts.duplicate_assignments,duplicateReservations:counts.duplicate_holds,
        activeAssignments:counts.active,financialReservations:counts.holds,ledgerUnbalancedTransactions:counts.ledger_errors,
        missingSocketOffers,assignedPatientSockets:assignmentsSeen};
      scenarios.push(snapshot);
      measurement=evaluate(scenarios,httpErrors,socketsReport,testProvider);
    }
  } catch(error) {
    failure??=error instanceof Error?error.message:'Unknown failure';
  } finally {
    // Any unclassified worker failure rejects the run from RC9 on, even when every latency target held.
    const operationalFailures=workerFailures.filter(item=>!item.expectedFaultInjection);
    const workerGate=certified&&release!=='rc8'&&operationalFailures.length>0;
    if(workerGate) failure??='Unexpected worker failures were recorded';
    const status=failure?'FAILED':measurement?.status??'FAILED';
    const report={sourceCommit:certifiedSource,scope:'Loopback synthetic fixtures; API, PostgreSQL, Redis, actual worker and authenticated Socket.IO',
      environment:topology,status,stage,failure,scenarios,httpErrors,
      unexpected429:httpErrors.filter(item=>item.httpStatus===429).length,testProvider,workerErrorCodes,
      ...(certified?{expectedResponses,workerFailures,
        stageTimings:Object.fromEntries([...stageSamples].sort(([a],[b])=>a.localeCompare(b))
          .map(([name,samples])=>[name,stats(samples)]))}:{}),
      thresholds:measurement?.thresholds??null,thresholdBreaches:measurement?.breaches??[]};
    const socketEvidence={sourceCommit:certifiedSource,environment:topology,requested:fixtures.sockets,
      authenticatedPeak:socketsReport.peak,authenticatedConnections:stats(socketsReport.connections),provider:testProvider.kind,
      deliveredOfferPackets:totalOfferReceipts,crossAccountViolations:socketsReport.crossAccountViolations,
      protocolErrors:socketsReport.protocolErrors,duplicateDeliveries:socketsReport.duplicateDeliveries,
      unexpectedDisconnects:socketsReport.unexpectedDisconnects,status};
    try {
      await Promise.all([
        writeFile(join(outDir,'load-'+release+'.json'),JSON.stringify(report,null,2)+'\n'),
        writeFile(join(outDir,'socket-load-500.json'),JSON.stringify(socketEvidence,null,2)+'\n'),
      ]);
      console.log(JSON.stringify(report));
    } finally {
      await Promise.allSettled([
        ...sockets.map(client=>Promise.race([client.close(),delay(1500)])),
        ...workers.map(stopChild),
      ]);
      await Promise.allSettled([...apps.map(api=>api.close()),observer.end()]);
      redis.disconnect();
      await rm(storage,{recursive:true,force:true});
    }
    assert.equal(status,'PASS',releaseNumber+' mixed workload did not meet software acceptance');
  }
}

if (import.meta.main) await runMixedLoad();
