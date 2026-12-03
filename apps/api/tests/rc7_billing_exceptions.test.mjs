import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {buildPglite} from './helpers/migrated-pglite.mjs';
import {BillingExceptionsService,recordUnresolvedTravel,travelCorrection} from '../dist/pricing/billing-exceptions.service.js';
import {NO_FEES} from '../dist/pricing/pricing.js';
import {LedgerService} from '../dist/wallet/ledger.service.js';

const policy={roundingStep:10,travelDistanceStatus:'UNRESOLVED',
  fees:{...NO_FEES,distanceEnabled:true,perKm:3,freeKm:0,maxDistanceFee:0,taxEnabled:true,taxPercent:10}};

test('travel correction preserves the published pricing and balances even when rounding decreases',()=>{
  for (const distanceMeters of [0,1000,2000,3000,3500,10000,50000]) {
    const result=travelCorrection({subtotal:'99.00',discount_amount:'0',tax_amount:'10',total_amount:'110',
      distance_fee:'0',pricing_snapshot:policy,distanceMeters});
    assert.equal(result.due,result.distance+result.tax+result.rounding);
    assert.ok(result.due>=0);
  }
  assert.throws(()=>travelCorrection({subtotal:'99.00',discount_amount:'0',tax_amount:'10',total_amount:'120',
    distance_fee:'0',pricing_snapshot:policy,distanceMeters:1000}),{status:409});
});

test('review does not charge without recorded evidence, and ledger correction is idempotent',async t=>{
  const {pg,db}=await buildPglite();
  t.after(()=>pg.close());
  const insert=async (sql,params=[])=>(await db.query(sql,params)).rows[0].id;
  const admin=await insert("INSERT INTO users(phone_e164,role) VALUES('+963911990101','ADMIN') RETURNING id");
  const user=await insert("INSERT INTO users(phone_e164,role) VALUES('+963911990102','NURSE') RETURNING id");
  const patient=await insert("INSERT INTO users(phone_e164,role) VALUES('+963911990103','PATIENT') RETURNING id");
  const nurse=await insert('INSERT INTO nurses(user_id) VALUES($1) RETURNING id',[user]);
  const beneficiary=await insert("INSERT INTO beneficiaries(owner_user_id,display_name) VALUES($1,'مستفيد') RETURNING id",[patient]);
  const service=await insert("INSERT INTO services(code,title_ar,price_amount) VALUES('RC7_FEE_TEST','خدمة',99) RETURNING id");
  const request=await insert(`INSERT INTO care_requests(requester_user_id,beneficiary_id,service_id,location,
    location_source,address_text,price_amount,currency_code,commission_bps,amount_due,distance_fee,tax_amount,
    nurse_earning,owed_to_company) VALUES($1,$2,$3,0,'MANUAL_PIN','عنوان',99,'SYP_NEW',0,110,0,10,99,11) RETURNING id`,
    [patient,beneficiary,service]);
  const assignment=await insert("INSERT INTO request_assignments(request_id,nurse_id,status) VALUES($1,$2,'RELEASED') RETURNING id",[request,nurse]);
  const visit=await insert('INSERT INTO visits(assignment_id) VALUES($1) RETURNING id',[assignment]);
  const invoice=await insert(`INSERT INTO invoices(request_id,visit_id,status,currency_code,subtotal,
    discount_amount,surcharge_amount,distance_fee,tax_amount,total_amount,pricing_snapshot)
    VALUES($1,$2,'ISSUED','SYP_NEW',99,0,0,0,10,110,$3::jsonb) RETURNING id`,[request,visit,JSON.stringify(policy)]);
  for (let attempt=0;attempt<2;attempt++) await db.transaction(c=>recordUnresolvedTravel(c,visit,assignment,invoice));
  const pending=await db.query('SELECT id FROM billing_exceptions WHERE invoice_id=$1',[invoice]);
  assert.equal(pending.rows.length,1);
  const id=pending.rows[0].id, key=randomUUID();
  const review=new BillingExceptionsService(db,new LedgerService());
  await assert.rejects(review.resolve(admin,id,'VERIFIED_DISTANCE','مراجعة',key),{status:409});
  await db.query("INSERT INTO assignment_travel_distances(assignment_id,distance_m,snapshot) VALUES($1,2500,'{}')",[assignment]);
  const verified=await review.resolve(admin,id,'VERIFIED_DISTANCE','مسافة مثبتة',key);
  assert.equal(verified.replayed,false);
  assert.equal((await review.resolve(admin,id,'VERIFIED_DISTANCE','مسافة مثبتة',key)).replayed,true);
  await assert.rejects(review.resolve(admin,id,'WAIVE','سبب مختلف',key),{status:409});
  const journal=(await db.query(`SELECT count(DISTINCT t.id)::int count,
    sum(e.debit_amount)::text debit,sum(e.credit_amount)::text credit,min(e.currency) currency
    FROM financial_transactions t JOIN financial_ledger_entries e ON e.transaction_id=t.id
    WHERE t.transaction_type='INVOICE_TRAVEL_ADJUSTMENT' AND t.reference_id=$1::text`,[invoice])).rows[0];
  assert.equal(journal.count,1);
  assert.equal(journal.debit,journal.credit);
  assert.equal(journal.currency,'SYP_NEW');
});
