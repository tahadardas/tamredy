import test from 'node:test';
import assert from 'node:assert/strict';
import {assertAssignmentReservation} from '../dist/wallet/financial-reservations.service.js';

const input={assignmentId:'assignment-1',requestId:'request-1',nurseId:'nurse-1',currencyCode:'SYP_NEW',
  snapshot:{currencyCode:'SYP_NEW',reservationAmount:'0.00'}};
const zero={nurse_id:input.nurseId,reference_id:input.requestId,currency_code:'SYP_NEW',
  status:'HELD',amount:'0.00',prepaid_amount:'0',credit_amount:'0.0'};
const query=(direct,legacy=[])=>{
  const statements=[];
  return {statements,async query(sql) {
    statements.push(sql);
    return {rows:statements.length===1 ? direct : legacy};
  }};
};
const integrity=error=>error.response?.code==='FINANCIAL_RESERVATION_INTEGRITY_ERROR';

test('active reservation verification allows exact zero and split funding in minor units',async()=>{
  for (let amount=0;amount<80;amount++) {
    for (let prepaid=0;prepaid<=amount;prepaid++) {
      const decimal=value=>(value/100).toFixed(2);
      const direct={...zero,amount:decimal(amount),prepaid_amount:decimal(prepaid),credit_amount:decimal(amount-prepaid)};
      await assertAssignmentReservation(query([direct]),{...input,snapshot:{...input.snapshot,reservationAmount:decimal(amount)}});
    }
  }
});

test('missing, released, mis-split and cross-currency holds fail closed',async()=>{
  for (const rows of [[],[zero,zero],[{...zero,status:'RELEASED'}],[{...zero,currency_code:'USD'}],
    [{...zero,nurse_id:'another-nurse'}],[{...zero,reference_id:'another-request'}],
    [{...zero,prepaid_amount:'0.01'}],[{...zero,amount:'1.00',credit_amount:'1.00'}]]) {
    await assert.rejects(assertAssignmentReservation(query(rows),input),integrity);
  }
  const legacy=query([], [zero]);
  await assertAssignmentReservation(legacy,input);
  assert.match(legacy.statements[1],/assignment_id IS NULL/);
  assert.match(legacy.statements[1],/SELECT count\(\*\) FROM request_assignments/);
  const released=query([{...zero,status:'RELEASED'}], [zero]);
  await assert.rejects(assertAssignmentReservation(released,input),integrity);
  assert.equal(released.statements.length,1);
});
