import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {buildPglite} from './helpers/migrated-pglite.mjs';
import {PatientSupportService} from '../dist/chat/patient-support.service.js';
import {PatientSupportController} from '../dist/chat/patient-support.controller.js';
import {ChatService} from '../dist/chat/chat.service.js';
import {ChatController} from '../dist/chat/chat.controller.js';
import {TrustController} from '../dist/trust/trust.controller.js';
import {TrustService} from '../dist/trust/trust.service.js';
import {PatientRecordService} from '../dist/admin/patient-record.service.js';
import {notifyMarketplaceNurses} from '../dist/marketplace/marketplace-notifications.js';

test('patient support, permissions, medical consent and actual receipts', async t => {
  const {db,pg} = await buildPglite();
  t.after(()=>pg.close());
  const row = async (sql, params) => (await db.query(sql,params)).rows[0];
  const user = async (phone,role,name) => (await row('INSERT INTO users(phone_e164,role,display_name) VALUES($1,$2,$3) RETURNING id',[phone,role,name])).id;
  const patient = await user('+963911020100','PATIENT','المريض أ');
  const other = await user('+963911020101','PATIENT','المريض ب');
  const admin = await user('+963911020102','ADMIN','الدعم الفني');
  const nurseUser = await user('+963911020103','NURSE','الممرض');
  const nurse = await row('INSERT INTO nurses(user_id,verified) VALUES($1,true) RETURNING id',[nurseUser]);
  const beneficiary = await row("INSERT INTO beneficiaries(owner_user_id,display_name,consent_status,emergency_contact_phone) VALUES($1,'المستفيد','GRANTED','+963911020111') RETURNING id",[patient]);
  const service = await row("INSERT INTO services(code,title_ar,price_amount) VALUES('RECORD_TEST','تبديل ضماد',100) RETURNING id");
  const request = await row(`INSERT INTO care_requests(requester_user_id,beneficiary_id,service_id,location,location_source,
    address_text,price_amount,currency_code,commission_bps,status,booking_mode,open_expires_at)
    VALUES($1,$2,$3,1,'MANUAL_PIN','عنوان خاص',100,'SYP_NEW',2000,'OPEN_FOR_PROPOSALS','OPEN',now()+interval '1 hour') RETURNING id`,
  [patient,beneficiary.id,service.id]);
  const support = new PatientSupportService(db);
  const chat = new ChatService(db);
  const app = new ChatController(chat,support);
  const inbox = new PatientSupportController(support);
  const records = new PatientRecordService(db);
  const trust = new TrustController(new TrustService(db));

  await t.test('unassigned conversation routes to support and is isolated from other accounts',async()=>{
    const opened = await app.openVisitConversation({user:{id:patient,role:'PATIENT'}},request.id);
    assert.equal(opened.type,'SUPPORT');
    assert.equal((await support.open(patient)).id,opened.id);
    await assert.rejects(app.openVisitConversation({user:{id:other,role:'PATIENT'}},request.id), {status:403});
    await assert.rejects(chat.getMessages(other,opened.id), {status:403});
    assert.throws(()=>inbox.inbox({user:{id:other,role:'PATIENT'}}), {status:403});
    await chat.sendMessage(patient,opened.id,{content:'أحتاج مساعدة'});
    assert.equal((await support.inbox('1020100',1)).items[0].display_name,'المريض أ');
    assert.equal((await support.inbox('1020100',1)).items[0].awaiting_reply,true);
    const key = randomUUID();
    assert.equal((await support.reply(admin,opened.id,'كيف نساعدك؟',key)).replayed,false);
    assert.equal((await support.reply(admin,opened.id,'كيف نساعدك؟',key)).replayed,true);
    const messages = await support.messages(admin,opened.id);
    assert.deepEqual(messages.items.map(m=>m.content),['أحتاج مساعدة','كيف نساعدك؟']);
    assert.equal((await chat.getMessages(patient,opened.id))[1].sender_role,'ADMIN');
    const event = await row(`SELECT payload FROM outbox_events WHERE event_type='chat.message' AND aggregate_id=$1`,[opened.id]);
    assert.equal(event.payload.recipientUserId,patient);
    assert.equal('snippet' in event.payload,false);
  });

  await t.test('market notification targets only eligible nurses and contains no patient information', async()=>{
    const notify = () => db.transaction(c=>notifyMarketplaceNurses(c,request.id));
    await notify();
    assert.equal((await row('SELECT count(*)::int AS count FROM outbox_events WHERE aggregate_id=$1',[request.id])).count,0);
    await db.query(`INSERT INTO nurse_credentials(nurse_id,license_ref,expires_at,approved,review_status)
      VALUES($1,'TEST-REF',now()+interval '1 year',true,'APPROVED')`,[nurse.id]);
    await db.query('INSERT INTO nurse_skills(nurse_id,service_id,approved) VALUES($1,$2,true)',[nurse.id,service.id]);
    await db.query(`INSERT INTO nurse_financial_currency_accounts(nurse_id,currency_code,financial_model,credit_limit)
      VALUES($1,'SYP_NEW','RECEIVABLES',1000)`,[nurse.id]);
    await notify();
    const event = await row('SELECT payload FROM outbox_events WHERE aggregate_id=$1',[request.id]);
    assert.equal(event.payload.recipientUserId,nurseUser);
    assert.equal('address' in event.payload,false);
  });

  await t.test('nurse support messages use the nurse inbox and remain private', async()=>{
    const requestContext = {user:{id:nurseUser,role:'NURSE'}};
    const thread = await inbox.open(requestContext);
    assert.equal((await inbox.open(requestContext)).id,thread.id);
    await assert.rejects(chat.getMessages(patient,thread.id),{status:403});
    await chat.sendMessage(nurseUser,thread.id,{content:'لم يظهر الطلب لدي'});
    const result = await support.inbox('1020103',1);
    assert.equal(result.items[0].owner_role,'NURSE');
    assert.equal(result.items[0].awaiting_reply,true);
    await support.reply(admin,thread.id,'نراجع الطلب الآن',randomUUID());
    assert.deepEqual((await support.messages(admin,thread.id)).items.map(m=>m.from_user),[true,false]);
    const {payload} = await row('SELECT payload FROM outbox_events WHERE aggregate_id=$1',[thread.id]);
    assert.equal(payload.recipientUserId,nurseUser);
    assert.equal(payload.recipientRole,'NURSE');
    assert.equal(payload.targetApp,'NURSE_APP');
  });

  await t.test('complaints are real, private to the reporter, idempotent and auditable', async()=>{
    const context = (id,role) => ({user:{id,role}});
    const details = {reportType:'CLINICAL_COMPLAINT',title:'متابعة الزيارة',description:'تأخر الموعد',
      clientSubmissionId:randomUUID(),requestId:request.id};
    assert.deepEqual((await trust.listReports(context(admin,'ADMIN'),undefined,undefined,'','1')).items,[]);
    await assert.rejects(trust.submitReport(context(other,'PATIENT'),details),{status:404});
    const complaint = await trust.submitReport(context(patient,'PATIENT'),details);
    assert.equal((await trust.submitReport(context(patient,'PATIENT'),details)).id,complaint.id);
    await assert.rejects(trust.submitReport(context(patient,'PATIENT'),{...details,title:'عنوان مختلف'}),{status:409});
    assert.deepEqual((await trust.myReports(context(other,'PATIENT'))).items,[]);
    assert.equal((await trust.myReports(context(patient,'PATIENT'))).items[0].id,complaint.id);
    await assert.rejects(trust.listReports(context(patient,'PATIENT')),{status:403});
    const reports = await trust.listReports(context(admin,'ADMIN'),'OPEN',undefined,'متابعة','1');
    assert.equal(reports.items[0].reporter_name,'المريض أ');
    assert.equal(reports.counts.open,1);
    await assert.rejects(trust.triageReport(context(admin,'ADMIN'),complaint.id,{status:'RESOLVED'}),{status:400});
    await trust.triageReport(context(admin,'ADMIN'),complaint.id,{status:'INVESTIGATING',expectedStatus:'OPEN'});
    await assert.rejects(trust.triageReport(context(admin,'ADMIN'),complaint.id,{
      status:'RESOLVED',expectedStatus:'OPEN',resolutionNote:'تم التحقق',
    }),{status:409});
    await trust.triageReport(context(admin,'ADMIN'),complaint.id,{
      status:'RESOLVED',expectedStatus:'INVESTIGATING',resolutionNote:'تم التحقق',
    });
    assert.equal((await trust.myReports(context(patient,'PATIENT'))).items[0].status,'RESOLVED');
    const retried = await trust.submitReport(context(patient,'PATIENT'),details);
    assert.equal(retried.status,'RESOLVED');
    assert.equal('resolution_note' in retried,false);
    assert.equal((await row('SELECT resolved_by FROM user_reports WHERE id=$1',[complaint.id])).resolved_by,admin);
    const audit = await row('SELECT count(*)::int AS count FROM audit_log WHERE target_id=$1',[complaint.id]);
    assert.equal(audit.count,3);
  });

  await t.test('profile counts requests and distinguishes confirmed payments and evaluations', async()=>{
    const assignment = await row('INSERT INTO request_assignments(request_id,nurse_id) VALUES($1,$2) RETURNING id',[request.id,nurse.id]);
    const visit = await row('INSERT INTO visits(assignment_id) VALUES($1) RETURNING id',[assignment.id]);
    await db.query(`INSERT INTO invoices(request_id,visit_id,status,currency_code,subtotal,discount_amount,surcharge_amount,
      distance_fee,tax_amount,total_amount,paid_amount,pricing_snapshot) VALUES($1,$2,'PARTIALLY_PAID','SYP_NEW',100,0,0,0,0,100,40,'{}')`,[request.id,visit.id]);
    await db.query(`INSERT INTO cash_collections(visit_id,collector_nurse_id,amount,status,idempotency_key,payload_digest,
      received_amount,applied_amount,change_amount) VALUES($1,$2,40,'CONFIRMED',$3,repeat('a',64),50,40,10)`,[visit.id,nurse.id,randomUUID()]);
    await db.query(`INSERT INTO visit_reviews(visit_id,reviewer_user_id,reviewer_role,stars) VALUES($1,$2,'PATIENT',4)`,[visit.id,patient]);
    assert.equal((await records.summary(admin,patient)).profile.requests_count,1);
    const payment = (await records.requests(admin,patient)).items[0];
    assert.equal(payment.paid_amount,'40.00');assert.equal(payment.outstanding,'60.00');assert.equal(payment.stars,4);
    assert.equal(payment.receipts[0].status,'CONFIRMED');
    assert.equal(payment.receipts[0].received,'50.00');
    assert.equal(payment.receipts[0].change,'10.00');
    assert.deepEqual((await records.requests(admin,other)).items,[]);
    const health = await records.health(admin,patient,beneficiary.id,'متابعة بلاغ المريض',1);
    assert.equal(health.profile.emergency_contact_phone,'+963911020111');
    assert.equal((await row('SELECT count(*)::int AS count FROM health_record_access_audit WHERE beneficiary_id=$1',[beneficiary.id])).count,3);
    await assert.rejects(records.health(admin,other,beneficiary.id,'متابعة بلاغ المريض',1),{status:404});
    await db.query("UPDATE beneficiaries SET consent_status='REVOKED' WHERE id=$1",[beneficiary.id]);
    await assert.rejects(records.health(admin,patient,beneficiary.id,'متابعة بلاغ المريض',1),{status:404});
  });
});
