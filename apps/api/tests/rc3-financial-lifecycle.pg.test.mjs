import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {NestFactory} from '@nestjs/core';
import {ValidationPipe} from '@nestjs/common';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const url=process.env.TEST_DATABASE_URL;
test('RC4 application, encrypted documents, real onboarding, operational account, booking and settlement', {
  skip:!url&&'Requires isolated PostgreSQL with RC3 migrations',
},async t=>{
  const parsed=new URL(url);
  assert.ok(['127.0.0.1','localhost','[::1]'].includes(parsed.hostname));
  assert.match(parsed.pathname,/^\/tamreedy_test_\w+$/);
  const settings=['DATABASE_URL','JWT_SECRET','NODE_ENV','REALTIME_ENABLED','REDIS_URL','LIVE_LOCATION_REDIS_ENABLED',
    'GUARDIAN_NIGHT_POLICY_ENABLED','LOCATION_POSTGRES_FALLBACK_ENABLED','AUTH_MODE','UPLOADS_DIR','DOCS_ENC_KEY'];
  const original=Object.fromEntries(settings.map(key=>[key,process.env[key]]));
  t.after(()=>{for(const key of settings)if(original[key]===undefined)delete process.env[key];else process.env[key]=original[key];});
  const uploads = await mkdtemp(join(tmpdir(),'tamreedy-rc4-uploads-'));
  t.after(()=>rm(uploads,{recursive:true,force:true}));
  Object.assign(process.env,{UPLOADS_DIR:uploads,DOCS_ENC_KEY:randomBytes(32).toString('hex'),AUTH_MODE:'password',DATABASE_URL:parsed.href,JWT_SECRET:randomBytes(48).toString('hex'),NODE_ENV:'test',
    REALTIME_ENABLED:'false',REDIS_URL:'',LIVE_LOCATION_REDIS_ENABLED:'false',
    LOCATION_POSTGRES_FALLBACK_ENABLED:'true',GUARDIAN_NIGHT_POLICY_ENABLED:'false'});
  const {AppModule}=await import('../dist/app.module.js');
  const {DbService}=await import('../dist/db/db.service.js');
  const {LedgerService}=await import('../dist/wallet/ledger.service.js');
  const app=await NestFactory.create(AppModule,{logger:false,abortOnError:false});
  app.useGlobalPipes(new ValidationPipe({whitelist:true,forbidNonWhitelisted:true,transform:true,transformOptions:{enableImplicitConversion:true}}));
  await app.listen(0,'127.0.0.1');
  t.after(()=>app.close());
  const pool=new pg.Pool({connectionString:url});
  const q=(sql,args=[])=>pool.query(sql,args);
  t.after(async()=>{
    try { await q("UPDATE app_settings SET value='null'::jsonb WHERE key='nurse_financial_default_policy'"); }
    finally { await pool.end(); }
  });
  const base=await app.getUrl();
  const tag=randomUUID();
  const phone=(offset)=>'+999'+(5000000000n+BigInt('0x'+tag.slice(0,8))%4000000000n+BigInt(offset)).toString();
  const admin=(await q(`INSERT INTO users(phone_e164,role) VALUES($1,'ADMIN') RETURNING id`,[phone(0)])).rows[0].id;
  function bearer(user,session) {
    return jwt.sign(session?{dsi:session,sgen:1}:{},process.env.JWT_SECRET,{
      subject:user,issuer:process.env.JWT_ISSUER??'tamreedy-api',audience:process.env.JWT_AUDIENCE??'tamreedy-mobile',expiresIn:'5m'});
  }
  async function request(path,method,body,expected,token=bearer(admin),key=randomUUID()) {
    const response=await fetch(base+path,{method,headers:{authorization:'Bearer '+token,'idempotency-key':key,
        ...(body instanceof FormData ? {} : {'content-type':'application/json'})},
      ...(body === undefined?{}:{body:body instanceof FormData ? body : JSON.stringify(body)})});
    const value=await response.json();
    assert.equal(response.status,expected,String(value.code??value.message??''));
    return value;
  }
  await request('/v1/admin/system-settings/nurse_financial_default_policy','PUT',{enabled:false},200);
  const unconfigured=await request('/v1/admin/nurses/manage','POST',{phone:phone(1),displayName:'ممرض اختبار أول'},201);
  assert.equal(unconfigured.financialStatus,'FINANCIAL_SETUP_REQUIRED');
  const policy={currencyCode:'SYP_NEW',financialModel:'RECEIVABLES',creditLimit:'100'};
  await request('/v1/admin/system-settings/nurse_financial_default_policy','PUT',policy,200);
  const created=await request('/v1/admin/nurses/manage','POST',{phone:phone(2),displayName:'ممرض اختبار ثان'},201);
  assert.equal(created.financialStatus,'FINANCIAL_CONFIGURED');
  await request('/v1/admin/system-settings/nurse_financial_default_policy','PUT',{enabled:false},200);
  const region=(await q(`SELECT a.id AS area_id,a.governorate_id FROM areas a
    JOIN governorates g ON g.id=a.governorate_id WHERE a.active AND g.active LIMIT 1`)).rows[0];
  const document=Buffer.from('%PDF-1.4\nSynthetic RC4 application fixture');
  const multipart=new FormData();
  for (const [field,value] of Object.entries({phone:phone(3),displayName:'ممرض اعتماد اختباري',
    governorateId:region.governorate_id,areaId:region.area_id,docKind:'LICENSE',licenseRef:tag,
    expiresAt:new Date(Date.now()+365*86400000).toISOString(),acceptTerms:'true'})) multipart.append(field,value);
  for (const name of ['idPhoto','document']) multipart.append(name,new Blob([document],{type:'application/pdf'}),name+'.pdf');
  const pending=await request('/v1/auth/nurse-applications','POST',multipart,201);
  const listed=await request('/v1/admin/applications?status=PENDING','GET',undefined,200);
  const files=listed.items.find(item=>item.id===pending.id).documents;
  assert.equal(files.length,2);
  for (const file of files) {
    const response=await fetch(base+'/v1/admin/application-documents/'+file.id+'/download',{headers:{authorization:'Bearer '+bearer(admin)}});
    assert.equal(response.status,200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()),document);
  }
  const approved=await request('/v1/admin/applications/'+pending.id+'/approve','POST',undefined,201);
  assert.equal(approved.financialStatus,'FINANCIAL_SETUP_REQUIRED');
  const nurse=approved.nurseId;
  const financialPath='/v1/admin/nurses/'+nurse+'/financial-accounts';
  const read=()=>request(financialPath,'GET',undefined,200);
  await request(financialPath,'POST',{currencyCode:'USD',financialModel:'PREPAID',creditLimit:'0.00'},201);
  const signedIn=await request('/v1/auth/login','POST',{phone:phone(3),password:approved.account.defaultPassword,deviceId:tag},200);
  const token=(await request('/v1/auth/change-password','POST',{currentPassword:approved.account.defaultPassword,
    newPassword:'Tamreedy!'+randomUUID()},200,signedIn.accessToken)).accessToken;
  const session=jwt.decode(token).dsi;
  const nurseUser=jwt.decode(token).sub;
  assert.equal((await read()).operationalAccount.configured,false);
  assert.equal((await request('/v1/nurse/me/readiness','GET',undefined,200,token)).status,'FINANCIAL_SETUP_REQUIRED');
  assert.equal((await request('/v1/nurse/financial/summary','GET',undefined,200,token)).hasFinancialAccount,false);
  await request('/v1/nurse/me/availability','PUT',{availability:'AVAILABLE'},409,token);
  assert.equal((await request(financialPath,'POST',{...policy,financialModel:'PREPAID'},409)).code,'PREPAID_FUNDING_NOT_AVAILABLE');
  await request(financialPath,'POST',policy,201);
  const initial=(await read()).items.find(item=>item.currency_code==='SYP_NEW');
  assert.equal(initial.credit_limit,'100.00');
  assert.equal(initial.prepaid_balance,'0.00');
  assert.equal(initial.reserved_balance,'0.00');
  const usd=(await read()).items.find(item=>item.currency_code==='USD');
  await request(financialPath+'/USD','PATCH',{expectedVersion:usd.version,financialModel:'PREPAID',
    creditLimit:'0',administrativelyRestricted:true,restrictionReason:'حظر اختباري'},200);
  assert.equal((await read()).operationalAccount.blocked,false);
  await q(`INSERT INTO nurse_financial_accounts(nurse_id,financial_model) VALUES($1,'RECEIVABLES')`,[nurse]);
  const pendingLegacy=await read();
  assert.ok(pendingLegacy.operationalAccount.reasonCodes.includes('LEGACY_RECONCILIATION_REQUIRED'));
  await request('/v1/nurse/me/availability','PUT',{availability:'AVAILABLE'},409,token);
  await request('/v1/admin/nurses/'+nurse+'/financial-reconciliation','POST',{
    currencyCode:'SYP_NEW',expectedVersion:initial.version,evidenceReference:'مستند صفر اختباري '+tag,
  },201);
  assert.equal((await read()).operationalAccount.blocked,false);
  const patient=(await q(`INSERT INTO users(phone_e164,role) VALUES($1,'PATIENT') RETURNING id`,[phone(4)])).rows[0].id;
  const beneficiary=(await q(`INSERT INTO beneficiaries(owner_user_id,display_name,consent_status)
    VALUES($1,'مستفيد اختباري','GRANTED') RETURNING id`,[patient])).rows[0].id;
  const service=(await q(`INSERT INTO services(code,title_ar,price_amount,commission_bps,dispatch_approved,active)
    VALUES($1,'خدمة اختبار مالية',102,3000,true,true) RETURNING id`,[tag])).rows[0].id;
  await request('/v1/admin/nurses/'+nurse+'/skills','PUT',{serviceIds:[service]},200);
  await request('/v1/nurse/me/availability','PUT',{availability:'AVAILABLE'},200,token);
  await request('/v1/nurse/me/location','PUT',{latitude:33.5,longitude:36.25,accuracyMeters:5,
    capturedAt:new Date().toISOString(),sequenceNumber:1,sessionId:session,locationSource:'GPS'},200,token);
  const order=(await request('/v1/requests','POST',{latitude:33.5,longitude:36.25,accuracyMeters:5,
    locationSource:'MANUAL_PIN',addressText:'اختبار دورة الزيارة',beneficiaryId:beneficiary,
    items:[{serviceId:service,quantity:2}],nonEmergencyConfirmed:true},201,bearer(patient))).id;
  const price=(await q('SELECT price_amount FROM care_requests WHERE id=$1',[order])).rows[0].price_amount;
  await q(`INSERT INTO commission_tiers(min_reputation,min_reviews,commission_bps) VALUES(4,0,2500)`);
  const commission=async(baseBps)=> (await q('SELECT * FROM resolve_nurse_commission($1,$2,102)',[nurse,baseBps])).rows[0];
  const resolved=await commission(3000);
  assert.equal(resolved.applied_bps,2500);
  assert.equal(resolved.reservation_amount,'26');
  assert.equal((await commission(0)).reservation_amount,'0');
  const readiness=await request('/v1/nurse/me/readiness?requestId='+order,'GET',undefined,200,token);
  assert.deepEqual(readiness.requestEligibility.reasons,[]);
  const offer=(await q(`INSERT INTO request_offers(request_id,nurse_id,wave_no,expires_at)
    VALUES($1,$2,1,now()+interval '5 minutes') RETURNING id`,[order,nurse])).rows[0].id;
  const offered=await request('/v1/nurse/me/offers','GET',undefined,200,token);
  const quote=offered.find(row=>row.id===offer);
  assert.equal(quote.totalQuantity,2);
  assert.equal(quote.appliedCommissionBps,2500);
  assert.equal(quote.serviceItems.reduce((sum,item)=>sum+item.expectedMinutes,0),quote.totalExpectedMinutes);
  assert.ok(!('address_text' in quote) && !('phone_e164' in quote));
  const accepted=await request('/v1/nurse/offers/'+offer+'/accept','POST',undefined,201,token);
  const booked=(await q('SELECT commission_policy_snapshot FROM request_assignments WHERE id=$1',[accepted.assignmentId])).rows[0];
  assert.equal(booked.commission_policy_snapshot.appliedCommissionBps,2500);
  assert.equal(booked.commission_policy_snapshot.tierId,resolved.tier_id);
  assert.equal(Number(booked.commission_policy_snapshot.reservationAmount),Math.round(Number(price)/4));
  assert.equal(accepted.commissionEstimate.estimatedNurseShare,quote.estimatedNurseShare);

  const db=app.get(DbService),ledger=app.get(LedgerService);
  await db.transaction(async c=>{
    await ledger.postTransaction(c,{transactionType:'TEST_CASH_POSITION',referenceType:'NURSE',referenceId:nurse,
      idempotencyKey:'rc3-fixture:'+tag,currencyCode:'SYP_NEW',legs:[
        {accountId:'CASH_HELD_BY_NURSE:'+nurse,debitAmount:'150.00',creditAmount:0},
        {accountId:'CASH_CLEARING',debitAmount:0,creditAmount:'150.00'},
      ]});
    await c.query('SELECT recompute_nurse_financial_eligibility($1,$2)',[nurse,'SYP_NEW']);
  });
  const ledgerPosition=(await read()).items.find(a=>a.currency_code==='SYP_NEW');
  assert.equal(ledgerPosition.settlement_required,true);
  const settlePath='/v1/admin/dues/'+nurse+'/settle';
  const settlement={currencyCode:'SYP_NEW',direction:'FROM_NURSE',amount:110};
  const key=randomUUID();
  await request(settlePath,'POST',{...settlement,amount:151},409);
  await request(settlePath,'POST',settlement,201,bearer(admin),key);
  await request(settlePath,'POST',settlement,201,bearer(admin),key);
  const positions=(await read()).items;
  const primary=positions.find(a=>a.currency_code==='SYP_NEW'),secondary=positions.find(a=>a.currency_code==='USD');
  assert.equal(primary.balance,'40.00');
  assert.equal(primary.settlement_required,false);
  assert.equal(Number(primary.reserved_balance),Math.round(Number(price)/4));
  assert.equal(primary.prepaid_balance,'0.00');
  assert.equal(Number(secondary.balance),0);
  assert.equal(secondary.prepaid_balance,'0.00');
  const settled=(await q(`SELECT id FROM financial_transactions WHERE idempotency_key=$1`,['nurse-settlement:'+admin+':'+key])).rows[0].id;
  await db.transaction(c=>ledger.reverseTransaction(c,settled,'rc3-reversal:'+tag,admin));
  assert.equal((await read()).items.find(a=>a.currency_code==='SYP_NEW').settlement_required,true);
  const status=(await q('SELECT availability_intent,work_status FROM nurses WHERE id=$1',[nurse])).rows[0];
  assert.equal(status.availability_intent,'AVAILABLE');
  assert.equal((await q('SELECT status FROM request_assignments WHERE id=$1',[accepted.assignmentId])).rows[0].status,'ACTIVE');
  const visit='/v1/nurse/assignments/'+accepted.assignmentId;
  await request(visit+'/depart','POST',undefined,201,token);
  await request(visit+'/arrive','POST',{},201,token);
  await request('/v1/nurse/me/availability','PUT',{availability:'OFFLINE'},200,token);
  assert.equal((await request('/v1/nurse/me/heartbeat','POST',undefined,201,token)).ok,true);
  await request(visit+'/start','POST',undefined,201,token);
  const items=(await q('SELECT id,quantity FROM care_request_items WHERE request_id=$1',[order])).rows;
  for (const item of items) await request('/v1/nurse/requests/'+order+'/items/'+item.id+'/outcome','POST',
    {assignmentId:accepted.assignmentId,operationId:randomUUID(),status:'COMPLETED',
      performedQuantity:item.quantity,actualMinutes:1,note:'تم تنفيذ الإجراء الاصطناعي'},201,token);
  await request('/v1/visits/'+order+'/clinical-notes','POST',{assignmentId:accepted.assignmentId,
    operationId:randomUUID(),expectedVersion:0,clinicalNotes:'ملاحظات زيارة اصطناعية موثقة'},201,token);
  const completed=await request(visit+'/complete','POST',undefined,201,token);
  assert.equal(completed.status,'COMPLETED');
  const nurseState=(await q('SELECT availability_intent,work_status FROM nurses WHERE id=$1',[nurse])).rows[0];
  assert.deepEqual(nurseState,{availability_intent:'OFFLINE',work_status:'OFFLINE'});
  const invoice=(await q('SELECT total_amount,tip_amount FROM invoices WHERE request_id=$1',[order])).rows[0];
  const payable=Number(invoice.total_amount)+Number(invoice.tip_amount);
  assert.ok(payable>2);
  const collectedPosition=Number((await read()).items.find(item=>item.currency_code==='SYP_NEW').balance);
  const toThreshold=99-collectedPosition;
  assert.ok(toThreshold>0);
  await db.transaction(async c=>{
    await ledger.postTransaction(c,{transactionType:'TEST_CASH_POSITION',referenceType:'NURSE',referenceId:nurse,
      idempotencyKey:'rc4-partial-threshold:'+tag,currencyCode:'SYP_NEW',legs:[
        {accountId:'CASH_HELD_BY_NURSE:'+nurse,debitAmount:toThreshold,creditAmount:0},
        {accountId:'CASH_CLEARING',debitAmount:0,creditAmount:toThreshold},
      ]});
    await c.query('SELECT recompute_nurse_financial_eligibility($1,$2)',[nurse,'SYP_NEW']);
  });
  assert.equal((await read()).operationalAccount.blocked,false);
  const cash='/v1/nurse/requests/'+order+'/collect';
  const partialKey=randomUUID();
  const partial=await request(cash,'POST',{amount:2},201,token,partialKey);
  assert.equal(partial.status,'PARTIALLY_PAID');
  assert.equal((await read()).operationalAccount.blocked,true);
  assert.equal((await request(cash,'POST',{amount:2},201,token,partialKey)).replayed,true);
  const events=(await q(`SELECT payload FROM outbox_events WHERE aggregate_id=$1 AND event_type='financial.eligibility_changed'`,[nurse])).rows;
  assert.equal(events.length,1);
  assert.equal(events[0].payload.recipientUserId,nurseUser);
  assert.equal((await request(cash,'POST',{amount:payable-2},201,token)).status,'PAID');
  const finalOwed=Number((await read()).items.find(item=>item.currency_code==='SYP_NEW').balance);
  await request(settlePath,'POST',{currencyCode:'SYP_NEW',direction:'FROM_NURSE',amount:finalOwed},201);
  assert.equal((await read()).operationalAccount.blocked,false);
  const dashboard=await request('/v1/admin/dashboard','GET',undefined,200);
  assert.ok(Number(dashboard.cashCollectedByCurrency.SYP_NEW)>=payable);

  // A previously approved scheduled assignment is rechecked on the day of travel.
  const scheduled=(await q(`INSERT INTO care_requests(requester_user_id,beneficiary_id,service_id,location,
    location_source,address_text,status,price_amount,currency_code,commission_bps,booking_mode)
    VALUES($1,$2,$3,ST_SetSRID(ST_MakePoint(36.25,33.5),4326)::geography,'MANUAL_PIN',
      'موعد اصطناعي','ASSIGNED',100,'SYP_NEW',2000,'SCHEDULED') RETURNING id`,[patient,beneficiary,service])).rows[0].id;
  const reserved=(await q(`INSERT INTO request_assignments(request_id,nurse_id,status,planned_start_at,planned_end_at)
    VALUES($1,$2,'RESERVED',now()+interval '5 minutes',now()+interval '35 minutes') RETURNING id`,[scheduled,nurse])).rows[0].id;
  await q("UPDATE nurses SET work_status='RESERVED' WHERE id=$1",[nurse]);
  await q(`INSERT INTO financial_reservations(account_id,nurse_id,reference_id,amount,prepaid_amount,credit_amount,currency_code,currency_account_id,status)
    VALUES($1,$2,$3,20,0,20,'SYP_NEW',$4,'HELD')`,['NURSE_FINANCIAL:'+nurse+':SYP_NEW',nurse,scheduled,initial.id]);
  const departure='/v1/nurse/assignments/'+reserved+'/depart';
  await q("UPDATE nurse_credentials SET expires_at=now()-interval '1 day' WHERE nurse_id=$1",[nurse]);
  const expired=await request(departure,'POST',undefined,409,token);
  assert.equal(expired.code,'LICENSE_MISSING_OR_EXPIRED');
  assert.equal(expired.recoveryAction,'CONTACT_SUPPORT_FOR_REASSIGNMENT');
  await q("UPDATE nurse_credentials SET expires_at=now()+interval '1 day' WHERE nurse_id=$1",[nurse]);
  process.env.GUARDIAN_NIGHT_POLICY_ENABLED='true';
  await q(`INSERT INTO safety_visit_reviews(request_id,assessed_by,decision,basis,reference,effective_until)
    VALUES($1,$2,'HOLD','REASSESSMENT','synthetic',now()+interval '1 hour')`,[scheduled,admin]);
  const safety=await request(departure,'POST',undefined,409,token);
  assert.equal(safety.code,'SAFETY_POLICY_RESTRICTED');
  assert.equal((await request('/v1/requests/'+scheduled,'GET',undefined,200,bearer(patient))).departure_review_required,true);
  await q(`INSERT INTO safety_visit_reviews(request_id,assessed_by,decision,basis,reference,effective_until)
    VALUES($1,$2,'CLEAR','REASSESSMENT','synthetic-clear',now()+interval '1 hour')`,[scheduled,admin]);
  process.env.GUARDIAN_NIGHT_POLICY_ENABLED='false';
  assert.equal((await request(departure,'POST',undefined,201,token)).status,'EN_ROUTE');
  assert.equal((await q('SELECT count(*)::int AS count FROM financial_reservations WHERE reference_id=$1',[scheduled])).rows[0].count,1);
});
