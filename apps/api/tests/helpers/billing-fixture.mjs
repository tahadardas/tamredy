import { readFileSync } from 'node:fs';
import { BillingService } from '../../dist/pricing/billing.service.js';
import { DuesService, FeesService } from '../../dist/pricing/fees.service.js';
import { ReferralService } from '../../dist/pricing/referral.service.js';
import { LedgerService } from '../../dist/wallet/ledger.service.js';
import { DispatchService } from '../../dist/dispatch/dispatch.service.js';

export async function migrateBillingFixtures(pg) {
  await pg.exec('CREATE EXTENSION IF NOT EXISTS pgcrypto');
  const folder=new URL('../../../../infra/db/migrations/',import.meta.url);
  for(const file of ['042_competitive_expansion_catalog_and_items','045_health_records_and_clinical_observations',
    '047_financial_ledger_and_multi_model','055_financial_source_of_truth','065_financial_commission_snapshot_and_backfill','071_rc2_currency_accounts',
    '080_rc3_financial_accounts','081_rc3_commission_policy','086_rc4_operational_financial_eligibility','087_rc4_legacy_financial_reconciliation']) {
    await pg.exec(readFileSync(new URL(file+'.sql',folder),'utf8'));
  }
  const position=readFileSync(new URL('093_rc5_financial_position_policy.sql',folder),'utf8');
  await pg.exec(position.slice(0,position.indexOf('CREATE OR REPLACE FUNCTION nurse_eligibility_reasons_with_mean')));
  await pg.exec('CREATE TABLE IF NOT EXISTS app_settings(key text PRIMARY KEY,value jsonb)');
  const closure=readFileSync(new URL('094_rc5_account_closure.sql',folder),'utf8');
  await pg.exec(closure.slice(0,closure.indexOf('-- An escalated request')));
  if (!(await pg.query("SELECT to_regclass('safety_cases') AS name")).rows[0].name) {
    for (const file of ['028_guardian_foundation','029_guardian_checkins','030_guardian_staff_cases']) {
      await pg.exec(readFileSync(new URL(file+'.sql',folder),'utf8').replace(/geography\(Point,\s*4326\)/g,'double precision'));
    }
  }
  await pg.exec(readFileSync(new URL('099_rc6_assignment_financial_holds.sql',folder),'utf8'));
  // Migration 021 owns this key; these fixtures only need it as a reference target.
  if (!(await pg.query("SELECT 1 FROM pg_constraint WHERE conname='uq_assignment_request_reference'")).rows.length) {
    await pg.exec('ALTER TABLE request_assignments ADD CONSTRAINT uq_assignment_request_reference UNIQUE (request_id,id)');
  }
  await pg.exec(readFileSync(new URL('112_rc7_billing_exception_resolution.sql',folder),'utf8'));
  await pg.exec(readFileSync(new URL('113_rc7_visit_clinical_note_assignment.sql',folder),'utf8'));
  const travel=readFileSync(new URL('101_rc6_assignment_travel_distance.sql',folder),'utf8');
  await pg.exec(travel.slice(0,travel.indexOf('-- Preserve')));
  await pg.exec(`ALTER TABLE care_requests ADD COLUMN IF NOT EXISTS booking_mode text NOT NULL DEFAULT 'INSTANT',
    ADD COLUMN IF NOT EXISTS search_max_location_seconds integer,
    ADD COLUMN IF NOT EXISTS search_max_accuracy_meters integer;
    ALTER TABLE request_assignments
    ADD COLUMN planned_start_at timestamptz,
    ADD COLUMN planned_end_at timestamptz,
    ADD COLUMN service_duration_minutes integer,
    ADD COLUMN travel_buffer_before_minutes integer NOT NULL DEFAULT 30`);
}

export function configureBilling(db) {
  const ledger=new LedgerService();
  const fees=new FeesService();
  const dues=new DuesService();
  const referrals=new ReferralService();
  const billing=new BillingService(ledger,dues,referrals);
  const locations={async getNurseLocation(){return {latitude:33.5,longitude:36.25,
    capturedAt:new Date(),recordedAt:new Date(),accuracyMeters:10,source:'postgres',sessionId:'fixture'};}};
  const dispatch=new DispatchService(db,undefined,undefined,billing,fees,{configured:false},locations);
  return {ledger,fees,dues,referrals,billing,dispatch};
}

export async function recordExecution(db,{requestId,beneficiaryId,nurseUserId,serviceId,visitTime,minutes,unitPrice=1200}) {
  await db.query(`INSERT INTO care_request_items(
    request_id,service_id,quantity,unit_price,expected_minutes,item_status,performed_quantity,clinical_requirements_snapshot)
    VALUES($1,$2,1,$3,30,'COMPLETED',1,'{}')`,[requestId,serviceId,unitPrice]);
  await db.query(`INSERT INTO clinical_visit_notes(request_id,beneficiary_id,nurse_user_id,status,clinical_notes,assignment_id)
    SELECT $1,$2,$3,'SUBMITTED','تم تنفيذ الخدمة',id FROM request_assignments WHERE request_id=$1 AND status='ACTIVE'`,
  [requestId,beneficiaryId,nurseUserId]);
  if(visitTime) await db.query(`UPDATE visits SET arrived_at=$2::timestamptz-interval '1 minute',
    started_at=$2 WHERE assignment_id=(SELECT id FROM request_assignments WHERE request_id=$1)`,
  [requestId,visitTime]);
  else await db.query(`UPDATE visits SET arrived_at=now()-($2::integer+1)*interval '1 minute',
    started_at=now()-$2::integer*interval '1 minute'
    WHERE assignment_id=(SELECT id FROM request_assignments WHERE request_id=$1)`,[requestId,minutes]);
}
