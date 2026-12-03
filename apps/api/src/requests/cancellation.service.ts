import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { conflict, invalid, missing } from '../common/errors.js';
import { NurseWorkStatusDerivationService } from '../nurses/nurse-work-status-derivation.service.js';
import { FinancialReservationsService } from '../wallet/financial-reservations.service.js';
import type { CancelRequestDto } from './cancel-request.dto.js';

import { closeOpenOffers } from '../dispatch/offer-outbox.js';
import { transitionRequest } from './request-lifecycle.js';
import { buildNotificationPayload } from '../notifications/notification-routing.js';
import { closeVisitSafetySessions } from './visit-safety-closure.js';
import { assertVisitClosureReservations } from './visit-closure-reservations.js';

type Evidence = {
  status: string;
  departed: boolean;
  etaAvailable: boolean;
  thresholdMet: boolean;
};

export function cancellationClassification(evidence: Evidence, _legacy: boolean) {
  if (['SCHEDULED', 'OFFERING', 'OPEN_FOR_PROPOSALS', 'AWAITING_RECOVERY_CHOICE', 'UNFULFILLED'].includes(evidence.status)) {
    return 'BEFORE_ASSIGNMENT';
  }
  if (evidence.status === 'ASSIGNED') return 'BEFORE_DEPARTURE';
  if (evidence.status !== 'EN_ROUTE') return 'EN_ROUTE_UNCLASSIFIED';
  if (!evidence.departed || !evidence.etaAvailable) return 'ETA_UNAVAILABLE';
  if (evidence.thresholdMet) return 'NURSE_DELAY';
  // BUG-020: legacy clients cannot bypass EN_ROUTE_COUNTED policy classification
  return 'EN_ROUTE_COUNTED';
}

function response(row: Record<string, unknown>, replayed: boolean) {
  return {
    requestId: row.request_id, status: 'CANCELLED', cancellationId: row.id,
    reasonCode: row.reason_code, policyClassification: row.classification,
    commitmentImpact: row.commitment_impact, lateBySeconds: row.delay_seconds,
    wasNurseAssigned: row.assignment_id !== null, notificationQueued: true, replayed,
  };
}

interface AdministrativeCancellationInput {
  reason: string;
  expectedVersion: number;
  idempotencyKey: string;
  stalledRequest?: true;
}

type CancellationPolicy =
  | { actor: 'PATIENT'; dto: CancelRequestDto }
  | { actor: 'ADMIN'; dto: AdministrativeCancellationInput };

export function cancelRequest(
  client: PoolClient, userId: string, requestId: string, dto: CancelRequestDto,
  workStatus = new NurseWorkStatusDerivationService(),
) {
  return executeCancellation(client,userId,requestId,{actor:'PATIENT',dto},workStatus);
}

export function cancelRequestAdministratively(
  client: PoolClient, adminId: string, requestId: string, dto: AdministrativeCancellationInput,
  workStatus = new NurseWorkStatusDerivationService(),
) {
  return executeCancellation(client,adminId,requestId,{actor:'ADMIN',dto},workStatus);
}

async function executeCancellation(
  client: PoolClient, userId: string, requestId: string, policy: CancellationPolicy, workStatus: NurseWorkStatusDerivationService,
) {
  const {actor}=policy;
  const administrative=actor==='ADMIN';
  const stalled=policy.actor==='ADMIN' && policy.dto.stalledRequest===true;
  const releaseReason=stalled?'ADMIN_STALLED_REQUEST_CLOSED':administrative?'ADMIN_CANCELLED':'PATIENT_CANCELLED';
  const request = (await client.query(`SELECT id,status,version,search_max_heartbeat_seconds,currency_code,requester_user_id
    FROM care_requests WHERE id=$1 AND ($2::uuid IS NULL OR requester_user_id=$2) FOR UPDATE`,
  [requestId,administrative?null:userId])).rows[0];
  if (!request) missing();

  const patient=policy.actor==='PATIENT'?policy.dto:null;
  const legacy = patient!==null && patient.reasonCode===undefined && patient.idempotencyKey===undefined;
  const key = policy.dto.idempotencyKey?.trim() ?? (legacy ? `legacy:${requestId}` : '');
  const note = policy.actor==='ADMIN' ? policy.dto.reason.trim() : policy.dto.reasonNote?.trim()||null;
  if (!key || key.length>128 || (!legacy && (key.startsWith('legacy:') || (patient!==null && !patient.reasonCode)))) {
    invalid('CANCELLATION_REASON_AND_KEY_REQUIRED');
  }
  if (administrative && (!note || note.length>500 || !Number.isSafeInteger(policy.dto.expectedVersion) || policy.dto.expectedVersion!<1)) {
    invalid('ADMINISTRATIVE_REASON_AND_VERSION_REQUIRED');
  }
  const reason = administrative?'OTHER':patient?.reasonCode??'LEGACY_UNSPECIFIED';
  const acknowledged = patient?.policyAcknowledged===true;
  const expectedVersion=policy.dto.expectedVersion;
  const requestDigest=[requestId,reason,note,expectedVersion??null,acknowledged];
  const digest = createHash('sha256').update(JSON.stringify(stalled?[releaseReason,...requestDigest]:
    administrative?[actor,...requestDigest]:requestDigest)).digest('hex');

  const previous = (await client.query(`SELECT c.*,
      coalesce(change.previous_classification,c.classification) AS original_classification,
      coalesce(change.previous_impact,c.commitment_impact) AS original_impact
    FROM request_cancellations c LEFT JOIN LATERAL (
      SELECT previous_classification,previous_impact FROM cancellation_classification_events
      WHERE cancellation_id=c.id ORDER BY id LIMIT 1
    ) change ON true WHERE c.cancelled_by_user_id=$1 AND c.idempotency_key=$2`, [userId, key])).rows[0];
  if (previous) {
    if (previous.payload_digest !== digest) conflict('IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD');
    return response({...previous, classification: previous.original_classification, commitment_impact: previous.original_impact}, true);
  }
  if (request.status === 'CANCELLED') {
    if (!legacy) conflict('REQUEST_ALREADY_CANCELLED');
    return {requestId, status: 'CANCELLED', replayed: true};
  }
  if (stalled && !['ASSIGNED','EN_ROUTE','ARRIVED','IN_SERVICE','ESCALATED'].includes(request.status)) {
    conflict('STALLED_REQUEST_STATE_INVALID');
  }
  if (administrative && !stalled && ['EN_ROUTE','ARRIVED','IN_SERVICE','ESCALATED'].includes(request.status)) {
    conflict('SCHEDULE_VISIT_IN_PROGRESS');
  }
  if (!stalled && request.status === 'ARRIVED') conflict('ARRIVAL_REVIEW_REQUIRED');
  if (!stalled && request.status === 'IN_SERVICE') conflict('EARLY_TERMINATION_REQUIRED');
  if (!stalled && !['SCHEDULED', 'OFFERING', 'OPEN_FOR_PROPOSALS', 'AWAITING_RECOVERY_CHOICE', 'ASSIGNED', 'EN_ROUTE', 'UNFULFILLED'].includes(request.status)) {
    conflict('REQUEST_CANNOT_BE_CANCELLED');
  }
  if (expectedVersion !== undefined && expectedVersion !== request.version) {
    conflict('REQUEST_STATE_CHANGED');
  }

  const assignment = (await client.query(`SELECT id,nurse_id FROM request_assignments
    WHERE request_id=$1 AND status IN ('RESERVED','ACTIVE')`, [requestId])).rows[0];
  let nurseUserId: string | undefined;
  if (assignment) {
    const nurse = await client.query('SELECT user_id FROM nurses WHERE id=$1 FOR UPDATE', [assignment.nurse_id]);
    nurseUserId = nurse.rows[0]?.user_id;
    await client.query('SELECT id FROM request_assignments WHERE id=$1 FOR UPDATE', [assignment.id]);
  }
  if (stalled) await prepareStalledRequestClosure(client,requestId,assignment?.id);

  // PostgreSQL captures one decision time after all contested locks have been acquired.
  const snapshot = (await client.query(`WITH decision AS (SELECT statement_timestamp() AS at)
    SELECT at::text AS cancelled_at,
      a.departed_at::text AS departed_at, a.eta_reference_at::text AS eta_reference_at,
      a.expected_arrival_at::text AS expected_arrival_at,
      a.eta_status='AVAILABLE' AS eta_available,
      at>=a.expected_arrival_at+interval '30 minutes' AS threshold_met,
      CASE WHEN a.expected_arrival_at IS NOT NULL THEN
        greatest(0,floor(EXTRACT(EPOCH FROM (at-a.expected_arrival_at))))::integer END AS delay_seconds
    FROM decision LEFT JOIN request_assignments a ON a.id=$1`, [assignment?.id ?? null])).rows[0];
  const classification = administrative ? 'EXCUSED' : cancellationClassification({
    status: request.status, departed: snapshot.departed_at != null,
    etaAvailable: snapshot.eta_available === true, thresholdMet: snapshot.threshold_met === true,
  }, legacy);
  const counts = classification === 'EN_ROUTE_COUNTED';
  if (counts && !acknowledged) conflict('CANCELLATION_POLICY_ACK_REQUIRED');
  const recordedReason = classification === 'NURSE_DELAY' ? 'NURSE_DELAY_OVER_THRESHOLD' : reason;

  const written = await client.query(`
    INSERT INTO request_cancellations(request_id,cancelled_by_user_id,assignment_id,reason_code,
      reason_note,status_at_cancellation,cancelled_at,nurse_departed_at,eta_reference_at,expected_arrival_at,
      delay_seconds,classification,commitment_impact,policy_version,idempotency_key,payload_digest,cancelled_by_kind)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,1,$14,$15,$16)
    ON CONFLICT(cancelled_by_user_id,idempotency_key) DO NOTHING
    RETURNING *
  `, [requestId,userId,assignment?.id ?? null,recordedReason,note,request.status,snapshot.cancelled_at,
    snapshot.departed_at,snapshot.eta_reference_at,snapshot.expected_arrival_at,snapshot.delay_seconds,
    classification,counts,key,digest,actor]);
  if (!written.rowCount) conflict('IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD');

  if (assignment) {
    await client.query(`UPDATE request_assignments SET status='RELEASED',released_at=$2,reason=$3
      WHERE id=$1 AND status IN ('RESERVED','ACTIVE')`, [assignment.id, snapshot.cancelled_at, releaseReason]);
  }
  if (reason === 'SYSTEM_OR_LOCATION_ERROR') {
    await client.query(`INSERT INTO incidents(request_id,reported_by,severity,description)
      VALUES($1,$2,'MEDIUM','Patient reported a system or location problem during cancellation')`, [requestId,userId]);
  }
  await closeOpenOffers(client, requestId, 'CANCELLED');
  await client.query(`UPDATE marketplace_proposals
    SET status='INVALIDATED',invalidated_at=$2,updated_at=$2,invalidation_reason='REQUEST_CANCELLED'
    WHERE request_id=$1 AND status='PENDING'`, [requestId, snapshot.cancelled_at]);
  await new FinancialReservationsService().releaseForRequest(client, requestId, administrative?'ADMIN_RESOLUTION':'PATIENT_CANCELLED',userId,assignment?.id);
  if (assignment) {
    const pause=!administrative && request.status==='EN_ROUTE' && (await client.query(
      "SELECT value->>'pauseAfterTravelCancellation' = 'true' AS enabled FROM app_settings WHERE key='dispatch'",
    )).rows[0]?.enabled===true;
    await workStatus.restore(client,assignment.nurse_id,pause);
  }
  await client.query(`UPDATE scheduled_visits SET released_at=coalesce(released_at,$2)
    WHERE request_id=$1`, [requestId, snapshot.cancelled_at]);
  await client.query(`UPDATE care_plan_occurrences SET status='CANCELLED'
    WHERE request_id=$1 AND status='GENERATED'`,[requestId]);
  await transitionRequest(client, {
    requestId,
    fromStatus: request.status,
    toStatus: 'CANCELLED',
    currentVersion: request.version,
    actor,
    actorUserId: userId,
    reason: releaseReason,
    metadata: { reasonCode: recordedReason, classification },
  });
  await client.query(`UPDATE care_requests SET marketplace_status='CANCELLED',
    closed_at=CASE WHEN $3 THEN $2::timestamptz ELSE coalesce(closed_at,$2::timestamptz) END,
    close_reason=CASE WHEN $3 THEN 'CANCELLED' ELSE coalesce(close_reason,'CANCELLED') END WHERE id=$1`,
  [requestId, snapshot.cancelled_at, stalled]);
  await client.query(`INSERT INTO request_events(request_id,actor_user_id,event_type)
    VALUES($1,$2,'request.cancelled')`, [requestId,userId]);
  await client.query(`INSERT INTO audit_log(actor_user_id,action,target_type,target_id,detail)
    VALUES($1,'request.cancelled','care_request',$2,$3::jsonb)`,
  [userId,requestId,JSON.stringify({cancelledBy:actor,reasonCode:recordedReason,
    administrativeReason:administrative?note:undefined,stalledRequest:stalled||undefined})]);
  await client.query(`INSERT INTO outbox_events(event_type,aggregate_id,payload)
    VALUES('request.cancelled',$1,$2::jsonb)`, [requestId, JSON.stringify(buildNotificationPayload({
    eventType: 'request.cancelled',
    recipientUserId: request.requester_user_id,
    recipientRole: 'PATIENT',
    targetApp: 'PATIENT_APP',
    requestId,
    assignmentId: assignment?.id ?? null,
    entityVersion: Number(request.version) + 1,
    skipPush: !administrative,
    extra: { cancelledBy: actor },
  }))]);
  if (nurseUserId) {
    await client.query(`INSERT INTO outbox_events(event_type,aggregate_id,payload)
      VALUES('request.cancelled',$1,$2::jsonb)`, [requestId, JSON.stringify(buildNotificationPayload({
      eventType: 'request.cancelled',
      recipientUserId: nurseUserId,
      recipientRole: 'NURSE',
      targetApp: 'NURSE_APP',
      requestId,
      assignmentId: assignment?.id ?? null,
      entityVersion: Number(request.version) + 1,
      extra: { cancelledBy: actor },
    }))]);
  }
  return response(written.rows[0], false);
}

async function prepareStalledRequestClosure(client: PoolClient, requestId: string, assignmentId?:string) {
  const evidence = (await client.query(`
    SELECT
      EXISTS (SELECT 1 FROM care_requests WHERE id=$1 AND (billed_at IS NOT NULL OR paid_at IS NOT NULL
        OR amount_due IS NOT NULL OR payment_status IN ('DUE','PARTIAL','PAID')))
      OR EXISTS (SELECT 1 FROM invoices WHERE request_id=$1)
      OR EXISTS (SELECT 1 FROM care_request_items WHERE request_id=$1
        AND (item_status='COMPLETED' OR performed_quantity>0))
      OR EXISTS (SELECT 1 FROM request_assignments a JOIN visits v ON v.assignment_id=a.id
        WHERE a.request_id=$1 AND (v.outcome='COMPLETED'
          OR EXISTS (SELECT 1 FROM cash_collections cc WHERE cc.visit_id=v.id))) AS has_service_or_bill
  `, [requestId])).rows[0];
  if (evidence.has_service_or_bill) conflict('STALLED_REQUEST_REQUIRES_SERVICE_OR_BILL_REVIEW');

  await assertVisitClosureReservations(client,requestId,assignmentId);
  await closeVisitSafetySessions(client,requestId,assignmentId);
  if (assignmentId) await client.query(`UPDATE visits SET completed_at=now(),outcome='NOT_PERFORMED'
    WHERE assignment_id=$1 AND completed_at IS NULL AND outcome IS NULL`, [assignmentId]);
}
