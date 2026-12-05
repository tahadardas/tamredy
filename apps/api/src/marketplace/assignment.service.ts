import { assertAssignmentReservation } from '../wallet/financial-reservations.service.js';
import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { DbService } from '../db/db.service.js';
import { AcceptProposalDto } from './marketplace.dto.js';
import { MarketplaceEligibilityService } from './marketplace-eligibility.service.js';
import { AssignmentOrchestrator } from '../dispatch/assignment.orchestrator.js';
import { buildNotificationPayload } from '../notifications/notification-routing.js';
import { FeatureCapabilitiesService } from '../capabilities/feature-capabilities.service.js';

@Injectable()
export class AssignmentService {
  constructor(
    private readonly db: DbService,
    private readonly eligibility: MarketplaceEligibilityService,
    private readonly assignments: AssignmentOrchestrator,
    private readonly capabilities: FeatureCapabilitiesService = new FeatureCapabilitiesService(db),
  ) {}

  /**
   * Atomically accepts a readiness proposal, assigning the request to the nurse.
   * BUG-017 / BUG-018: Enforces identical canonical lock ordering across all
   * assignment paths:
   * 1. care_requests (FOR UPDATE)
   * 2. nurses (FOR UPDATE)
   * 3. marketplace_proposals (FOR UPDATE)
   * 4. nurse_financial_accounts (inside AssignmentOrchestrator)
   * and supports idempotent replay + optimistic requestVersion/proposalVersion checks.
   */
  async acceptProposal(
    patientUserId: string,
    requestId: string,
    proposalId: string,
    dto?: AcceptProposalDto,
    idempotencyKey?: string,
  ) {
    this.capabilities.assertBookingMode('OPEN');
    const cleanKey = idempotencyKey?.trim() || dto?.idempotencyKey?.trim() || null;
    const outcome = await this.db.transaction(async client => {
      // 1. Lock Care Request
      const reqRes = await client.query(
        `SELECT id, requester_user_id, status, version, price_amount, currency_code, commission_bps,
                open_expires_at, latest_acceptable_arrival_at, booking_mode
         FROM care_requests
         WHERE id = $1
         FOR UPDATE`,
        [requestId],
      );
      if (!reqRes.rowCount) throw new NotFoundException({ code: 'REQUEST_NOT_FOUND' });
      const request = reqRes.rows[0];

      if (request.requester_user_id !== patientUserId) {
        throw new ForbiddenException({ code: 'FORBIDDEN_NOT_REQUEST_OWNER' });
      }

      const prior = (await client.query(
        `SELECT p.id,p.nurse_id,p.proposed_arrival_at,a.id AS assignment_id,a.status AS assignment_status,a.commission_policy_snapshot
         FROM marketplace_proposals p LEFT JOIN request_assignments a
           ON a.request_id=p.request_id AND a.nurse_id=p.nurse_id
           AND a.source_type='MARKETPLACE_PROPOSAL' AND a.source_id=p.id
         WHERE p.request_id=$1 AND (p.accepted_idempotency_key=$2 OR (p.id=$3 AND p.status='ACCEPTED'))
         ORDER BY (p.accepted_idempotency_key=$2) DESC NULLS LAST LIMIT 1`,
        [requestId,cleanKey,proposalId],
      )).rows[0];
      if (prior) {
        if (prior.id !== proposalId) {
          throw new ConflictException({code:'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PROPOSAL'});
        }
        if (!prior.assignment_id) throw new ConflictException({code:'ASSIGNMENT_REPLAY_UNVERIFIABLE'});
        if (prior.assignment_status==='RESERVED' || prior.assignment_status==='ACTIVE') {
          await assertAssignmentReservation(client,{assignmentId:prior.assignment_id,requestId,nurseId:prior.nurse_id,
            currencyCode:request.currency_code,snapshot:prior.commission_policy_snapshot});
        }
        return {
          assigned: true as const,
          activeAssignment: prior.assignment_status==='RESERVED' || prior.assignment_status==='ACTIVE',
          assignmentId: prior.assignment_id,
          assignmentStatus: prior.assignment_status,
          requestId,
          proposalId: prior.id,
          nurseId: prior.nurse_id,
          expectedArrivalAt: prior.proposed_arrival_at,
          replayed: true,
        };
      }

      if (request.status !== 'OPEN_FOR_PROPOSALS') {
        throw new ConflictException({
          code: 'REQUEST_ALREADY_ASSIGNED',
          message: 'تم إسناد هذا الطلب بالفعل أو لم يعد متاحاً في السوق المفتوح',
        });
      }

      if (dto?.requestVersion != null && request.version !== dto.requestVersion) {
        throw new ConflictException({ code: 'REQUEST_VERSION_CONFLICT' });
      }

      // 2. Lookup nurse_id without locking proposal first so canonical lock order holds:
      //    care_requests -> nurses -> marketplace_proposals -> nurse_financial_accounts
      const lookup = await client.query(
        `SELECT nurse_id FROM marketplace_proposals WHERE id = $1 AND request_id = $2`,
        [proposalId, requestId],
      );
      if (!lookup.rowCount) throw new NotFoundException({ code: 'PROPOSAL_NOT_FOUND' });

      // 3. Lock Nurse BEFORE locking Proposal
      const nurseRes = await client.query(
        `SELECT n.id, n.user_id, n.verified, n.work_status
         FROM nurses n
         WHERE n.id = $1
         FOR UPDATE`,
        [lookup.rows[0].nurse_id],
      );
      if (!nurseRes.rowCount) throw new NotFoundException({ code: 'NURSE_NOT_FOUND' });
      const nurse = nurseRes.rows[0];

      // 4. Lock Proposal
      const propRes = await client.query(
        `SELECT id, request_id, nurse_id, status, proposed_arrival_at,
                estimated_service_minutes, estimated_nurse_earning, proposal_version,
                expires_at
         FROM marketplace_proposals
         WHERE id = $1 AND request_id = $2
         FOR UPDATE`,
        [proposalId, requestId],
      );
      if (!propRes.rowCount) throw new NotFoundException({ code: 'PROPOSAL_NOT_FOUND' });
      const proposal = propRes.rows[0];

      if (proposal.status !== 'PENDING') {
        throw new ConflictException({
          code: 'PROPOSAL_NOT_PENDING',
          message: 'هذا العرض لم يعد متاحاً للقبول',
        });
      }

      if (new Date(proposal.expires_at) <= new Date()) {
        throw new ConflictException({
          code: 'PROPOSAL_EXPIRED',
          message: 'انتهت مدة صلاحية هذا العرض',
        });
      }

      if (dto?.proposalVersion != null && proposal.proposal_version !== dto.proposalVersion) {
        throw new ConflictException({
          code: 'PROPOSAL_VERSION_CONFLICT',
          message: 'تم تحديث العرض من قبل الممرض، يرجى مراجعة تفاصيل العرض المحدث',
        });
      }

      if (!nurse.verified) {
        throw new ConflictException({ code: 'NURSE_NOT_VERIFIED' });
      }

      // 4. Re-evaluate every mutable eligibility invariant after all
      // contested rows have been locked.
      const proposedArrival = new Date(proposal.proposed_arrival_at);
      const estimatedMinutes = proposal.estimated_service_minutes || 30;
      const proposedEnd = new Date(proposedArrival.getTime() + estimatedMinutes * 60000);

      const eligibility = await this.eligibility.checkAcceptanceEligibility(
        nurse.id,
        requestId,
        proposedArrival,
        estimatedMinutes,
        client,
      );
      if (!eligibility.eligible) {
        const primaryReason = eligibility.reason ?? 'NURSE_NOT_ELIGIBLE';
        // Persist the invalidation and report the conflict only after commit;
        // throwing here would silently roll the invalidation back.
        await client.query(
          `UPDATE marketplace_proposals
           SET status = 'INVALIDATED', invalidation_reason = $2, invalidated_at=now(), updated_at = now()
           WHERE id = $1`,
          [proposal.id, primaryReason],
        );
        return { assigned: false as const, rejection: primaryReason, reasons: eligibility.reasons };
      }

      // 6. Invalidate overlapping proposals by this nurse for other open requests
      const bufferMs = 30 * 60000;
      const windowStart = new Date(proposedArrival.getTime() - bufferMs).toISOString();
      const windowEnd = new Date(proposedEnd.getTime() + bufferMs).toISOString();

      await client.query(
        `UPDATE marketplace_proposals
         SET status = 'INVALIDATED',
             invalidation_reason = 'NURSE_COMMITTED_ELSEWHERE',
             updated_at = now()
         WHERE nurse_id = $1
           AND id != $2
           AND status = 'PENDING'
           AND (proposed_arrival_at < $4::timestamptz AND proposed_arrival_at + interval '60 minutes' > $3::timestamptz)`,
        [nurse.id, proposal.id, windowStart, windowEnd],
      );

      // 7. Final assignment, lifecycle transition, channel closure, and
      // duplicate prevention are centralized in the orchestrator.
      const assigned = await this.assignments.assignLocked(client, {
        request,
        nurseId: nurse.id,
        actor: 'PATIENT',
        actorUserId: patientUserId,
        source: 'MARKETPLACE_PROPOSAL',
        sourceId: proposal.id,
        plannedStart: proposedArrival,
        plannedEnd: proposedEnd,
        reserveImmediately: false,
      });

      if (cleanKey) {
        await client.query(
          `UPDATE marketplace_proposals SET accepted_idempotency_key = $2 WHERE id = $1`,
          [proposal.id, cleanKey],
        );
      }

      // 11. Record Request Event
      await client.query(
        `INSERT INTO request_events(request_id, actor_user_id, event_type, payload)
         VALUES($1, $2, 'marketplace.proposal.accepted', $3::jsonb)`,
        [
          requestId,
          patientUserId,
          JSON.stringify({
            proposalId: proposal.id,
            nurseId: nurse.id,
            proposedArrivalAt: proposal.proposed_arrival_at,
          }),
        ],
      );

      // 12. Create Durable Outbox Events
      // A: Notify Nurse
      await client.query(
        `INSERT INTO outbox_events(event_type, aggregate_id, payload)
         VALUES('marketplace.proposal.accepted', $1, $2::jsonb)`,
        [
          proposal.id,
          JSON.stringify(buildNotificationPayload({
            eventType: 'marketplace.proposal.accepted',
            recipientUserId: nurse.user_id,
            recipientRole: 'NURSE',
            targetApp: 'NURSE_APP',
            requestId,
            assignmentId: assigned.assignmentId,
            proposalId: proposal.id,
            entityVersion: Number(request.version) + 1,
            extra: {
              nurseUserId: nurse.user_id,
              proposedArrivalAt: proposal.proposed_arrival_at,
            },
          })),
        ],
      );

      // B: Patient assignment confirmation & tracking event
      await client.query(
        `INSERT INTO outbox_events(event_type, aggregate_id, payload)
         VALUES('request.assigned', $1, $2::jsonb)`,
        [
          requestId,
          JSON.stringify(buildNotificationPayload({
            eventType: 'request.assigned',
            recipientUserId: patientUserId,
            recipientRole: 'PATIENT',
            targetApp: 'PATIENT_APP',
            requestId,
            assignmentId: assigned.assignmentId,
            proposalId: proposal.id,
            entityVersion: Number(request.version) + 1,
            skipPush: true,
            extra: {
              nurseId: nurse.id,
              nurseUserId: nurse.user_id,
              patientUserId,
              expectedArrivalAt: proposal.proposed_arrival_at,
            },
          })),
        ],
      );

      return {
        assigned: true,
        activeAssignment: true,
        assignmentStatus: 'RESERVED',
        assignmentId: assigned.assignmentId,
        requestId,
        proposalId: proposal.id,
        nurseId: nurse.id,
        expectedArrivalAt: proposal.proposed_arrival_at,
      };
    });
    if (!outcome.assigned) {
      throw new ConflictException({ code: outcome.rejection, reasons: outcome.reasons });
    }
    return outcome;
  }
}
