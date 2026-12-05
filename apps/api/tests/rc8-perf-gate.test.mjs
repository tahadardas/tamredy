import assert from 'node:assert/strict';
import test from 'node:test';
import {evaluateRc8} from '../scripts/rc8-load-scenarios.mjs';

const metric={count:42,p50Ms:1,p95Ms:2,p99Ms:3};
const scenarios=()=>[
  {name:'delivery-completeness',status:'PASS',http:{create:metric},realtimeDelivery:metric,
    firstOffer:metric,allInitiallyEligibleOffers:metric,missingSocketOffers:0},
  {name:'atomic-assignment',status:'PASS',http:{accept:metric},pushTerminal:{sent:1,closed_without_push:29}},
  {name:'mixed-runtime',status:'PASS',http:{read:metric,create:metric,accept:metric},realtimeDelivery:metric,firstOffer:metric},
  {name:'shared-network',status:'PASS',http:{read:metric}},
  {name:'sustained-load',status:'PASS',http:{read:metric,create:metric,accept:metric},backlogDrained:true},
];
const sockets={peak:500,crossAccountViolations:0,protocolErrors:0,unexpectedDisconnects:0};
const provider={expected:1500,observed:1500};

test('RC8 performance gates require complete delivery only for the open-offer cohort',()=>{
  assert.equal(evaluateRc8(scenarios(),[],sockets,provider).status,'PASS');
  assert.equal(evaluateRc8(scenarios(),[],sockets,{...provider,observed:1499}).status,'FAILED');
});

test('missing data, boundary misses and operational failures cannot pass the RC8 performance gate',()=>{
  for (const [result,label] of [
    [evaluateRc8(scenarios().slice(1),[],sockets,provider),'missing delivery run'],
    [evaluateRc8(scenarios(),[{httpStatus:429}],sockets,provider),'unexpected 429'],
    [evaluateRc8(scenarios(),[],{...sockets,crossAccountViolations:1},provider),'cross-account message'],
    [evaluateRc8(scenarios().map(item=>item.name==='atomic-assignment'
      ? {...item,http:{accept:{...metric,p95Ms:300}}}:item),[],sockets,provider),'exact threshold boundary'],
  ]) assert.equal(result.status,'FAILED',label);
});
