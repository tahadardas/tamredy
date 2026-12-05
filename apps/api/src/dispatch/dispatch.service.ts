import { assertAssignmentReservation } from '../wallet/financial-reservations.service.js';
import { recordUnresolvedTravel } from '../pricing/billing-exceptions.service.js';
import { OperationalMetricsService } from '../observability/operational-metrics.service.js';
import { NurseWorkStatusDerivationService } from '../nurses/nurse-work-status-derivation.service.js';
import { ConflictException, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { DbService } from '../db/db.service.js';
import { conflict, gone, invalid, missing } from '../common/errors.js';
import { computeBill, ruleFromRow } from '../pricing/pricing.js';
import { FeesService } from '../pricing/fees.service.js';
import { RoutesService } from '../maps/routes.service.js';
import { NurseEligibilityEngine } from './nurse-eligibility.engine.js';
import { transitionRequest } from '../requests/request-lifecycle.js';
import { AssignmentOrchestrator } from './assignment.orchestrator.js';
import { BillingService } from '../pricing/billing.service.js';
import { buildNotificationPayload } from '../notifications/notification-routing.js';
import { LiveLocationReadService, type LiveLocationSnapshot, haversineDistanceMeters } from '../live-location/live-location-read.service.js';
import { locationRejection, validLocation } from '../../../../packages/backend-policy/live-location.mjs';
import { recordDepartureTravelEvidence, snapshotTravelDistance } from './travel-distance.js';
import type { PoolClient } from 'pg';
import { closeVisitSafetySessions } from '../requests/visit-safety-closure.js';
import { assertVisitClosureReservations } from '../requests/visit-closure-reservations.js';

interface AdminVisitCompletion {
  reason: string;
  expectedVersion: number;
  endedAtDamascus: string;
}

async function assertDocumentedVisitIsUnbilled(client: PoolClient, requestId: string, assignmentId: string) {
  const {has_billing} = (await client.query(`
    SELECT EXISTS (SELECT 1 FROM care_requests WHERE id=$1 AND
      (billed_at IS NOT NULL OR paid_at IS NOT NULL OR amount_due IS NOT NULL OR payment_status<>'NOT_DUE'))
      OR EXISTS (SELECT 1 FROM invoices WHERE request_id=$1)
      OR EXISTS (SELECT 1 FROM cash_collections cc JOIN visits v ON v.id=cc.visit_id
        JOIN request_assignments a ON a.id=v.assignment_id WHERE a.request_id=$1)
      OR EXISTS (SELECT 1 FROM visits WHERE assignment_id=$2 AND completed_at IS NOT NULL)
      AS has_billing
  `, [requestId,assignmentId])).rows[0];
  if (has_billing) conflict('DOCUMENTED_VISIT_BILLING_REVIEW_REQUIRED');
  await assertVisitClosureReservations(client,requestId,assignmentId);
  await closeVisitSafetySessions(client,requestId,assignmentId);
}

async function replayDocumentedVisit(client: PoolClient, actorId: string, requestId: string, input: AdminVisitCompletion) {
  const replay=(await client.query<{assignment_id:string;outcome:string;reason:string}>(`
    SELECT a.id AS assignment_id,v.outcome,a.reason
    FROM request_status_transitions tr
    JOIN request_assignments a ON a.request_id=tr.request_id AND a.id::text=tr.metadata->>'assignmentId'
    JOIN visits v ON v.assignment_id=a.id
    JOIN audit_log al ON al.target_id=tr.request_id AND al.target_type='care_request'
      AND al.action='visit.admin_completed' AND al.actor_user_id=tr.actor_user_id
      AND al.detail->>'assignmentId'=a.id::text AND al.detail->>'reason'=$4
    WHERE tr.request_id=$1 AND tr.actor_user_id=$2 AND tr.from_version=$3
      AND tr.actor_kind='ADMIN' AND tr.to_status='COMPLETED' AND tr.reason='VISIT_ADMIN_COMPLETED'
      AND v.completed_at=($5::timestamp AT TIME ZONE 'Asia/Damascus')
      AND (al.detail->>'actualEndedAt')::timestamptz=v.completed_at
    LIMIT 1
  `,[requestId,actorId,input.expectedVersion,input.reason,input.endedAtDamascus])).rows[0];
  if (!replay) conflict('DOCUMENTED_VISIT_ALREADY_COMPLETED');
  return {requestId,assignmentId:replay.assignment_id,status:'COMPLETED',visitOutcome:replay.outcome,
    visitOutcomeReason:replay.reason,replayed:true};
}

@Injectable()
export class DispatchService {
  constructor(
    private readonly db: DbService,
    private readonly eligibility: NurseEligibilityEngine,
    private readonly assignments: AssignmentOrchestrator,
    private readonly billing: BillingService,
    private readonly fees: FeesService,
    private readonly routes: RoutesService,
    @Optional() private readonly liveLocationRead?: LiveLocationReadService,
    @Optional() private readonly workStatus: NurseWorkStatusDerivationService = new NurseWorkStatusDerivationService(liveLocationRead),
    @Optional() private readonly metrics: OperationalMetricsService = new OperationalMetricsService(),
  ) {}

  async offersForUser(userId:string,after:string|null=null,limit=20,snapshotAt=new Date(),deviceSessionId?:string) {
    const nurse=(await this.db.query('SELECT id FROM nurses WHERE user_id=$1',[userId])).rows[0];
    if (!nurse) return [];
    const location=await this.liveLocationRead?.getNurseLocation(nurse.id,undefined,deviceSessionId)
      .catch(error=>{if (error instanceof ServiceUnavailableException) return null; throw error;});
    const results = await this.db.query(`SELECT o.id,o.request_id,o.expires_at,o.wave_no,statement_timestamp() AS server_now,
      n.user_id AS "recipientUserId",
      s.title_ar,s.code AS service_code,coalesce(items.minutes,s.expected_minutes) AS expected_minutes,
      ST_Y(cr.location::geometry) AS patient_lat,ST_X(cr.location::geometry) AS patient_lng,
      coalesce(cr.search_max_location_seconds,120) AS max_age,coalesce(cr.search_max_accuracy_meters,100) AS max_accuracy,
      cr.price_amount,cr.currency_code,cr.commission_bps,
      (cr.price_amount-policy.reservation_amount)::text AS nurse_share,
      policy.base_bps AS "baseCommissionBps",policy.applied_bps AS "appliedCommissionBps",
      policy.reservation_amount::text AS "estimatedCommission",
      (cr.price_amount-policy.reservation_amount)::text AS "estimatedNurseShare",
      cr.currency_code AS "currencyCode",policy.tier_policy_signature AS "commissionPolicyVersion",
      coalesce(items.service_count,1) AS "serviceCount",coalesce(items.quantity,1) AS "totalQuantity",
      coalesce(items.minutes,s.expected_minutes) AS "totalExpectedMinutes",
      coalesce(items.summary,jsonb_build_array(jsonb_build_object(
        'title',s.title_ar,'quantity',1,'expectedMinutes',s.expected_minutes))) AS "serviceItems",
      'ضمن نطاق الخدمة' AS area
      FROM request_offers o JOIN nurses n ON n.id=o.nurse_id
      JOIN care_requests cr ON cr.id=o.request_id JOIN services s ON s.id=cr.service_id
      CROSS JOIN LATERAL resolve_nurse_commission(n.id,cr.commission_bps,cr.price_amount) policy
      LEFT JOIN LATERAL (
        SELECT count(*)::int AS service_count,sum(i.quantity)::int AS quantity,sum(i.expected_minutes)::int AS minutes,
          jsonb_agg(jsonb_build_object('title',sku.title_ar,'quantity',i.quantity,
            'expectedMinutes',i.expected_minutes) ORDER BY i.created_at,i.id) AS summary
        FROM care_request_items i JOIN services sku ON sku.id=i.service_id WHERE i.request_id=cr.id
        HAVING count(*)>0
      ) items ON true
      WHERE n.user_id=$1 AND o.status='OPEN' AND o.expires_at>$4 AND cr.status='OFFERING'
        AND ($2::uuid IS NULL OR (o.expires_at,o.id)>(SELECT previous.expires_at,previous.id
          FROM request_offers previous WHERE previous.id=$2 AND previous.nurse_id=n.id))
      ORDER BY o.expires_at,o.id LIMIT $3`,[userId,after,limit,snapshotAt]);
    // Privacy: no exact patient coordinate, full address or phone before assignment.
    return results.rows.map(({patient_lat,patient_lng,max_age,max_accuracy,...offer})=>{
      const rejection=locationRejection(location??null,max_age,max_accuracy);
      const distanceMeters=location && !rejection
        ? Math.round(haversineDistanceMeters(location.latitude,location.longitude,Number(patient_lat),Number(patient_lng))) : null;
      return {...offer,distance_m:distanceMeters,distanceMeters,
        distanceFreshness:distanceMeters!==null?'fresh':rejection==='LOCATION_STALE'?'stale':'unavailable',
        distanceSource:distanceMeters!==null?location?.source:null};
    });
  }

  private async offerRevision(userId:string,snapshotAt:Date):Promise<string> {
    return String((await this.db.query(`SELECT nurse_open_offer_revision(
      (SELECT id FROM nurses WHERE user_id=$1),$2
    ) AS revision`,[userId,snapshotAt])).rows[0]?.revision);
  }

  async offerPage(userId:string,after:string|null,providedSnapshot?:string,deviceSessionId?:string) {
    const supplied=providedSnapshot?.match(/^([0-9a-f]{64})\.(\d{13})$/);
    const milliseconds=supplied?Number(supplied[2]):Date.now();
    if ((after && !providedSnapshot) || (providedSnapshot && (!supplied ||
      milliseconds>Date.now()+1000 || milliseconds<Date.now()-120_000))) conflict('OFFER_SNAPSHOT_CHANGED');
    const snapshotAt=new Date(milliseconds);
    const revision=await this.offerRevision(userId,snapshotAt);
    if (supplied && supplied[1]!==revision) conflict('OFFER_SNAPSHOT_CHANGED');
    const snapshotId=`${revision}.${milliseconds}`;
    const rows=await this.offersForUser(userId,after,21,snapshotAt,deviceSessionId);
    if (revision!==await this.offerRevision(userId,snapshotAt)) conflict('OFFER_SNAPSHOT_CHANGED');
    const items=rows.slice(0,20);
    const hasMore=rows.length>20;
    return {items,complete:!hasMore,hasMore,snapshotId,snapshotAt:snapshotAt.toISOString(),
      nextCursor:hasMore?items.at(-1)?.id??null:null};
  }

  async accept(userId:string,offerId:string,deviceSessionId?:string) {
    let preloaded:LiveLocationSnapshot|null|undefined;
    let locationUnavailable=false;
    if (this.liveLocationRead) {
      const owned=(await this.db.query(`SELECT o.nurse_id FROM request_offers o JOIN nurses n ON n.id=o.nurse_id
        WHERE o.id=$1 AND n.user_id=$2`,[offerId,userId])).rows[0];
      if (!owned) missing();
      try {
        preloaded=await this.liveLocationRead.readForEligibility(owned.nurse_id);
        if (deviceSessionId && preloaded?.sessionId!==deviceSessionId) preloaded=null;
      } catch(error) {
        if (!(error instanceof ServiceUnavailableException)) throw error;
        locationUnavailable=true;
      }
    }
    return this.metrics.time('assignment_transaction_duration',()=>this.db.transaction(async c => {
      // Lock the request reached through an offer owned by this nurse.
      const rr=await this.metrics.time('request_lock_wait',()=>c.query(`SELECT r.*,o.nurse_id AS offer_nurse_id,
        (SELECT sum(expected_minutes)::int FROM care_request_items WHERE request_id=r.id) AS expected_minutes
        FROM request_offers o JOIN care_requests r ON r.id=o.request_id JOIN nurses n ON n.id=o.nurse_id
        WHERE o.id=$1 AND n.user_id=$2 FOR UPDATE OF r`,[offerId,userId]));
      const request=rr.rows[0];
      if (!request) missing();
      const {id:requestId,offer_nurse_id:nurseId}=request;
      const nightPolicy = process.env.GUARDIAN_NIGHT_POLICY_ENABLED === 'true';
      const companion = nightPolicy ? (await c.query(`WITH review AS (
        SELECT decision,effective_until FROM safety_visit_reviews WHERE request_id=$1
        ORDER BY created_at DESC,id DESC LIMIT 1
      ) SELECT v.companion_id FROM safety_visit_companions v CROSS JOIN review r
        WHERE v.request_id=$1 AND v.nurse_id=$2 AND v.confirmed_at IS NOT NULL
          AND r.decision='REQUIRE_COMPANION' AND r.effective_until>clock_timestamp()`,
      [requestId,nurseId])).rows[0]?.companion_id : undefined;
      await this.metrics.time('nurse_lock_wait',()=>c.query(
        'SELECT id FROM nurses WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
        [companion?[nurseId,companion]:[nurseId]]));
      const oo=await c.query(`SELECT o.status, o.expires_at > clock_timestamp() AS unexpired,
          o.search_generation=coalesce(r.search_started_at,'-infinity'::timestamptz) AS current_search
        FROM request_offers o JOIN care_requests r ON r.id=o.request_id WHERE o.id=$1 FOR UPDATE OF o`,[offerId]);
      const offer=oo.rows[0];
      if (offer?.status === 'ACCEPTED') {
        const assignment = (await c.query(`SELECT id,status,commission_policy_snapshot FROM request_assignments
          WHERE request_id=$1 AND nurse_id=$2 AND source_type='INSTANT_OFFER' AND source_id=$3`,
        [requestId,nurseId,offerId])).rows[0];
        if (!assignment) conflict('ASSIGNMENT_REPLAY_UNVERIFIABLE');
        if (assignment.status==='ACTIVE' || assignment.status==='RESERVED') {
          await assertAssignmentReservation(c,{assignmentId:assignment.id,nurseId,requestId,
            currencyCode:request.currency_code,snapshot:assignment.commission_policy_snapshot});
        }
        const snapshot = assignment.commission_policy_snapshot;
        const commissionEstimate = snapshot?.estimatedNurseShare == null ? null : {
          currencyCode:snapshot.currencyCode,estimatedCommission:snapshot.reservationAmount,
          estimatedNurseShare:snapshot.estimatedNurseShare,baseCommissionBps:snapshot.baseCommissionBps,
          appliedCommissionBps:snapshot.appliedCommissionBps,commissionPolicyVersion:snapshot.tierPolicyVersion,
        };
        return {assignmentId:assignment.id,requestId,
          status:assignment.status==='ACTIVE' ? request.status : assignment.status,
          assignmentStatus:assignment.status,replayed:true,commissionEstimate};
      }
      if(request?.status !== 'OFFERING') conflict('REQUEST_ALREADY_ASSIGNED_OR_CLOSED');
      if(!offer || offer.status!=='OPEN' || !offer.unexpired || !offer.current_search) gone();
      if (locationUnavailable) throw new ServiceUnavailableException({code:'LIVE_LOCATION_UNAVAILABLE'});
      // BUG-018: pass expected instant visit window [now, now + expectedMinutes] so
      // NurseEligibilityEngine + Exclusion Constraints enforce schedule conflicts uniformly.
      const expectedMins = Math.max(15,Number(request.expected_minutes??30));
      const plannedStart = new Date();
      const plannedEnd = new Date(plannedStart.getTime() + expectedMins * 60_000);
      const assigned = await this.assignments.assignLocked(c, {
        request,
        lockedEligibilityRequest:request,
        locationSnapshot:preloaded,
        nurseId,
        actor: 'NURSE',
        actorUserId: userId,
        source: 'INSTANT_OFFER',
        sourceId: offerId,
        plannedStart,
        plannedEnd,
        reserveImmediately: true,
      });
      const assignmentId=assigned.assignmentId;
      if (companion) await c.query(`INSERT INTO safety_companion_reservations(assignment_id,companion_id)
        VALUES($1,$2)`, [assignmentId,companion]);
      await this.metrics.time('outbox_insert_duration',()=>c.query(`
        WITH recorded AS (
          INSERT INTO request_events(request_id,actor_user_id,event_type,payload)
          VALUES($1,$2,'request.assigned',$3::jsonb)
        )
        INSERT INTO outbox_events(event_type,aggregate_id,payload) VALUES('request.assigned',$1,$4::jsonb)`,[
        requestId,userId,JSON.stringify({assignmentId,nurseId}),
        JSON.stringify(buildNotificationPayload({
          eventType:'request.assigned',recipientUserId:request.requester_user_id,recipientRole:'PATIENT',
          targetApp:'PATIENT_APP',requestId,assignmentId,offerId,entityVersion:Number(request.version)+1,
          extra:{nurseId},
        })),
      ]));
      return {assignmentId,requestId,status:'ASSIGNED',assignmentStatus:'ACTIVE',replayed:false,commissionEstimate:assigned.commissionEstimate};
    }));
  }

  async decline(userId: string, offerId: string) {
    const result=await this.db.query(`UPDATE request_offers o SET status='DECLINED'
      FROM nurses n WHERE o.id=$1 AND n.id=o.nurse_id AND n.user_id=$2 AND o.status='OPEN'
      RETURNING o.id`,[offerId,userId]);
    if (!result.rowCount) missing();
    return {status:'DECLINED'};
  }

  private async estimateDeparture(userId: string, assignmentId: string, deviceSessionId?:string) {
    if (!this.liveLocationRead) return null;
    const row = (await this.db.query(`SELECT n.id AS nurse_id,r.id AS request_id,
        coalesce(r.search_max_location_seconds,120) AS max_age_s,
        coalesce(r.search_max_accuracy_meters,100) AS max_acc_m,
        ST_Y(r.location::geometry) AS patient_lat,ST_X(r.location::geometry) AS patient_lng
      FROM request_assignments a JOIN care_requests r ON r.id=a.request_id AND r.status='ASSIGNED'
      JOIN nurses n ON n.id=a.nurse_id AND n.user_id=$1
      WHERE a.id=$2 AND a.status IN ('ACTIVE','RESERVED')`,[userId,assignmentId])).rows[0];
    if (!row) return null;
    const location = await this.liveLocationRead.getNurseLocation(row.nurse_id,undefined,deviceSessionId).catch(error => {
      if (error instanceof ServiceUnavailableException) return null;
      throw error;
    });
    if (!location || !validLocation(location,Number(row.max_age_s),Number(row.max_acc_m))) return null;
    const estimate = {location,requestId:String(row.request_id),duration:null as number|null,provider:null as string|null};
    if (!this.routes.configured) return estimate;
    try {
      const route = await this.routes.compute({lat:location.latitude,lng:location.longitude},
        {lat:Number(row.patient_lat),lng:Number(row.patient_lng)});
      if (Number.isSafeInteger(route.durationSeconds) && route.durationSeconds>=1 && route.durationSeconds<=86400) {
        estimate.duration=route.durationSeconds;
        estimate.provider=this.routes.provider;
      }
    } catch {
      // A map provider failure changes only ETA; a valid location can still be used for billing.
      return estimate;
    }
    return estimate;
  }

  async transition(userId: string, assignmentId: string, action: 'depart'|'arrive'|'start'|'complete',
    options?: { geofenceOverrideReason?: string; deviceSessionId?: string }) {
    return this.transitionAssignment(userId, assignmentId, action, options);
  }

  completeDocumentedVisit(adminId: string, requestId: string, input: AdminVisitCompletion) {
    const reason = input.reason.trim();
    if (!reason || reason.length > 500 || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion<1) {
      invalid('ADMINISTRATIVE_REASON_AND_VERSION_REQUIRED');
    }
    return this.transitionAssignment(adminId, requestId, 'complete', undefined, {...input,reason});
  }

  private async transitionAssignment(userId: string, targetId: string, action: 'depart'|'arrive'|'start'|'complete',
    options?: { geofenceOverrideReason?: string; deviceSessionId?: string }, admin?: AdminVisitCompletion) {
    const specs={
      depart:{from:'ASSIGNED',to:'EN_ROUTE',nurse:'EN_ROUTE'},
      arrive:{from:'EN_ROUTE',to:'ARRIVED',nurse:'EN_ROUTE'},
      start:{from:'ARRIVED',to:'IN_SERVICE',nurse:'IN_SERVICE'},
      complete:{from:'IN_SERVICE',to:'COMPLETED',nurse:'AVAILABLE'},
    } as const;
    const target=specs[action];
    const estimate = action === 'depart' ? await this.estimateDeparture(userId, targetId, options?.deviceSessionId) : null;
    const result = await this.db.transaction(async c => {
      const requestFields='id,status,booking_mode,version,requester_user_id,pricing,promo_snapshot,price_amount,currency_code,commission_bps,commission_bps_applied,travel_distance_m,search_max_location_seconds,search_max_accuracy_meters';
      const adminRequest=admin ? (await c.query(`
        SELECT ${requestFields} FROM care_requests WHERE id=$1
          AND EXISTS(SELECT 1 FROM users WHERE id=$2 AND role='ADMIN' AND status='ACTIVE') FOR UPDATE
      `,[targetId,userId])).rows[0] : null;
      if (admin) {
        if (!adminRequest) missing();
        if (adminRequest.status==='COMPLETED') return replayDocumentedVisit(c,userId,targetId,admin);
        if (admin.expectedVersion!==adminRequest.version) conflict('REQUEST_STATE_CHANGED');
      }
      const assignmentLookup=await c.query(`SELECT a.id AS assignment_id,a.request_id,a.nurse_id,n.user_id AS nurse_user_id
        FROM request_assignments a JOIN nurses n ON n.id=a.nurse_id
        WHERE ${admin ? "a.request_id=$1 AND a.status='ACTIVE'"
          : 'a.id=$1 AND n.user_id=$2'}
        LIMIT 1`,admin?[targetId]:[targetId,userId]);
      if(!assignmentLookup.rowCount) missing();
      const {assignment_id:assignmentId,request_id:requestId,nurse_id:nurseId,nurse_user_id:nurseUserId}=assignmentLookup.rows[0];
      const request=adminRequest??(await c.query(
        `SELECT ${requestFields} FROM care_requests WHERE id=$1 FOR UPDATE`,[requestId],
      )).rows[0];
      await c.query('SELECT id FROM nurses WHERE id=$1 FOR UPDATE',[nurseId]);
      const assignment=await c.query(`SELECT id,status,commission_policy_snapshot,
        planned_start_at IS NULL OR planned_start_at
          - travel_buffer_before_minutes*interval '1 minute'<=statement_timestamp() AS may_depart
        FROM request_assignments WHERE id=$1 FOR UPDATE`,[assignmentId]);
      if(!admin && request?.status===target.to && assignment.rowCount) {
        const visit=action==='complete' ? (await c.query(`SELECT v.outcome,a.reason
          FROM visits v JOIN request_assignments a ON a.id=v.assignment_id
          JOIN request_status_transitions tr ON tr.request_id=a.request_id AND tr.to_status='COMPLETED'
            AND tr.metadata->>'assignmentId'=a.id::text
          WHERE a.id=$1 AND v.completed_at IS NOT NULL`,[assignmentId])).rows[0] : null;
        if (action==='complete' && !visit) conflict('ASSIGNMENT_INACTIVE');
        return {requestId,assignmentId,status:target.to,visitOutcome:visit?.outcome??null,
          visitOutcomeReason:visit?.reason??null,replayed:true};
      }
      const assignmentStatus = assignment.rows[0]?.status;
      if(!assignment.rowCount || (assignmentStatus!=='ACTIVE' && !(action==='depart' && assignmentStatus==='RESERVED'))) {
        conflict('ASSIGNMENT_INACTIVE');
      }
      if(request?.status!==target.from) conflict('INVALID_STATE_TRANSITION');
      if (action === 'depart' && (assignmentStatus === 'RESERVED' || request.booking_mode === 'SCHEDULED')) {
        const eligibility = await this.eligibility.evaluate(nurseId,requestId,{context:'DEPART'},c);
        if (!eligibility.eligible) {
          const reasons = eligibility.reasons.map(reason => reason.code);
          const code = reasons[0] ?? 'NURSE_NOT_ELIGIBLE';
          if (code === 'SCHEDULED_DEPARTURE_TOO_EARLY') conflict(code);
          const eventType = 'visit.departure_blocked';
          const recorded = await c.query(`INSERT INTO request_events(request_id,actor_user_id,event_type,payload)
            SELECT $1,$2,$3,$4::jsonb WHERE NOT EXISTS (
              SELECT 1 FROM request_events WHERE request_id=$1 AND event_type=$3 AND payload->>'assignmentId'=$5
            ) RETURNING id`,[requestId,userId,eventType,JSON.stringify({assignmentId,reasons}),assignmentId]);
          if (recorded.rowCount) await c.query(`INSERT INTO outbox_events(event_type,aggregate_id,payload)
            VALUES($1,$2,$3::jsonb)`,[eventType,requestId,JSON.stringify(buildNotificationPayload({
            eventType,recipientUserId:request.requester_user_id,recipientRole:'PATIENT',requestId,
            extra:{recoveryRequired:true},
          }))]);
          return {departureConflict:{code,reasons,recoveryAction:'CONTACT_SUPPORT_FOR_REASSIGNMENT'}};
        }
      }
      if (action === 'depart' && assignmentStatus === 'RESERVED') {
        if (!assignment.rows[0]?.may_depart) conflict('SCHEDULED_DEPARTURE_TOO_EARLY');
        const executing=await c.query(`SELECT id FROM request_assignments WHERE nurse_id=$1
          AND status='ACTIVE' AND id<>$2`,[nurseId,assignmentId]);
        if (executing.rowCount) conflict('NURSE_HAS_ACTIVE_EXECUTION');
        try {
          await c.query(`UPDATE request_assignments SET status='ACTIVE' WHERE id=$1 AND status='RESERVED'`, [assignmentId]);
        } catch (error) {
          if ((error as { code?: string }).code === '23505') conflict('NURSE_HAS_ACTIVE_EXECUTION');
          throw error;
        }
      }
      if (action === 'arrive') {
        const reqCoords = (await c.query(
          `SELECT ST_Y(r.location::geometry) AS patient_lat, ST_X(r.location::geometry) AS patient_lng
           FROM care_requests r WHERE r.id=$1`,
          [requestId],
        )).rows[0];
        const liveLoc = await this.liveLocationRead?.getNurseLocation(nurseId,c,options?.deviceSessionId);
        if (!liveLoc) throw new ServiceUnavailableException({code:'LIVE_LOCATION_UNAVAILABLE'});
        const distanceM = haversineDistanceMeters(liveLoc.latitude,liveLoc.longitude,
          Number(reqCoords.patient_lat),Number(reqCoords.patient_lng));
        const valid = validLocation(liveLoc,120,150) && Number.isFinite(distanceM) && distanceM<=250;
        if (!valid) {
          const overrideReason=options?.geofenceOverrideReason?.trim();
          if (!overrideReason || overrideReason.length<5) conflict('ARRIVAL_GEOFENCE_FAILED');
          const detail=JSON.stringify({reason:overrideReason,assignmentId,distanceMeters:Math.round(distanceM),
            accuracyMeters:liveLoc.accuracyMeters,
            capturedAt:Number.isFinite(liveLoc.capturedAt.getTime())?liveLoc.capturedAt.toISOString():null,
            receivedAt:Number.isFinite(liveLoc.recordedAt.getTime())?liveLoc.recordedAt.toISOString():null});
          await c.query(`INSERT INTO request_events(request_id,actor_user_id,event_type,payload)
            VALUES($1,$2,'visit.arrival.geofence_override',$3::jsonb)`,[requestId,userId,detail]);
          await c.query(`INSERT INTO audit_log(actor_user_id,action,target_type,target_id,detail)
            VALUES($1,'visit.arrival.geofence_override','request',$2,$3::jsonb)`,[userId,requestId,detail]);
        }
      }
      if (action === 'start') {
        const eligibility = await this.eligibility.evaluate(nurseId, requestId, {context:'START',expectedSessionId:options?.deviceSessionId},c);
        if (!eligibility.eligible) {
          const code=eligibility.reasons[0]?.code??'NURSE_NOT_ELIGIBLE';
          if (code==='LIVE_LOCATION_UNAVAILABLE') throw new ServiceUnavailableException({code});
          conflict(code);
        }
      }
      if (action === 'depart') {
        let approvedEstimate=estimate && estimate.requestId===requestId && validLocation(estimate.location,
          request.search_max_location_seconds??120,request.search_max_accuracy_meters??100) ? estimate : null;
        if (approvedEstimate) {
          const session=await c.query(`SELECT 1 FROM device_sessions WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL FOR SHARE`,
          [approvedEstimate.location.sessionId,userId]);
          if (!session.rowCount) approvedEstimate=null;
        }
        if (approvedEstimate) {
          if (request.booking_mode==='SCHEDULED') {
            await snapshotTravelDistance(c,requestId,approvedEstimate.location,request.version,assignmentId);
          }
          if (request.pricing?.fees?.distanceEnabled===true && Number(request.pricing.fees.perKm)>0) {
            await recordDepartureTravelEvidence(c,{requestId,assignmentId,nurseUserId:userId,location:approvedEstimate.location});
          }
        }
        const duration = approvedEstimate?.duration ?? null;
        const provider = approvedEstimate?.provider ?? null;
        await c.query(`UPDATE request_assignments SET departed_at=statement_timestamp(),
          eta_reference_at=statement_timestamp(), eta_version=1,
          eta_duration_seconds=$2::integer,
          eta_provider=$3::text,
          expected_arrival_at=CASE WHEN $2::integer IS NOT NULL THEN statement_timestamp()+$2::integer*interval '1 second' ELSE NULL END,
          eta_status=CASE WHEN $2::integer IS NOT NULL THEN 'AVAILABLE' ELSE 'ETA_UNAVAILABLE' END
        WHERE id=$1`, [assignmentId, duration, provider]);
      }
      if(action==='arrive') {
        await c.query(`INSERT INTO visits(assignment_id,arrived_at) VALUES($1,now()) ON CONFLICT(assignment_id) DO NOTHING`,[assignmentId]);
      }
      if(action==='start') {
        const r=await c.query(`UPDATE visits SET started_at=now() WHERE assignment_id=$1 AND arrived_at IS NOT NULL AND started_at IS NULL`,[assignmentId]);
        if(r.rowCount!==1) conflict('VISIT_NOT_ARRIVED');
      }
      if(action==='complete') {
        const endedAt = admin ? (await c.query(`
          WITH requested_end AS (SELECT $2::timestamp AT TIME ZONE 'Asia/Damascus' AS at)
          SELECT to_char(at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS value
          FROM requested_end JOIN visits v ON v.assignment_id=$1
          WHERE at>v.started_at AND at<statement_timestamp()
        `, [assignmentId,admin.endedAtDamascus])).rows[0]?.value : null;
        if (admin) {
          if (!endedAt) conflict('INVALID_ACTUAL_VISIT_END');
          await assertDocumentedVisitIsUnbilled(c,requestId,assignmentId);
        }
        const notes = await c.query(`SELECT 1 FROM clinical_visit_notes
          WHERE request_id=$1 AND nurse_user_id=$2 AND assignment_id=$3
          AND status IN ('SUBMITTED','FINALIZED','AMENDED') AND length(btrim(clinical_notes))>0 FOR SHARE`,
        [requestId,nurseUserId,assignmentId]);
        if (!notes.rowCount) conflict('CLINICAL_VISIT_NOTE_REQUIRED');

        const outcomeItems = await c.query(
          `SELECT id, item_status, status_reason
           FROM care_request_items
           WHERE request_id=$1
           ORDER BY created_at, id
           FOR UPDATE`,
          [requestId],
        );
        if (!outcomeItems.rowCount || outcomeItems.rows.some(item => item.item_status === 'PENDING')) {
          conflict('REQUEST_ITEMS_REQUIRE_OUTCOME');
        }

        const hasCompletedItem = outcomeItems.rows.some(item => item.item_status === 'COMPLETED');
        if (!hasCompletedItem) {
          // BUG-013: explicit medical-inability / patient-refusal visit completion without false billing
          const visitRow = await c.query(
            `UPDATE visits
             SET completed_at=coalesce($2::timestamptz,now()), outcome='NOT_PERFORMED'
             WHERE assignment_id=$1 AND started_at IS NOT NULL AND completed_at IS NULL
             RETURNING id`,
            [assignmentId,endedAt],
          );
          if (visitRow.rowCount !== 1) conflict('VISIT_NOT_STARTED');
          const noServiceReason = outcomeItems.rows.find(i => i.status_reason)?.status_reason ?? 'NO_SERVICE_DELIVERED';
          await c.query(
            `UPDATE request_assignments
             SET status='RELEASED', released_at=now(), reason=$2
             WHERE id=$1`,
            [assignmentId,noServiceReason],
          );
          await this.billing.settleNoServiceVisit(c, {
            requestId,
            visitId: visitRow.rows[0].id,
            nurseId,
            currencyCode: request.currency_code ?? 'SYP_NEW',
            actorUserId: userId,
            reason: noServiceReason,
          });
        } else {
          const r=await c.query(`UPDATE visits SET completed_at=coalesce($2::timestamptz,now()),outcome='COMPLETED'
            WHERE assignment_id=$1 AND started_at IS NOT NULL AND completed_at IS NULL`,[assignmentId,endedAt]);
          if(r.rowCount!==1) conflict('VISIT_NOT_STARTED');
          await c.query(`UPDATE request_assignments SET status='RELEASED',released_at=now(),reason='COMPLETED' WHERE id=$1`,[assignmentId]);
          // Full bill from the real time at the patient, using the pricing snapshot and commission policy snapshot taken at assignment.
          const t=await c.query(`SELECT id,EXTRACT(EPOCH FROM (completed_at-started_at)) AS secs,started_at
            FROM visits WHERE assignment_id=$1`,[assignmentId]);
          const pricing=request.pricing&&Object.keys(request.pricing).length?request.pricing:{basePrice:request.price_amount};
          const policySnapshot = assignment.rows[0]?.commission_policy_snapshot as { appliedCommissionBps?: number } | null;
          // Preserve the original assigned rate (including a valid zero). For
          // a legacy assignment without a tier snapshot use its stored request
          // rate instead of applying today's mutable tiers retroactively.
          const bps = Number(policySnapshot?.appliedCommissionBps ?? request.commission_bps_applied ?? request.commission_bps);
          const delivered = (await c.query(`SELECT
            coalesce(sum(unit_price*performed_quantity),0) AS base_price,
            coalesce(sum(round(expected_minutes::numeric*performed_quantity/quantity)),0) AS included_minutes,
            bool_and(performed_quantity=quantity AND item_status='COMPLETED') AS fully_performed
            FROM care_request_items WHERE request_id=$1`, [requestId])).rows[0];
          const rule=ruleFromRow(pricing);
          if (!delivered.fully_performed) {
            rule.basePrice=Number(delivered.base_price);
            rule.includedMinutes=Math.max(1,Number(delivered.included_minutes));
          }
          const distance=(await c.query(`SELECT coalesce(
            (SELECT distance_m FROM assignment_travel_distances WHERE assignment_id=$1),
            CASE WHEN (SELECT count(*) FROM request_assignments WHERE request_id=$2)=1
              THEN $3::integer ELSE NULL END) AS meters`,[assignmentId,requestId,request.travel_distance_m])).rows[0]?.meters;
          const bill=computeBill(rule,Number(t.rows[0]?.secs??0),{promo:request.promo_snapshot,fees:pricing.fees??null,
            arrivedAt:new Date(t.rows[0]?.started_at??Date.now()),travelMeters:distance==null?null:Number(distance),commissionBps:bps});
          await c.query(`UPDATE care_requests SET service_minutes=$2,gross_amount=$3,discount_amount=$4,surcharge_amount=$5,distance_fee=$6,tax_amount=$7,
            amount_due=$8::numeric,commission_bps_applied=$9,commission_amount=$10,nurse_earning=$11,owed_to_company=$12,
            payment_status=CASE WHEN $8::numeric=0 THEN 'PAID' ELSE 'DUE' END,billed_at=now() WHERE id=$1`,
            [requestId,bill.minutes,bill.gross,bill.discount,bill.surcharge,bill.distanceFee,bill.tax,bill.due,bill.commissionBps,bill.commission,bill.nurseEarning,bill.owedToCompany]);
          const issued = await this.billing.issueInvoice(
            c,requestId,t.rows[0].id,nurseId,request.currency_code ?? 'SYP_NEW',bill,{...pricing,travelDistanceStatus:bill.travelDistanceStatus},
          );
          if (bill.travelDistanceStatus==='UNRESOLVED' && Number(pricing.fees?.perKm)>0) {
            await recordUnresolvedTravel(c,t.rows[0].id,assignmentId,issued.invoice.id);
            await c.query(`INSERT INTO request_events(request_id,actor_user_id,event_type)
              VALUES($1,$2,'billing.travel_distance_unresolved')`,[requestId,userId]);
          }
        }
        if (admin) {
          await c.query(`INSERT INTO audit_log(actor_user_id,action,target_type,target_id,detail)
            VALUES($1,'visit.admin_completed','care_request',$2,
              jsonb_build_object('reason',$3::text,'actualEndedAt',$4::timestamptz,'assignmentId',$5::uuid))`,
          [userId,requestId,admin.reason,endedAt,assignmentId]);
        }
      }
      await transitionRequest(c, {
        requestId,
        fromStatus: request.status,
        toStatus: target.to,
        currentVersion: request.version,
        actor: admin ? 'ADMIN' : 'NURSE',
        actorUserId: userId,
        reason: admin ? 'VISIT_ADMIN_COMPLETED' : `VISIT_${action.toUpperCase()}`,
        metadata: { assignmentId, nurseId },
      });
      if(action==='complete') {
        await this.workStatus.restore(c,nurseId);
      } else {
        await c.query('UPDATE nurses SET work_status=$2,updated_at=now() WHERE id=$1',[nurseId,target.nurse]);
      }
      await c.query(`INSERT INTO request_events(request_id,actor_user_id,event_type) VALUES($1,$2,$3)`,[requestId,userId,`visit.${action}`]);
      await c.query(`INSERT INTO outbox_events(event_type,aggregate_id,payload) VALUES($1,$2,$3::jsonb)`,[
        `visit.${action}`,
        requestId,
        JSON.stringify(buildNotificationPayload({
          eventType: `visit.${action}`,
          recipientUserId: request.requester_user_id,
          recipientRole: 'PATIENT',
          targetApp: 'PATIENT_APP',
          requestId,
          assignmentId,
          entityVersion: Number(request.version) + 1,
        })),
      ]);
      // (payload carries ids only; the bill is read over REST)
      const visitOutcome=action==='complete'
        ? (await c.query(`SELECT v.outcome,a.reason FROM visits v JOIN request_assignments a ON a.id=v.assignment_id
          WHERE a.id=$1`,[assignmentId])).rows[0] : null;
      return {requestId,assignmentId,status:target.to,visitOutcome:visitOutcome?.outcome??null,
        visitOutcomeReason:visitOutcome?.reason??null,replayed:false};
    });
    if ('departureConflict' in result && result.departureConflict) throw new ConflictException(result.departureConflict);
    return result;
  }
}
