import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {inBatches, loadThresholds, stats, until} from './rc7-load-metrics.mjs';

const names=['delivery-completeness','atomic-assignment','mixed-runtime','shared-network','sustained-load'];
const limits={...loadThresholds};
const contentionCodes=new Set(['REQUEST_ALREADY_ASSIGNED_OR_CLOSED','OFFER_EXPIRED','ASSIGNMENT_CONFLICT']);
const sharedAddress='203.0.113.12';

async function collectTraffic(tasks,message) {
  const results=await Promise.allSettled(tasks);
  assert.ok(results.every(item=>item.status==='fulfilled'),message);
  return results.map(item=>item.value);
}

function metricDelta(measurements,offset) {
  return Object.fromEntries(Object.entries(measurements).map(([name,samples])=>[name,stats(samples.slice(offset[name]??0))]));
}

function readHistogram(metrics,name) {
  return metrics.flatMap(text=>text.split('\n').flatMap(line=>{
    if (!line.startsWith('tamreedy_'+name+'_milliseconds_bucket{')) return [];
    const match=line.match(/le="([^"]+)"} ([0-9]+)/);
    return match?[[match[1]==='+Inf'?Infinity:Number(match[1]),Number(match[2])]]:[];
  })).reduce((totals,[bound,count])=>totals.set(bound,(totals.get(bound)??0)+count),new Map());
}

function histogramDelta(before,after) {
  const limits=[...after.keys()].sort((a,b)=>a-b);
  const cumulative=limits.map(bound=>({bound,count:after.get(bound)-(before.get(bound)??0)}));
  const count=cumulative.at(-1)?.count??0;
  const boundAt=ratio=>{
    const bound=count?cumulative.find(bucket=>bucket.count>=Math.ceil(count*ratio))?.bound:null;
    return Number.isFinite(bound)?bound:null;
  };
  return {count,p50UpperBoundMs:boundAt(.50),p95UpperBoundMs:boundAt(.95),p99UpperBoundMs:boundAt(.99)};
}

async function workerResourceSamples(workers) {
  if (process.platform!=='linux') return null;
  try {
    return await Promise.all(workers.map(async worker=>{
      const [stat,status]=await Promise.all([
        readFile('/proc/'+worker.pid+'/stat','utf8'),readFile('/proc/'+worker.pid+'/status','utf8'),
      ]);
      const fields=stat.slice(stat.lastIndexOf(')')+2).trim().split(/\s+/);
      return {cpuTicks:Number(fields[11])+Number(fields[12]),
        rssBytes:Number(status.match(/^VmRSS:\s+([0-9]+)\s+kB$/m)?.[1]??0)*1024};
    }));
  } catch {
    return null;
  }
}

export async function runRc8Scenarios(ctx) {
  const {http,gps,adminToken,patientUsers,nurseUsers,service,fixtures,observer,redis,socketsReport,workers,apps,
    records,arrivals,runtime,httpErrors,expectedResponses,measurements,scenarios,testProvider,setStage}=ctx;
  const {OperationalMetricsService}=await import('../dist/observability/operational-metrics.service.js');
  const metrics=()=>apps.map(app=>app.get(OperationalMetricsService).render());
  const sequences=new Map();
  const nextGps=(user,metric='gps',address=user.address)=>{
    const seq=(sequences.get(user.userId)??0)+1;
    sequences.set(user.userId,seq);
    return gps({...user,address},seq,metric);
  };
  const cancel=(requestId,user)=>http('/v1/requests/'+requestId+'/cancel',{
    ...user,body:{reasonCode:'NO_LONGER_NEEDED',policyAcknowledged:true,idempotencyKey:randomUUID()},
  });
  const create=async user=>{
    const started=performance.now();
    const order=await http('/v1/requests',{...user,metric:'create',body:{
      latitude:33.5,longitude:36.25,accuracyMeters:5,locationSource:'MANUAL_PIN',addressText:'عنوان اختبار',
      beneficiaryId:user.beneficiaryId,items:[{serviceId:service.id,quantity:1}],nonEmergencyConfirmed:true,
    }});
    assert.ok(order.id);
    records.set(order.id,{started,userId:user.userId});
    return order.id;
  };
  const accept=(offerId,user,expectedFailure)=>http('/v1/nurse/offers/'+offerId+'/accept',{
    ...user,metric:'accept',method:'POST',body:{},expectedFailure,
  });
  const offerFor=(id,user)=>until(()=>arrivals.get(id)?.get(user.userId),
    'An initially eligible fixture did not receive its Socket.IO offer',15000);
  const offers=(ids)=>until(()=>ids.every(id=>arrivals.get(id)?.size===fixtures.nurses),
    'Not all initially eligible nurses observed actual Socket.IO offers',20000);

  function arrivalEvidence(ids) {
    const first=[],all=[],realtime=[];
    let missing=0;
    for (const id of ids) {
      const received=[...(arrivals.get(id)?.values()??[])];
      missing+=fixtures.nurses-received.length;
      const request=records.get(id);
      if (received.length) first.push(Math.min(...received.map(item=>item.arrived))-request.started);
      if (received.length===fixtures.nurses) all.push(Math.max(...received.map(item=>item.arrived))-request.started);
      realtime.push(...received.map(item=>item.realtimeMs));
    }
    return {realtimeDelivery:stats(realtime),firstOffer:stats(first),allInitiallyEligibleOffers:stats(all),missingSocketOffers:missing};
  }

  async function pushStates(ids) {
    return (await observer.query(`WITH deliveries AS (
      SELECT e.id, e.push_published_at, e.push_dead_at,
        (o.status='OPEN' AND o.expires_at>now() AND r.status='OFFERING') AS open,
        EXISTS(SELECT 1 FROM notification_deliveries d WHERE d.event_id=e.id
          AND d.channel='FCM_PUSH' AND d.status='SENT') AS sent,
        EXISTS(SELECT 1 FROM notification_deliveries d WHERE d.event_id=e.id
          AND d.channel='FCM_PUSH' AND d.status IN ('FAILED','UNREGISTERED')) AS failed
      FROM outbox_events e JOIN request_offers o ON o.id=(e.payload->>'offerId')::uuid
      JOIN care_requests r ON r.id=o.request_id
      WHERE e.aggregate_id=ANY($1::uuid[]) AND e.event_type='offer.created')
      SELECT count(*)::int AS events,count(*) FILTER(WHERE open)::int AS open,
        count(*) FILTER(WHERE sent)::int AS sent,
        count(*) FILTER(WHERE push_published_at IS NOT NULL AND NOT sent AND NOT failed AND NOT open)::int AS closed_without_push,
        count(*) FILTER(WHERE push_published_at IS NULL)::int AS pending,
        count(*) FILTER(WHERE push_dead_at IS NOT NULL OR failed)::int AS failed FROM deliveries`,[ids])).rows[0];
  }

  async function auditedAssignments(ids) {
    return (await observer.query(`SELECT
      (SELECT count(*)::int FROM request_assignments WHERE request_id=ANY($1::uuid[]) AND status='ACTIVE') AS active,
      (SELECT count(*)::int FROM (SELECT request_id FROM request_assignments WHERE request_id=ANY($1::uuid[])
        GROUP BY request_id HAVING count(*)>1) duplicate_rows) AS "duplicateAssignments",
      (SELECT count(*)::int FROM (SELECT assignment_id FROM financial_reservations
        WHERE reference_id=ANY($1::text[]) GROUP BY assignment_id HAVING count(*)>1) duplicate_rows) AS "duplicateReservations",
      (SELECT count(*)::int FROM financial_reservations WHERE reference_id=ANY($1::text[]) AND status='HELD') AS holds,
      (SELECT count(*)::int FROM financial_unbalanced_transactions) AS "unbalancedLedger"`,[ids])).rows[0];
  }

  async function stage(name,work) {
    setStage(name);
    const started=performance.now();
    const offsets=Object.fromEntries(Object.entries(measurements).map(([metric,samples])=>[metric,samples.length]));
    const startErrors=httpErrors.length,startContention=expectedResponses.length;
    const evidence={name};
    try {
      Object.assign(evidence,await work());
      evidence.status='PASS';
    } catch (error) {
      evidence.status='FAILED';
      evidence.failure=error instanceof Error?error.message:'Unknown error';
      throw error;
    } finally {
      evidence.elapsedMs=performance.now()-started;
      evidence.http=metricDelta(measurements,offsets);
      evidence.httpErrors=httpErrors.length-startErrors;
      evidence.expectedContention=expectedResponses.length-startContention;
      const requests=Object.values(evidence.http).reduce((sum,value)=>sum+value.count,0);
      evidence.throughputPerSecond=requests/(evidence.elapsedMs/1000);
      evidence.httpErrorRate=requests?evidence.httpErrors/requests:0;
      scenarios.push(evidence);
    }
  }

  setStage('availability-warm-up');
  await http('/v1/admin/system-settings/dispatch',{token:adminToken,method:'PUT',body:{
    openEnabled:false,waves:[{radiusM:3000,seconds:90},{radiusM:6000,seconds:15},{radiusM:10000,seconds:20}],
    maxHeartbeatAgeSeconds:300,maxLocationAgeSeconds:120,maxLocationAccuracyMeters:100,
  }});
  await inBatches(nurseUsers,8,async user=>{
    await http('/v1/nurse/me/availability',{...user,method:'PUT',body:{availability:'AVAILABLE'}});
    await nextGps(user,'gpsWarmup');
  });

  await stage(names[0],async()=>{
    testProvider.expected=fixtures.patients*fixtures.nurses;
    const ids=await collectTraffic(patientUsers.map(create),'Delivery cohort requests did not all succeed');
    await offers(ids);
    const outcome=await until(async()=>{
      const state=await pushStates(ids);
      testProvider.observed=state.sent;
      return state.open===testProvider.expected && state.sent===testProvider.expected &&
        state.pending===0 && state.failed===0 ? state : null;
    },'Original offers were not all open and delivered to the isolated FCM fixture',40000);
    const evidence={...arrivalEvidence(ids),testProviderExpected:testProvider.expected,testProviderObserved:testProvider.observed,
      openAtAssertion:outcome.open};
    await inBatches(ids,8,(id)=>cancel(id,patientUsers.find(user=>user.userId===records.get(id).userId)));
    return evidence;
  });

  await stage(names[1],async()=>{
    await inBatches(nurseUsers,10,user=>nextGps(user,'gpsRefresh'));
    const patient=patientUsers[0];
    const id=await create(patient);
    await offers([id]);
    const results=await collectTraffic(nurseUsers.map(async user=>
      accept((await offerFor(id,user)).offerId,user,(status,code)=>
        (status===409||status===410)&&contentionCodes.has(code))), 'Unexpected concurrent acceptance response');
    const accepted=results.filter(item=>item.assignmentId);
    assert.equal(accepted.length,1,'More or fewer than one concurrent acceptance succeeded');
    assert.equal(results.filter(item=>item.outcome==='EXPECTED_CONTENTION').length,fixtures.nurses-1);
    const accounting=await auditedAssignments([id]);
    assert.deepEqual(accounting,{active:1,duplicateAssignments:0,duplicateReservations:0,holds:1,unbalancedLedger:0});
    const deliveries=await until(async()=>{
      const state=await pushStates([id]);
      return state.events===fixtures.nurses && state.pending===0 ? state : null;
    },'Offer events failed to reach terminal push status');
    assert.equal(deliveries.open,0,'Acceptance leaves no open offer for the assigned request');
    assert.equal(deliveries.failed,0);
    assert.equal(deliveries.sent+deliveries.closed_without_push,deliveries.events);
    await until(()=>runtime.has(id),'Assignment was not observed on its patient socket');
    await cancel(id,patient);
    return {...accounting,...arrivalEvidence([id]),acceptanceAttempts:results.length,pushTerminal:deliveries};
  });

  await stage(names[2],async()=>{
    const creation=patientUsers.map(async (user,index)=>{
      await http('/v1/requests/mine',{...user,metric:'read'});
      const id=await create(user);
      const nurse=nurseUsers[index];
      if (nurse) await accept((await offerFor(id,nurse)).offerId,nurse);
      return id;
    });
    const combined=await Promise.allSettled([...creation,...nurseUsers.map(user=>nextGps(user))]);
    assert.ok(combined.every(result=>result.status==='fulfilled'),'Mixed HTTP or GPS traffic did not complete');
    const ids=combined.slice(0,patientUsers.length).map(result=>result.value);
    const accounting=await auditedAssignments(ids);
    assert.deepEqual(accounting,{active:fixtures.nurses,duplicateAssignments:0,
      duplicateReservations:0,holds:fixtures.nurses,unbalancedLedger:0});
    await until(()=>ids.filter(id=>runtime.has(id)).length===fixtures.nurses,'Patients did not receive mixed assignment events');
    const {realtimeDelivery,firstOffer}=arrivalEvidence(ids);
    await inBatches(ids,8,id=>cancel(id,patientUsers.find(user=>user.userId===records.get(id).userId)));
    return {...accounting,realtimeDelivery,firstOffer,patients:patientUsers.length,nurses:nurseUsers.length,
      authenticatedSockets:socketsReport.peak,apiReplicas:apps.length,workers:workers.length};
  });

  await stage(names[3],async()=>{
    // This bounded login batch stays under the default shared-IP login quota (20/minute).
    await inBatches([...patientUsers.slice(0,6),...nurseUsers.slice(0,6)],4,user=>http('/v1/auth/login',{
      address:sharedAddress,replica:user.replica,metric:'login',body:{...user.credentials,
        deviceId:'rc8-shared-'+randomUUID(),platform:'android'},
    }));
    await collectTraffic([...patientUsers.map(user=>http('/v1/requests/mine',{...user,address:sharedAddress,metric:'read'})),
      ...nurseUsers.map(user=>nextGps(user,'gps',sharedAddress))],'Shared-network traffic did not complete');
    return {authenticatedActors:patientUsers.length+nurseUsers.length,sharedAddressCount:1,
      successfulBoundedLogins:12,rateLimitPolicy:'Application defaults and shared Redis quotas'};
  });

  setStage('sustained-warm-up');
  await inBatches(nurseUsers,10,user=>nextGps(user,'gpsWarmup'));
  for (const user of patientUsers.slice(0,8)) await http('/v1/requests/mine',user);
  await stage(names[4],async()=>{
    const cpu=process.cpuUsage();
    const heap=process.memoryUsage();
    const workerBefore=await workerResourceSamples(workers);
    const initial=metrics();
    const queueSamples=[];
    const started=performance.now();
    let rounds=0, creates=0;
    do {
      const first=rounds*5;
      const users=Array.from({length:5},(_,index)=>patientUsers[(first+index)%fixtures.patients]);
      const nurse=nurseUsers[rounds%fixtures.nurses];
      const work=[...users.map(user=>http('/v1/requests/mine',{...user,metric:'read'})),nextGps(nurse)];
      if (rounds%3===0) {
        const patient=users[0];
        work.push((async()=>{
          const id=await create(patient);
          await accept((await offerFor(id,nurse)).offerId,nurse);
          await cancel(id,patient);
          creates++;
        })());
      }
      const batch=await Promise.allSettled(work);
      assert.ok(batch.every(item=>item.status==='fulfilled'),'A sustained HTTP operation failed');
      const {rows:[queue]}=await observer.query(`SELECT
        (SELECT count(*)::int FROM outbox_events WHERE realtime_published_at IS NULL OR push_published_at IS NULL) AS outbox,
        (SELECT coalesce(extract(epoch FROM now()-min(created_at)),0)::float8 FROM outbox_events
          WHERE realtime_published_at IS NULL OR push_published_at IS NULL) AS oldest_outbox_age_seconds,
        (SELECT count(*)::int FROM dispatch_jobs WHERE next_run_at<=now()) AS dispatch,
        (SELECT coalesce(extract(epoch FROM now()-min(next_run_at)),0)::float8 FROM dispatch_jobs
          WHERE next_run_at<=now()) AS dispatch_lag_seconds`);
      queueSamples.push({...queue,checkpoint:await redis.zcard('live:checkpoint:due:v1')});
      rounds++;
      await delay(800);
    } while (performance.now()-started<30000);
    const durationMs=performance.now()-started;
    await until(async()=>{
      const {rows:[state]}=await observer.query(`SELECT
        (SELECT count(*)::int FROM dispatch_jobs WHERE next_run_at<=now()) AS dispatch,
        (SELECT count(*)::int FROM outbox_events WHERE realtime_published_at IS NULL OR push_published_at IS NULL) AS outbox`);
      return state.dispatch===0&&state.outbox===0&&await redis.zcard('live:checkpoint:due:v1')===0;
    },'Dispatch, outbox, or GPS checkpoint backlog did not drain after sustained traffic',45000);
    const final=metrics();
    const after=process.memoryUsage();
    const workerAfter=await workerResourceSamples(workers);
    const summaries=Object.fromEntries(Object.keys(queueSamples[0]).map(
      key=>[key,{max:Math.max(...queueSamples.map(sample=>sample[key])),last:queueSamples.at(-1)[key]}],
    ));
    const cpuDelta=process.cpuUsage(cpu);
    return {rounds,creates,durationMs,queueSamples:queueSamples.length,queues:summaries,backlogDrained:true,
      databasePoolWait:histogramDelta(readHistogram(initial,'database_pool_wait'),readHistogram(final,'database_pool_wait')),
      apiObservedQueries:histogramDelta(readHistogram(initial,'database_query_duration'),readHistogram(final,'database_query_duration')),
      processCpuMicros:cpuDelta,processRssBytes:{initial:heap.rss,final:after.rss},
      workerResources:workerBefore&&workerAfter?workerAfter.map((result,index)=>({
        cpuTicks:result.cpuTicks-workerBefore[index].cpuTicks,rssBytes:result.rssBytes,
      })):null,
    };
  });

  // Keep the actual socket count in evidence after the final workload.
  assert.equal(socketsReport.connected,fixtures.sockets);
}

export function evaluateRc8(scenarios,errors,sockets,testProvider) {
  const required=new Map([
    [names[0],['create','realtimeDelivery','firstOffer','allInitiallyEligibleOffers']],
    [names[1],['accept']],
    [names[2],['read','create','accept','realtimeDelivery','firstOffer']],
    [names[3],['read']],
    [names[4],['read','create','accept']],
  ]);
  const breaches=[];
  for (const [name,metrics] of required) {
    const scenario=scenarios.find(item=>item.name===name);
    for (const metric of metrics) {
      const observed=(scenario?.http[metric]??scenario?.[metric])?.p95Ms??null;
      if (observed===null||observed>=limits[metric]) breaches.push({scenario:name,metric,observed,threshold:limits[metric]});
    }
  }
  const completeness=scenarios.find(item=>item.name===names[0]);
  const sustained=scenarios.find(item=>item.name===names[4]);
  const status=scenarios.length===names.length && scenarios.every(item=>item.status==='PASS') &&
    !errors.length && !breaches.length && sockets.peak===500 && sockets.crossAccountViolations===0 &&
    sockets.protocolErrors===0 && sockets.unexpectedDisconnects===0 &&
    completeness?.missingSocketOffers===0 && sustained?.backlogDrained===true &&
    testProvider.expected>0 && testProvider.observed===testProvider.expected ? 'PASS' : 'FAILED';
  return {thresholds:limits,breaches,status};
}
