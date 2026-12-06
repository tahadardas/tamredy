import assert from 'node:assert/strict';
import test from 'node:test';
import {doDispatch} from '../src/dispatch.ts';

// The eligibility functions replan their commission query for every nurse under the default
// plan cache mode; the dispatch transaction must ask for a reusable generic plan instead.
test('the dispatch transaction uses generic plans for its own statements only', async () => {
  const statements=[];
  const client={
    query:async sql=>{statements.push(String(sql).trim().split(/\s+/).slice(0,4).join(' '));return {rowCount:0,rows:[]};},
    release(){},
  };
  assert.equal(await doDispatch({connect:async()=>client},3),false);
  assert.deepEqual(statements.slice(0,2),['BEGIN','SET LOCAL plan_cache_mode=force_generic_plan']);
  assert.equal(statements.at(-1),'COMMIT');
});
