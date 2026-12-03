import assert from 'node:assert/strict';
import test from 'node:test';
import { RequestRecordController } from '../dist/admin/request-record.controller.js';
import { RequestRecordService } from '../dist/admin/request-record.service.js';
import { cancelRequest } from '../dist/requests/cancellation.service.js';
import { buildPglite } from './helpers/migrated-pglite.mjs';
import { configureBilling } from './helpers/billing-fixture.mjs';

test('only an admin may close a stalled visit with no delivered service, billing or unresolved safety case', async t => {
  const { pg, db } = await buildPglite();
  t.after(() => pg.close());
  const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
  const user = async (phone, role) => (await one(
    "INSERT INTO users(phone_e164,role,display_name) VALUES($1,$2,'حساب اختبار') RETURNING id",
    [phone,role])).id;
  const admin = await user('+963911111181','ADMIN');
  const patient = await user('+963911111182','PATIENT');
  const nurseUser = await user('+963911111183','NURSE');
  const nurse = (await one('INSERT INTO nurses(user_id) VALUES($1) RETURNING id',[nurseUser])).id;
  const beneficiary = (await one(`INSERT INTO beneficiaries(owner_user_id,display_name,consent_status)
    VALUES($1,'المستفيد','GRANTED') RETURNING id`,[patient])).id;
  const service = (await one(`INSERT INTO services(code,title_ar,price_amount)
    VALUES('STALLED_TEST','تبديل ضماد',100) RETURNING id`)).id;
  const request = async status => (await one(`INSERT INTO care_requests(
    requester_user_id,beneficiary_id,service_id,location,location_source,address_text,
    price_amount,currency_code,commission_bps,status
  ) VALUES($1,$2,$3,33.5,'MANUAL_PIN','دمشق',100,'SYP_NEW',100,$4) RETURNING id`,
    [patient,beneficiary,service,status])).id;
  const records = new RequestRecordService(db);
  const {dispatch} = configureBilling(db);
  const controller = new RequestRecordController(records,dispatch);
  const reason = 'تحقّق المشرف من توقف الطلب وعدم تقديم الخدمة';

  const active = await request('IN_SERVICE');
  const assignment = (await one(`INSERT INTO request_assignments(request_id,nurse_id)
    VALUES($1,$2) RETURNING id`,[active,nurse])).id;
  await db.query('INSERT INTO visits(assignment_id,arrived_at,started_at) VALUES($1,now(),now())',[assignment]);
  const session = (await one('INSERT INTO safety_sessions(assignment_id) VALUES($1) RETURNING id',[assignment])).id;
  await db.query(`INSERT INTO safety_checkins(session_id,remind_at,deadline_at)
    VALUES($1,now(),now()+interval '1 minute')`,[session]);
  assert.throws(() => controller.closeStalled({user:{id:patient,role:'PATIENT'}},active,
    {reason,expectedVersion:1},'unauthorized'));
  await assert.rejects(db.transaction(c => cancelRequest(c,patient,active,{})), {response:{code:'EARLY_TERMINATION_REQUIRED'}});
  await assert.rejects(db.query(`UPDATE care_requests SET status='CANCELLED',version=version+1 WHERE id=$1`,[active]), /REQUEST_STATUS_TRANSITION_NOT_ALLOWED/);
  await assert.rejects(records.closeStalled(admin,active,reason,2,'stale'), {response:{code:'REQUEST_STATE_CHANGED'}});

  const result = await records.closeStalled(admin,active,reason,1,'active');
  assert.equal(result.status,'CANCELLED');
  assert.equal(result.commitmentImpact,false);
  assert.equal((await records.closeStalled(admin,active,reason,1,'active')).replayed,true);
  await assert.rejects(records.closeStalled(admin,active,'سبب مختلف',1,'active'),
    {response:{code:'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD'}});
  assert.deepEqual(await one(`SELECT a.status,a.reason,v.outcome,ss.checked_out_at IS NOT NULL AS checked_out
    FROM request_assignments a JOIN visits v ON v.assignment_id=a.id JOIN safety_sessions ss ON ss.assignment_id=a.id
    WHERE a.id=$1`,[assignment]), {status:'RELEASED',reason:'ADMIN_STALLED_REQUEST_CLOSED',outcome:'NOT_PERFORMED',checked_out:true});
  assert.equal((await one('SELECT state FROM safety_checkins WHERE session_id=$1',[session])).state,'CANCELLED');
  assert.deepEqual(await one(`SELECT actor_kind,actor_user_id,reason FROM request_status_transitions WHERE request_id=$1`,[active]),
    {actor_kind:'ADMIN',actor_user_id:admin,reason:'ADMIN_STALLED_REQUEST_CLOSED'});
  assert.equal((await one("SELECT detail FROM audit_log WHERE target_id=$1 AND action='request.cancelled'",[active])).detail.administrativeReason,reason);
  assert.equal((await one("SELECT count(*)::int AS count FROM outbox_events WHERE aggregate_id=$1 AND event_type='request.cancelled'",[active])).count,2);
  assert.equal((await one('SELECT count(*)::int AS count FROM invoices WHERE request_id=$1',[active])).count,0);

  for (const status of ['ASSIGNED','EN_ROUTE','ARRIVED','ESCALATED']) {
    const id = await request(status);
    assert.equal((await records.closeStalled(admin,id,reason,1,status)).status,'CANCELLED');
  }
  const billed = await request('IN_SERVICE');
  await db.query("UPDATE care_requests SET payment_status='DUE',amount_due=100,billed_at=now() WHERE id=$1",[billed]);
  await assert.rejects(records.closeStalled(admin,billed,reason,1,'billed'),
    {response:{code:'STALLED_REQUEST_REQUIRES_SERVICE_OR_BILL_REVIEW'}});
  const openSafety = await request('ESCALATED');
  await db.query(`INSERT INTO incidents(request_id,reported_by,severity,description)
    VALUES($1,$2,'HIGH','بلاغ مفتوح')`,[openSafety,nurseUser]);
  await assert.rejects(records.closeStalled(admin,openSafety,reason,1,'safety'),
    {response:{code:'STALLED_REQUEST_SAFETY_CASE_OPEN'}});
  for (const id of [billed,openSafety]) {
    assert.equal((await one('SELECT count(*)::int AS count FROM request_cancellations WHERE request_id=$1',[id])).count,0);
  }

  const documented = await request('IN_SERVICE');
  const documentedAssignment = (await one(`INSERT INTO request_assignments(request_id,nurse_id)
    VALUES($1,$2) RETURNING id`,[documented,nurse])).id;
  await db.query(`UPDATE care_requests SET pricing='{"basePrice":100,"includedMinutes":15,"perMinute":25}' WHERE id=$1`,[documented]);
  await db.query(`INSERT INTO visits(assignment_id,arrived_at,started_at)
    VALUES($1,'2026-01-02T17:20:00Z','2026-01-02T17:22:30Z')`,[documentedAssignment]);
  await db.query(`INSERT INTO care_request_items(request_id,service_id,quantity,unit_price,expected_minutes,item_status,performed_quantity)
    VALUES($1,$2,1,100,15,'COMPLETED',1)`,[documented,service]);
  const completion = {reason:'وقت الإنهاء مثبت في سجل الزيارة',expectedVersion:1,endedAtDamascus:'2026-01-02T20:37:30'};
  await assert.rejects(records.closeStalled(admin,documented,reason,1,'documented-cancel'),
    {response:{code:'STALLED_REQUEST_REQUIRES_SERVICE_OR_BILL_REVIEW'}});
  await assert.rejects(dispatch.completeDocumentedVisit(admin,documented,completion),
    {response:{code:'CLINICAL_VISIT_NOTE_REQUIRED'}});
  assert.throws(() => controller.completeDocumentedVisit({user:{id:patient,role:'PATIENT'}},documented,completion));
  await db.query(`INSERT INTO clinical_visit_notes(request_id,beneficiary_id,nurse_user_id,status,clinical_notes)
    VALUES($1,$2,$3,'SUBMITTED','تم تنفيذ الخدمة')`,[documented,beneficiary,nurseUser]);
  await assert.rejects(dispatch.completeDocumentedVisit(admin,documented,{...completion,endedAtDamascus:'2026-01-02T20:00:00'}),
    {response:{code:'INVALID_ACTUAL_VISIT_END'}});
  await assert.rejects(dispatch.completeDocumentedVisit(admin,documented,{...completion,expectedVersion:2}),
    {response:{code:'REQUEST_STATE_CHANGED'}});
  assert.equal((await dispatch.completeDocumentedVisit(admin,documented,completion)).status,'COMPLETED');
  assert.equal((await dispatch.completeDocumentedVisit(admin,documented,completion)).replayed,true);
  assert.deepEqual(await one(`SELECT r.status,r.service_minutes, i.status AS invoice_status, i.paid_amount::text
    FROM care_requests r JOIN invoices i ON i.request_id=r.id WHERE r.id=$1`,[documented]),
    {status:'COMPLETED',service_minutes:15,invoice_status:'ISSUED',paid_amount:'0.00'});
  assert.equal((await one(`SELECT count(*)::int AS count FROM audit_log
    WHERE target_id=$1 AND action='visit.admin_completed'`,[documented])).count,1);
});
