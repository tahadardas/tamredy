import {readFileSync} from 'node:fs';
/** Expands older deliberately scoped fixtures with the actual RC2 schema/policy. */
export async function installRc2PolicyFixture(pg) {
  await pg.exec(`
    ALTER TABLE request_assignments ADD COLUMN IF NOT EXISTS planned_start_at timestamptz;
    ALTER TABLE request_assignments ADD COLUMN IF NOT EXISTS planned_end_at timestamptz;
    ALTER TABLE request_assignments ADD COLUMN IF NOT EXISTS service_duration_minutes integer;
    ALTER TABLE request_assignments ADD COLUMN IF NOT EXISTS travel_buffer_before_minutes integer NOT NULL DEFAULT 30;
    ALTER TABLE request_assignments ADD COLUMN IF NOT EXISTS travel_buffer_after_minutes integer NOT NULL DEFAULT 30;
    CREATE TABLE IF NOT EXISTS nurse_calendar_blocks(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      nurse_id uuid REFERENCES nurses(id),start_time timestamptz,end_time timestamptz);
    ALTER TABLE care_requests ADD COLUMN IF NOT EXISTS booking_mode text NOT NULL DEFAULT 'INSTANT';
    ALTER TABLE care_requests ADD COLUMN IF NOT EXISTS latest_acceptable_arrival_at timestamptz;
    ALTER TABLE care_requests ADD COLUMN IF NOT EXISTS open_expires_at timestamptz;
    CREATE TABLE IF NOT EXISTS device_sessions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid REFERENCES users(id),device_id text,app_kind text,revoked_at timestamptz);
    ALTER TABLE nurse_locations ADD COLUMN IF NOT EXISTS captured_at timestamptz;
    ALTER TABLE nurse_locations ADD COLUMN IF NOT EXISTS received_at timestamptz;
    ALTER TABLE nurse_locations ADD COLUMN IF NOT EXISTS sequence_number integer;
    ALTER TABLE nurse_locations ADD COLUMN IF NOT EXISTS session_id uuid REFERENCES device_sessions(id);
    UPDATE nurse_locations SET captured_at=recorded_at,received_at=recorded_at;
    INSERT INTO device_sessions(user_id,device_id,app_kind)
      SELECT n.user_id,'rc2-fixture-'||n.id::text,'nurse' FROM nurses n
      WHERE NOT EXISTS(SELECT 1 FROM device_sessions ds WHERE ds.user_id=n.user_id);
    UPDATE nurse_locations l SET session_id=(SELECT ds.id FROM device_sessions ds JOIN nurses n ON n.user_id=ds.user_id
      WHERE n.id=l.nurse_id ORDER BY ds.id LIMIT 1);
  `);
  const folder=new URL('../../../../infra/db/migrations/',import.meta.url);
  const schedule=readFileSync(new URL('054_scheduling_reservations.sql',folder),'utf8');
  await pg.exec(schedule.slice(schedule.indexOf('CREATE OR REPLACE FUNCTION nurse_has_schedule_conflict')));
  if (!(await pg.query("SELECT to_regclass('nurse_financial_currency_accounts') AS name")).rows[0].name)
    await pg.exec(readFileSync(new URL('071_rc2_currency_accounts.sql',folder),'utf8'));
  const coreInstalled = (await pg.query("SELECT to_regprocedure('nurse_financial_account_reasons(uuid,text)') IS NOT NULL AS installed")).rows[0].installed;
  if (!coreInstalled) await pg.exec(readFileSync(new URL('072_rc2_shared_eligibility.sql',folder),'utf8'));
  // Synthetic test accounts receive explicit currency allocations, never a
  // production backfill of unproven legacy balances.
  await pg.exec(`INSERT INTO nurse_financial_currency_accounts(nurse_id,currency_code,financial_model,credit_limit,prepaid_balance)
    SELECT n.nurse_id,c.currency_code,n.financial_model,n.credit_limit,n.prepaid_balance
    FROM nurse_financial_accounts n CROSS JOIN (SELECT DISTINCT currency_code FROM care_requests) c
    ON CONFLICT(nurse_id,currency_code) DO NOTHING;
    UPDATE nurse_financial_accounts SET reconciliation_required=false`);
  const core = coreInstalled ? [] : ['080_rc3_financial_accounts','081_rc3_commission_policy',
    '086_rc4_operational_financial_eligibility','087_rc4_legacy_financial_reconciliation'];
  for (const name of [...core,'088_rc4_scheduled_departure_eligibility','089_rc4_dispatch_commission_resolution']) {
    await pg.exec(readFileSync(new URL(name+'.sql',folder),'utf8'));
  }
  await pg.exec(readFileSync(new URL('091_rc5_travel_distance_snapshot.sql',folder),'utf8'));
  await pg.exec(readFileSync(new URL('092_rc5_location_timestamp_policy.sql',folder),'utf8'));
  const position=readFileSync(new URL('093_rc5_financial_position_policy.sql',folder),'utf8');
  const policyStart=position.indexOf('CREATE OR REPLACE FUNCTION nurse_eligibility_reasons_with_mean');
  const positionInstalled=(await pg.query("SELECT to_regprocedure('nurse_currency_financial_position(uuid,text)') IS NOT NULL AS installed")).rows[0].installed;
  await pg.exec(positionInstalled?position.slice(policyStart):position);
  if (!(await pg.query("SELECT 1 FROM information_schema.columns WHERE table_name='users' AND column_name='closure_requested_at'")).rows.length) {
    const closure=readFileSync(new URL('094_rc5_account_closure.sql',folder),'utf8');
    await pg.exec(closure.slice(0,closure.indexOf('-- An escalated request')));
  }
  await pg.exec(readFileSync(new URL('096_rc5_assignment_snapshot_policy.sql',folder),'utf8'));
  await pg.exec(readFileSync(new URL('095_rc5_admin_cancellation.sql',folder),'utf8'));
  await pg.exec(readFileSync(new URL('098_rc6_visit_execution_eligibility.sql',folder),'utf8'));
  if (!(await pg.query("SELECT to_regprocedure('lock_and_load_financial_position(uuid,text,uuid)') IS NOT NULL AS installed")).rows[0].installed) {
    await pg.exec(readFileSync(new URL('099_rc6_assignment_financial_holds.sql',folder),'utf8'));
  }
  if (!(await pg.query("SELECT to_regclass('assignment_travel_distances') AS relation")).rows[0].relation) {
    const travel=readFileSync(new URL('101_rc6_assignment_travel_distance.sql',folder),'utf8');
    await pg.exec(travel.slice(0,travel.indexOf('-- Preserve')));
  }

}
