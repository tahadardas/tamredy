import assert from 'node:assert/strict';
import test from 'node:test';
import {coalesce} from '../dist/realtime/coalesce.js';
import {RequestIdentityService} from '../dist/auth/request-identity.service.js';

test('lookups of one turn share a query and nothing is cached between turns',async()=>{
  let calls=0,revoked=false;
  const lookup=coalesce(async keys=>{calls++;return keys.map(key=>revoked?null:key);});
  assert.deepEqual(await Promise.all([lookup('a'),lookup('b')]),['a','b']);
  assert.equal(calls,1);
  revoked=true;
  assert.equal(await lookup('a'),null);
  assert.equal(calls,2);
});

test('a failed or short batch rejects every waiter',async()=>{
  const failing=coalesce(async()=>{throw new Error('down');});
  await Promise.all([assert.rejects(failing(1),/down/),assert.rejects(failing(2),/down/)]);
  const short=coalesce(async()=>[]);
  await assert.rejects(short(1),/COALESCED_LOOKUP_INCOMPLETE/);
});

test('batched identity rows are returned only to their own recipient',async()=>{
  const a='11111111-1111-4111-8111-111111111111', b='22222222-2222-4222-8222-222222222222';
  const identity=new RequestIdentityService({async query(){
    return {rows:[{id:a,active_session:'sa'},{id:b,active_session:'sb'}]};
  }});
  const [first,second,unknown]=await identity.loadIdentityRowsBatch([
    {userId:a,sessionIds:['sa']},{userId:b,sessionIds:['sb']},{userId:'33333333-3333-4333-8333-333333333333',sessionIds:[]}]);
  assert.deepEqual(first.map(r=>r.active_session),['sa']);
  assert.deepEqual(second.map(r=>r.active_session),['sb']);
  assert.deepEqual(unknown,[]);
});
