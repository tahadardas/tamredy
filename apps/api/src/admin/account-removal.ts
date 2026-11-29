import type { PoolClient } from 'pg';
import { ConflictException } from '@nestjs/common';
import { conflict, forbidden, missing } from '../common/errors.js';

import { AccountClosureEligibilityService } from './account-closure-eligibility.service.js';

const closureEligibility = new AccountClosureEligibilityService();

export async function assertAccountCanSuspend(client: PoolClient, userId: string, nurseId?: string) {
  await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[userId]);
  const decision = await closureEligibility.inspect(client,userId,nurseId);
  if (!decision.canClose) throw new ConflictException({code:'ACCOUNT_HAS_OPEN_OBLIGATIONS',...decision});
}

export async function revokeAccountSessions(client: PoolClient, userId: string) {
  await client.query('UPDATE users SET auth_version=gen_random_uuid() WHERE id=$1',[userId]);
  await client.query('UPDATE refresh_tokens SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL',[userId]);
  await client.query('UPDATE device_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL',[userId]);
  await client.query(`UPDATE device_tokens SET active_status='REVOKED',updated_at=now()
    WHERE user_id=$1 AND active_status<>'REVOKED'`,[userId]);
  await client.query(`INSERT INTO outbox_events(event_type,aggregate_id,payload)
    VALUES('account.session_revoked',$1,jsonb_build_object('recipientUserId',$1::uuid,'skipPush',true))`,[userId]);
}

export async function lockAccountAdministration(c: PoolClient, actor: string) {
  await c.query("SELECT pg_advisory_xact_lock(hashtext('tamreedy.account_administration')::bigint)");
  if (!(await c.query("SELECT 1 FROM users WHERE id=$1 AND role='ADMIN' AND status='ACTIVE'", [actor])).rowCount) forbidden();
}

export async function removeAccount(c: PoolClient, actor: string, id: string, roles?: string[]) {
  if (actor === id) conflict('CANNOT_DELETE_SELF');
  await lockAccountAdministration(c, actor);
  const nurse = (await c.query('SELECT id FROM nurses WHERE user_id=$1 FOR UPDATE', [id])).rows[0];
  const user = (await c.query('SELECT role,status FROM users WHERE id=$1 FOR UPDATE', [id])).rows[0];
  if (!user || (roles && !roles.includes(user.role))) missing();
  if (user.status === 'DELETED') return { id, deleted: true };
  if (user.role === 'ADMIN' && user.status === 'ACTIVE') {
    const other = await c.query("SELECT 1 FROM users WHERE id<>$1 AND role='ADMIN' AND status='ACTIVE' LIMIT 1", [id]);
    if (!other.rowCount) conflict('LAST_ADMIN');
  }
  // Lock the nurse and account, then inspect obligations without taking request locks.
  const pending = await c.query(`UPDATE users SET closure_requested_at=statement_timestamp(),closure_requested_by=$2
    WHERE id=$1 AND closure_requested_at IS NULL`,[id,actor]);
  const decision = await closureEligibility.inspect(c,id,nurse?.id);
  if (!decision.canClose) {
    if (pending.rowCount) await c.query(`INSERT INTO audit_log(actor_user_id,action,target_type,target_id,detail)
      VALUES($1,'account.closure_requested','user',$2,$3::jsonb)`,[actor,id,JSON.stringify(decision)]);
    return {id,deleted:false,closurePending:true,...decision};
  }

  await c.query(`UPDATE users SET status='DELETED',phone_e164='deleted-'||id::text,
    display_name='حساب مغلق',marketing_opt_in=false WHERE id=$1`,[id]);
  await revokeAccountSessions(c,id);
  if (nurse) await c.query(`UPDATE nurses SET availability_intent='OFFLINE',work_status='OFFLINE',updated_at=now() WHERE id=$1`, [nurse.id]);
  if (user.role === 'PATIENT') {
    await c.query(`UPDATE care_plans SET status='CANCELLED',updated_at=now()
      WHERE patient_user_id=$1 AND status IN ('ACTIVE','PAUSED')`, [id]);
    await c.query(`UPDATE care_plan_occurrences SET status='CANCELLED' WHERE status='PENDING'
      AND care_plan_id IN (SELECT id FROM care_plans WHERE patient_user_id=$1 AND status='CANCELLED')`, [id]);
  }
  const action = nurse ? 'nurse.deleted' : user.role === 'PATIENT' ? 'user.deleted' : 'staff.deleted';
  await c.query(`INSERT INTO audit_log(actor_user_id,action,target_type,target_id,detail)
    VALUES($1,$2,$3,$4,jsonb_build_object('role',$5::text))`, [actor,action,nurse ? 'nurse' : 'user',nurse?.id ?? id,user.role]);
  return { id, deleted: true };
}
