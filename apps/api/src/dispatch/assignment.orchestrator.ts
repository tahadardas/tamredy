import { FinancialReservationsService, lockAndLoadFinancialPosition } from '../wallet/financial-reservations.service.js';
import type { LiveLocationSnapshot } from '../live-location/live-location-read.service.js';
import { OperationalMetricsService } from '../observability/operational-metrics.service.js';
import { assertCashCurrency } from '../pricing/cash-currency.js';
import { Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { conflict } from '../common/errors.js';
import { transitionRequest, type RequestStatus, type RequestTransitionActor } from '../requests/request-lifecycle.js';
import { fromMinor,toMinor } from '../wallet/ledger.service.js';
import { closeOpenOffers } from './offer-outbox.js';
import { NurseEligibilityEngine, type LockedEligibilityRequest } from './nurse-eligibility.engine.js';
import { snapshotTravelDistance } from './travel-distance.js';

interface AssignmentRequestSnapshot {
  id: string;
  status: RequestStatus;
  version: number;
  price_amount: string | number;
  commission_bps: number;
  currency_code: string;
}

type AssignmentSource = 'INSTANT_OFFER' | 'MARKETPLACE_PROPOSAL' | 'SCHEDULED' | 'ADMIN';

interface AssignInput {
  request: AssignmentRequestSnapshot;
  nurseId: string;
  lockedEligibilityRequest?: LockedEligibilityRequest;
  locationSnapshot?: LiveLocationSnapshot|null;
  actor: RequestTransitionActor;
  actorUserId: string;
  source: AssignmentSource;
  sourceId?: string;
  plannedStart?: Date;
  plannedEnd?: Date;
  reserveImmediately: boolean;
}

export interface AssignmentOutcome {
  commissionEstimate: {currencyCode:string;estimatedCommission:string;estimatedNurseShare:string;
    baseCommissionBps:number;appliedCommissionBps:number;commissionPolicyVersion:string|null};
  assignmentId: string;
  requestId: string;
  nurseId: string;
  status: 'ASSIGNED';
}

@Injectable()
export class AssignmentOrchestrator {
  constructor(
    private readonly eligibility: NurseEligibilityEngine,
    @Optional() private readonly metrics: OperationalMetricsService = new OperationalMetricsService(),
    private readonly reservations:FinancialReservationsService=new FinancialReservationsService(),
  ) {}

  async assignLocked(client: PoolClient, input: AssignInput): Promise<AssignmentOutcome> {
    if (input.source === 'INSTANT_OFFER' || input.source === 'MARKETPLACE_PROPOSAL') {
      const ownedSource = input.source === 'INSTANT_OFFER'
        ? "SELECT 1 FROM request_offers WHERE id=$1 AND request_id=$2 AND nurse_id=$3 AND status='OPEN'"
        : "SELECT 1 FROM marketplace_proposals WHERE id=$1 AND request_id=$2 AND nurse_id=$3 AND status='PENDING'";
      if (!input.sourceId || !(await client.query(ownedSource,[input.sourceId,input.request.id,input.nurseId])).rowCount) {
        conflict('ASSIGNMENT_SOURCE_INVALID');
      }
    }
    const currencyCode = input.request.currency_code;
    if (!currencyCode) conflict('CURRENCY_CODE_REQUIRED');
    assertCashCurrency(currencyCode);
    const requester=(await client.query(`SELECT u.status,u.closure_requested_at FROM users u
      JOIN care_requests r ON r.requester_user_id=u.id WHERE r.id=$1 FOR SHARE OF u`,[input.request.id])).rows[0];
    if (requester?.closure_requested_at) conflict('ACCOUNT_CLOSURE_PENDING');
    if (requester?.status!=='ACTIVE') conflict('REQUESTER_ACCOUNT_INACTIVE');
    const policy = (await this.metrics.time('commission_duration',()=>client.query(
      `SELECT *,($3::numeric-reservation_amount)::text AS estimated_nurse_share FROM resolve_nurse_commission($1,$2,$3)`,
      [input.nurseId,input.request.commission_bps,input.request.price_amount]))).rows[0];
    if (!policy) conflict('COMMISSION_POLICY_UNAVAILABLE');
    const estimated = toMinor(policy.reservation_amount);
    const position=await lockAndLoadFinancialPosition(client,input.nurseId,currencyCode);
    if (!position?.account_id) conflict('FINANCIAL_SETUP_REQUIRED');
    const eligibility=await this.metrics.time('eligibility_duration',()=>this.eligibility.evaluate(input.nurseId,input.request.id,{
      context:'ASSIGN',proposedStart:input.plannedStart,proposedEnd:input.plannedEnd,excludeRequestId:input.request.id,
      lockedRequest:input.lockedEligibilityRequest,lockedFinancialPosition:position,estimatedCommission:policy.reservation_amount,
      locationSnapshot:input.locationSnapshot,
    },client));
    if (!eligibility.eligible) {
      const code=eligibility.reasons[0]?.code??'NURSE_NOT_ELIGIBLE';
      if (code==='LIVE_LOCATION_UNAVAILABLE') throw new ServiceUnavailableException({code});
      conflict(code);
    }
    const prepaidAvailable=toMinor(position.available_prepaid);
    const prepaidAmount=estimated<prepaidAvailable?estimated:prepaidAvailable;
    const creditAmount=estimated-prepaidAmount;
    if (position.financial_model==='PREPAID' && creditAmount>0n) conflict('INSUFFICIENT_PREPAID_BALANCE');
    if (creditAmount>toMinor(position.available_credit)) conflict('FINANCIAL_LIMIT_REACHED');
    const commissionSnapshot = {
      baseCommissionBps:policy.base_bps,
      appliedCommissionBps:policy.applied_bps,
      tierId:policy.tier_id,
      tierPolicyVersion:policy.tier_policy_signature,
      currencyCode,
      reservationAmount:fromMinor(estimated),
      estimatedNurseShare:policy.estimated_nurse_share,
      pricingSnapshotVersion:input.request.version,
    };

    let assignmentId: string;
    try {
      const durationMinutes = input.plannedStart && input.plannedEnd
        ? Math.max(1, Math.ceil((input.plannedEnd.getTime() - input.plannedStart.getTime()) / 60_000))
        : null;
      const inserted = (await this.metrics.time('assignment_insert_duration',()=>client.query<{ id: string }>(`
        INSERT INTO request_assignments(
          request_id,nurse_id,status,accepted_at,departure_due_at,
          planned_start_at,planned_end_at,service_duration_minutes,commission_policy_snapshot,source_type,source_id
        )
        SELECT $1,$2,CASE WHEN $3::boolean THEN 'ACTIVE' ELSE 'RESERVED' END,statement_timestamp(),
          CASE WHEN $3::boolean THEN statement_timestamp()+nullif(coalesce(
            (SELECT (value->>'departureReminderSeconds')::integer FROM app_settings WHERE key='dispatch'),0),0)
            * interval '1 second' END,$4,$5,coalesce($6::integer,
          (SELECT sum(expected_minutes)::integer FROM care_request_items WHERE request_id=$1)),$7::jsonb,$8,$9
        RETURNING id
      `, [input.request.id,input.nurseId,input.reserveImmediately,
        input.plannedStart?.toISOString() ?? null,input.plannedEnd?.toISOString() ?? null,durationMinutes,
        JSON.stringify(commissionSnapshot),input.source,input.sourceId??null]))).rows[0];
      if (!inserted) conflict('ASSIGNMENT_CONFLICT');
      assignmentId=inserted.id;
    } catch (error) {
      if ((error as { code?: string }).code === '23505') conflict('ASSIGNMENT_CONFLICT');
      if ((error as { code?: string }).code === '23P01') conflict('NURSE_SCHEDULE_CONFLICT');
      throw error;
    }

    await this.metrics.time('reservation_duration',()=>this.reservations.holdForAssignment(client,{
      requestId:input.request.id,assignmentId,nurseId:input.nurseId,currencyCode,currencyAccountId:position.account_id,
      amount:estimated,prepaidAmount,creditAmount,
    }));
    if (eligibility.acceptedLocationSnapshot) {
      await snapshotTravelDistance(client,input.request.id,eligibility.acceptedLocationSnapshot,input.request.version,assignmentId);
    }

    if (input.source === 'MARKETPLACE_PROPOSAL') {
      await client.query(`UPDATE marketplace_proposals
        SET status='ACCEPTED',accepted_at=statement_timestamp(),updated_at=statement_timestamp()
        WHERE id=$1 AND request_id=$2 AND nurse_id=$3 AND status='PENDING'`,
      [input.sourceId, input.request.id, input.nurseId]);
      await client.query(`UPDATE marketplace_proposals
        SET status='SUPERSEDED',updated_at=statement_timestamp(),invalidation_reason='ANOTHER_PROPOSAL_ACCEPTED'
        WHERE request_id=$1 AND id<>$2 AND status='PENDING'`, [input.request.id, input.sourceId]);
    }

    await transitionRequest(client, {
      requestId: input.request.id,
      fromStatus: input.request.status,
      toStatus: 'ASSIGNED',
      currentVersion: input.request.version,
      actor: input.actor,
      actorUserId: input.actorUserId,
      reason: `${input.source}_ASSIGNED`,
      metadata: { sourceId: input.sourceId, assignmentId, nurseId: input.nurseId },
      assignmentWindow:{start:input.plannedStart,end:input.plannedEnd},
    });

    if (input.reserveImmediately) {
      const reserved = await client.query(`UPDATE nurses SET work_status='RESERVED',updated_at=statement_timestamp()
        WHERE id=$1 AND work_status='AVAILABLE'`, [input.nurseId]);
      if (reserved.rowCount !== 1) conflict('NURSE_NOT_AVAILABLE');
    }

    await this.metrics.time('outbox_insert_duration',()=>closeOpenOffers(
      client,
      input.request.id,
      'ASSIGNED',
      input.source === 'INSTANT_OFFER' ? input.sourceId : undefined,
    ));

    return { assignmentId, requestId: input.request.id, nurseId: input.nurseId, status: 'ASSIGNED',
      commissionEstimate: {currencyCode, estimatedCommission:commissionSnapshot.reservationAmount,
        estimatedNurseShare:commissionSnapshot.estimatedNurseShare,baseCommissionBps:commissionSnapshot.baseCommissionBps,
        appliedCommissionBps:commissionSnapshot.appliedCommissionBps,commissionPolicyVersion:commissionSnapshot.tierPolicyVersion} };
  }
}
