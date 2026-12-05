import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';

export function stats(samples) {
  const ordered=[...samples].sort((a,b)=>a-b);
  const at=fraction=>ordered.length?Number(ordered[Math.ceil(fraction*ordered.length)-1].toFixed(3)):null;
  return {count:ordered.length,p50Ms:at(.50),p95Ms:at(.95),p99Ms:at(.99)};
}

export async function inBatches(values, size, operation) {
  const results=[];
  for(let offset=0;offset<values.length;offset+=size) {
    const batch = await Promise.allSettled(values.slice(offset,offset+size).map(operation));
    for (const result of batch) {
      if (result.status==='rejected') throw result.reason;
      results.push(result.value);
    }
  }
  return results;
}

export async function until(predicate, description, timeout=20_000) {
  const deadline=performance.now()+timeout;
  do {
    const result=await predicate();
    if(result) return result;
    await delay(50);
  } while(performance.now()<deadline);
  throw new Error(description);
}

// Engine.IO 4 / Socket.IO client over the actual network. The timer exits on connection or terminal failure.
export function openLiveSocket(base, identity, report, onEvent) {
  const url=new URL('/socket.io/?EIO=4&transport=websocket',base);
  url.protocol='ws:';
  const socket=new WebSocket(url);
  const start=performance.now();
  let authenticated=false;
  let closing=false;
  let closed=false;
  let failConnection;
  const eventIds=new Set();
  const scopedEvents=new Set(['request.assigned','offer.created','offer.closed','offer.expired','tracking.updated','chat.message','payment.invoice_adjusted']);
  const ready=new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Socket authentication timed out')),12_000);
    failConnection=reason=>{clearTimeout(timer);reject(new Error(reason));};
    socket.addEventListener('message',({data})=>{
      try {
        const packet=String(data);
        if(packet.startsWith('0')) socket.send('40/live,'+JSON.stringify({token:identity.token,appType:identity.appType}));
        else if(packet==='2') socket.send('3');
        else if(packet.startsWith('41/live,')) socket.close();
        else if(packet.startsWith('42/live,')) {
          const [event,payload]=JSON.parse(packet.slice('42/live,'.length));
          if(event==='connected'&&!authenticated) {
            authenticated=true;
            report.connections.push(performance.now()-start);
            report.peak=Math.max(report.peak,++report.connected);
            clearTimeout(timer);
            resolve();
          } else if(event==='connection.rejected') failConnection('Gateway rejected a valid fixture session');
          else if(payload?.recipientUserId||scopedEvents.has(event)) {
            if(payload?.recipientUserId!==identity.userId ||
                payload.recipientRole!==identity.role || payload.targetApp!==identity.appType) {
              report.crossAccountViolations++;
              return;
            }
            if(payload.eventId&&eventIds.has(payload.eventId)) {
              report.duplicateDeliveries++;
              return;
            }
            if(payload.eventId) eventIds.add(payload.eventId);
            onEvent(event,payload,identity,performance.now(),Date.now());
          }
        }
      } catch {
        report.protocolErrors++;
        if(!authenticated) failConnection('Malformed socket packet during authentication');
      }
    });
  });
  const done=new Promise(resolve=>{
    socket.addEventListener('error',()=>{
      if(!authenticated) failConnection('WebSocket transport error');
    });
    socket.addEventListener('close',()=>{
      if(!authenticated) failConnection('WebSocket closed before authentication');
      if(authenticated) report.connected--;
      if(!closing) report.unexpectedDisconnects++;
      closed=true;
      resolve();
    });
  });
  ready.catch(()=>{});
  return {ready,close(){
    closing=true;
    if(!closed) socket.close();
    return done;
  }};
}

export const loadThresholds=Object.freeze({
  read:300,create:500,accept:300,realtimeDelivery:1000,firstOffer:1000,allInitiallyEligibleOffers:2000,
});

export function evaluate(scenarios, errors, sockets, testProvider) {
  const thresholds=loadThresholds;
  const breaches=[];
  for(const scenario of scenarios) {
    for(const [metric,threshold] of Object.entries(thresholds)) {
      const observed=(scenario.http[metric]??scenario[metric])?.p95Ms??null;
      if(observed===null || observed>=threshold) breaches.push({scenario:scenario.name,metric,observed,threshold});
    }
  }
  assert.ok(testProvider.expected>0,'Expected at least one test-provider delivery');
  const status=scenarios.length===1 && !errors.length && !breaches.length &&
    sockets.peak===500 && sockets.crossAccountViolations===0 &&
    sockets.protocolErrors===0 && sockets.unexpectedDisconnects===0 &&
    scenarios.every(level=>level.duplicateAssignments===0&&level.duplicateReservations===0&&level.missingSocketOffers===0) &&
    testProvider.observed===testProvider.expected ? 'PASS' : 'FAILED';
  return {thresholds,breaches,status};
}
