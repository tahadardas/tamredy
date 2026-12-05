import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import {HealthRecordsService} from '../dist/health-records/health-records.service.js';
import {RequestItemsService} from '../dist/requests/request-items.service.js';
import {ClinicalReportsService} from '../dist/clinical-reports/clinical-reports.service.js';
import {buildPglite} from './helpers/migrated-pglite.mjs';

test('clinical execution is assignment-scoped, auditable and replay-safe',async t=>{
  const {pg,db}=await buildPglite();
  t.after(()=>pg.close());
  const one=async (sql,args)=>(await db.query(sql,args)).rows[0];
  const patient=(await one("INSERT INTO users(phone_e164,role) VALUES('rc8-clinical-patient','PATIENT') RETURNING id")).id;
  const nurseUser=(await one("INSERT INTO users(phone_e164,role) VALUES('rc8-clinical-nurse','NURSE') RETURNING id")).id;
  const nurse=(await one("INSERT INTO nurses(user_id) VALUES($1) RETURNING id",[nurseUser])).id;
  const beneficiary=(await one(`INSERT INTO beneficiaries(owner_user_id,display_name,consent_status)
    VALUES($1,'مستفيد & <مقدم>','GRANTED') RETURNING id`,[patient])).id;
  const service=(await one("INSERT INTO services(code,title_ar,price_amount) VALUES('RC8_NOTES','خدمة اختبارية',100) RETURNING id")).id;
  const request=(await one(`INSERT INTO care_requests(requester_user_id,beneficiary_id,service_id,location,
    location_source,address_text,status,price_amount,currency_code,commission_bps)
    VALUES($1,$2,$3,0,'MANUAL_PIN','عنوان اختبار','IN_SERVICE',100,'SYP_NEW',0) RETURNING id`,[patient,beneficiary,service])).id;
  const addAssignment=async ()=>(await one('INSERT INTO request_assignments(request_id,nurse_id) VALUES($1,$2) RETURNING id',[request,nurse])).id;
  const item=(await one(`INSERT INTO care_request_items(request_id,service_id,quantity,unit_price,expected_minutes)
    VALUES($1,$2,2,100,15) RETURNING id`,[request,service])).id;
  const old=await addAssignment();
  const health=new HealthRecordsService(db);
  const items=new RequestItemsService(db);
  const reports=new ClinicalReportsService(db,health);
  const noteIn={assignmentId:old,expectedVersion:0,clinicalNotes:'توثيق قديم',operationId:randomUUID()};
  const first=await health.saveVisitNote(nurseUser,request,noteIn);
  assert.equal(first.assignment_id,old);
  const edited=await health.saveVisitNote(nurseUser,request,{...noteIn,expectedVersion:1,
    clinicalNotes:'توثيق معدل',operationId:randomUUID(),amendmentReason:'سبب التحديث'});
  assert.equal(edited.version,2);
  assert.equal(edited.status,'AMENDED');
  assert.equal((await health.saveVisitNote(nurseUser,request,noteIn)).clinical_notes,'توثيق قديم');
  await assert.rejects(health.saveVisitNote(nurseUser,request,{...noteIn,clinicalNotes:'نص مختلف'}),
    {response:{code:'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD'}});
  await assert.rejects(health.saveVisitNote(nurseUser,request,{...noteIn,operationId:randomUUID()}),
    {response:{code:'CLINICAL_NOTE_VERSION_CONFLICT'}});
  await db.query("UPDATE clinical_visit_notes SET submitted_at=statement_timestamp()-interval '25 hours' WHERE id=$1",[first.id]);
  await assert.rejects(health.saveVisitNote(nurseUser,request,{...noteIn,expectedVersion:2,operationId:randomUUID(),amendmentReason:'تأخير'}),
    {response:{code:'CLINICAL_NOTE_AMENDMENT_WINDOW_EXPIRED'}});
  assert.equal((await one('SELECT version FROM clinical_visit_notes WHERE id=$1',[first.id])).version,2);

  const observed=[{observationType:'HEART_RATE',numericValue:75}];
  const observationOp=randomUUID();
  const observation=await health.recordObservations(nurseUser,beneficiary,request,observed,old,observationOp);
  assert.equal(observation[0].assignment_id,old);
  assert.equal((await health.recordObservations(nurseUser,beneficiary,request,observed,old,observationOp))[0].id,observation[0].id);
  await assert.rejects(health.recordObservations(nurseUser,beneficiary,request,[{...observed[0],source:'PATIENT_SELF_REPORT'}],old,randomUUID()),
    {response:{code:'OBSERVATION_SOURCE_NOT_ALLOWED'}});
  await assert.rejects(health.recordObservations(patient,beneficiary,undefined,[{...observed[0],source:'CLINICAL_VERIFIED'}]),
    {response:{code:'OBSERVATION_SOURCE_NOT_ALLOWED'}});
  await assert.rejects(health.recordObservations(patient,beneficiary,undefined,[{...observed[0],measuredAt:'2026-02-31T12:00:00Z'}]),
    {response:{code:'INVALID_OBSERVATION_TIMESTAMP'}});
  const self=await health.recordObservations(patient,beneficiary,undefined,observed);
  assert.equal(self[0].assignment_id,null);
  assert.equal(self[0].source,'PATIENT_SELF_REPORT');

  const done={assignmentId:old,operationId:randomUUID(),status:'COMPLETED',performedQuantity:1,
    actualMinutes:15,note:'تنفيذ جزئي'};
  assert.equal((await items.recordOutcome(nurseUser,request,item,done)).outcome_assignment_id,old);
  await db.query("UPDATE request_assignments SET status='RELEASED',released_at=statement_timestamp() WHERE id=$1",[old]);
  const current=await addAssignment();
  await assert.rejects(items.recordOutcome(nurseUser,request,item,{...done,operationId:randomUUID()}),
    {response:{code:'ASSIGNMENT_CONTEXT_CHANGED'}});
  assert.equal((await items.recordOutcome(nurseUser,request,item,done)).outcome_assignment_id,old);
  await assert.rejects(items.recordOutcome(nurseUser,request,item,{...done,assignmentId:current,operationId:randomUUID()}),
    {response:{code:'REQUEST_ITEM_ALREADY_FINALIZED'}});
  await assert.rejects(health.saveVisitNote(nurseUser,request,{...noteIn,operationId:randomUUID()}),
    {response:{code:'ASSIGNMENT_CONTEXT_CHANGED'}});
  const newNote=await health.saveVisitNote(nurseUser,request,{...noteIn,assignmentId:current,operationId:randomUUID(),
    clinicalNotes:'التوثيق الجديد <span>'});
  assert.equal(newNote.assignment_id,current);
  const visit=(await one(`INSERT INTO visits(assignment_id,arrived_at,started_at)
    VALUES($1,'2026-01-02T17:20:00Z','2026-01-02T17:22:30Z') RETURNING id`,[current])).id;
  const report=await reports.generateReport(patient,request);
  assert.equal(report.reportStatus,'DRAFT');
  assert.equal(report.visit.visitId,visit);
  assert.equal(report.visit.startedAt,'2026-01-02T17:22:30.000Z');
  assert.equal(report.clinicalNoteId,newNote.id);
  assert.equal(report.provider.licenseRef,null);
  assert.equal(report.provider.licenseStatus,'UNVERIFIED');
  assert.equal(report.observations.length,0);
  assert.equal(report.services[0].performedInReportedVisit,false);
  assert.equal(report.services[0].performedQuantity,1);
  assert.equal(report.verificationToken,null);
  assert.equal(reports.verifyReportToken(randomUUID()).verified,false);
  const html=await reports.renderReportHtml(patient,request);
  assert.ok(html.includes('التوثيق الجديد &lt;span&gt;'));
});
