import { notifyMarketplaceNurses } from '../marketplace/marketplace-notifications.js';
import { verifyVisitLocation } from './visit-location-policy.js';
import { NurseWorkStatusDerivationService } from '../nurses/nurse-work-status-derivation.service.js';
import { FeatureCapabilitiesService } from '../capabilities/feature-capabilities.service.js';
import { cancelRequest, cancellationClassification } from './cancellation.service.js';
import type { CancelRequestDto } from './cancel-request.dto.js';
import { createHash } from 'node:crypto';
import { perfStage } from '../../../../packages/backend-policy/perf-trace.mjs';
import { Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { DbService } from '../db/db.service.js';
import { CreateRequestDto } from '../common/dto.js';
import { conflict, forbidden, invalid, missing } from '../common/errors.js';
import { PageArgs, makePage } from '../common/pagination.js';
import { PromoService, toRule } from '../pricing/promo.service.js';
import { FeesService } from '../pricing/fees.service.js';
import { AutoDiscountService } from '../pricing/auto-discounts.service.js';
import { PricingCompositionService } from '../pricing/pricing-composition.service.js';

import { saveSchedule, validateAppointment, verifyScheduledSafetyForServices } from '../scheduling/scheduling.js';
import { buildNotificationPayload } from '../notifications/notification-routing.js';
import { LiveLocationReadService, patientTrackingLocation } from '../live-location/live-location-read.service.js';

@Injectable()
export class RequestsService {
  constructor(
    private readonly db: DbService,
    private readonly promos: PromoService,
    private readonly fees: FeesService = new FeesService(),
    private readonly autos: AutoDiscountService = new AutoDiscountService(),
    private readonly pricingComposition: PricingCompositionService = new PricingCompositionService(promos, fees, autos),
    @Optional() private readonly liveLocationRead?: LiveLocationReadService,
    @Optional() private readonly capabilities: FeatureCapabilitiesService = new FeatureCapabilitiesService(db),
    private readonly workStatus: NurseWorkStatusDerivationService = new NurseWorkStatusDerivationService(),
  ) {}
  async create(userId: string, dto: CreateRequestDto, key: string) {
    if (!key || key.length > 128) invalid('Idempotency-Key required, maximum 128 chars');
    if (!dto.nonEmergencyConfirmed) invalid('Emergency triage declaration is mandatory');
    const digest = createHash('sha256').update(JSON.stringify(dto)).digest('hex');
    const received = performance.now();
    const result = await this.db.transaction(async client => {
      const owner = (await client.query("SELECT status,closure_requested_at FROM users WHERE id=$1 FOR SHARE", [userId])).rows[0];
      if (owner?.status!=='ACTIVE') forbidden();
      // One statement claims or locks the key; a concurrent duplicate waits here and sees the committed row.
      const k = await client.query(`INSERT INTO request_create_keys(user_id,key,request_hash) VALUES($1,$2,$3)
        ON CONFLICT (user_id,key) DO UPDATE SET request_hash=request_create_keys.request_hash
        RETURNING request_hash,request_id`, [userId,key,digest]);
      if (k.rows[0].request_hash !== digest) conflict('IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD');
      if (k.rows[0].request_id) {
        const replayed = await this.findOneWithRunner(client, userId, k.rows[0].request_id);
        return {
          ...replayed,
          clinicalApprovalStatus: replayed.clinical_approval_status,
          ...(replayed.scheduled_at ? { scheduledAt: replayed.scheduled_at } : {}),
          estimate: null,
          promoCode: null,
          replayed: true,
        };
      }
      if (owner.closure_requested_at) conflict('ACCOUNT_CLOSURE_PENDING');
      const appointment = validateAppointment(dto.scheduledAt);
      if (dto.bookingMode === 'SCHEDULED' && !appointment) invalid('SCHEDULED_TIME_REQUIRED');
      if (dto.bookingMode !== undefined && dto.bookingMode !== 'SCHEDULED' && appointment) {
        invalid('SCHEDULED_TIME_REQUIRES_SCHEDULED_MODE');
      }
      if (dto.bookingMode !== 'OPEN' && (dto.openDurationMinutes !== undefined || dto.latestAcceptableArrivalAt)) {
        invalid('OPEN_MARKETPLACE_FIELDS_REQUIRE_OPEN_MODE');
      }
      const bookingMode = dto.bookingMode ?? (appointment ? 'SCHEDULED' : 'INSTANT');
      this.capabilities.assertBookingMode(bookingMode);
      // Read inside this transaction, never cached: a paused order intake must reject immediately.
      const settings = new Map((await client.query(`SELECT key,value FROM app_settings WHERE key=ANY($1::text[])`,
        [['orders','dispatch']])).rows.map(row => [row.key, row.value]));
      await this.capabilities.assertAccepting(client, { value: settings.get('orders') });
      const beneficiary = await client.query(`SELECT id FROM beneficiaries WHERE id=$1 AND owner_user_id=$2 AND consent_status='GRANTED'`,[dto.beneficiaryId,userId]);
      if (!beneficiary.rowCount) forbidden();
      const verifiedInstantLocation = verifyVisitLocation(dto,bookingMode);

      const pricingStarted = performance.now();
      const composed = await this.pricingComposition.compose(client, {
        patientUserId: userId,
        items: dto.items,
        serviceIds: dto.serviceIds,
        serviceId: dto.serviceId,
        promoCode: dto.promoCode,
        consumePromoLock: true,
      });

      perfStage('api.request_pricing', performance.now() - pricingStarted);

      if (appointment) await verifyScheduledSafetyForServices(client, composed.serviceIds, appointment);

      const {
        canonicalItems,
        primaryService,
        combinedPricingRule: combinedRule,
        totalBasePrice,
        combinedCommissionBps,
        promo,
        autoDiscount: auto,
        feeSnapshot,
        clinicalRequirements,
        currencyCode,
        estimate,
      } = composed;
      const primaryServiceId = primaryService.id;
      const needsClinicalApproval = clinicalRequirements.requiresPrescription || clinicalRequirements.requiresClinicalReview;

      const isOpenMode = dto.bookingMode === 'OPEN';
      let initialStatus = 'OFFERING';
      if (isOpenMode) initialStatus = 'OPEN_FOR_PROPOSALS';
      else if (appointment) initialStatus = 'SCHEDULED';

      const now = new Date();
      const openDurationMins = dto.openDurationMinutes ?? 120;
      const openExpiresAt = isOpenMode && !needsClinicalApproval
        ? new Date(now.getTime() + openDurationMins * 60000)
        : null;
      const latestArrivalAt = isOpenMode
        ? (dto.latestAcceptableArrivalAt ? new Date(dto.latestAcceptableArrivalAt) : new Date(now.getTime() + (openDurationMins + 60) * 60000))
        : null;

      const policy = settings.get('dispatch');
      const openSearch = !isOpenMode && !needsClinicalApproval && !appointment &&
        process.env.OPEN_DISPATCH_ENABLED === 'true' && policy?.openEnabled === true;

      const insertStarted = performance.now();
      const r = await client.query(`INSERT INTO care_requests(
        requester_user_id, beneficiary_id, service_id, location, location_source, address_text,
        status, price_amount, currency_code, commission_bps, pricing, promo_id, promo_snapshot,
        booking_mode, original_booking_mode, marketplace_status, published_at, open_expires_at,
        latest_acceptable_arrival_at, area_id, clinical_approval_status, open_duration_minutes, original_latest_acceptable_arrival_at,
        instant_location_verified_at, search_started_at, search_expires_at, search_radius_meters,
        search_max_heartbeat_seconds, search_max_location_seconds, search_max_accuracy_meters
      )
      VALUES($1,$2,$3,ST_SetSRID(ST_MakePoint($4,$5),4326)::geography,$6,$7,$14,$8,$9,$10,$11::jsonb,$12,$13::jsonb,$15,$15,$16,$17,$18,$19,
        (SELECT a.id FROM areas a WHERE a.active AND a.lat IS NOT NULL AND a.lng IS NOT NULL
          ORDER BY ST_SetSRID(ST_MakePoint($4,$5),4326)::geography
            <-> ST_SetSRID(ST_MakePoint(a.lng,a.lat),4326)::geography LIMIT 1),
        $20,$21,$19,
        CASE WHEN $22::boolean THEN statement_timestamp() END,
        CASE WHEN $23::boolean THEN statement_timestamp() END,
        CASE WHEN $23::boolean THEN statement_timestamp()+$24::integer*interval '1 second' END,
        $25::integer,$26::integer,$27::integer,$28::integer)
      RETURNING id,version`,[
        userId,dto.beneficiaryId,primaryServiceId,dto.longitude,dto.latitude,dto.locationSource,dto.addressText,totalBasePrice,currencyCode,combinedCommissionBps,
        JSON.stringify({...combinedRule,fees:feeSnapshot}),promo?.id??null,promo?JSON.stringify(toRule(promo)):auto?JSON.stringify(auto):null, initialStatus,
        bookingMode, isOpenMode ? 'OPEN_FOR_PROPOSALS' : (appointment ? 'INITIAL' : 'SEARCHING'),
        isOpenMode && !needsClinicalApproval ? now.toISOString() : null, openExpiresAt?.toISOString() ?? null,
        latestArrivalAt?.toISOString() ?? null, needsClinicalApproval ? 'PENDING' : 'NOT_REQUIRED', openDurationMins,
        verifiedInstantLocation, openSearch, openSearch ? policy.offerDurationSeconds ?? 60 : null,
        openSearch ? policy.radiusMeters ?? 10000 : null, openSearch ? policy.maxHeartbeatAgeSeconds ?? 60 : null,
        openSearch ? policy.maxLocationAgeSeconds ?? 120 : null, openSearch ? policy.maxLocationAccuracyMeters ?? 100 : null,
      ]);
      const request = r.rows[0];
      perfStage('api.request_insert_statement', performance.now() - insertStarted);
      perfStage('api.request_inserted', performance.now() - received);

      // Snapshot every selected service in one statement, and bind the idempotency key with it.
      const itemRows = canonicalItems.map(it => ({
        service_id: it.serviceId,
        quantity: it.quantity,
        unit_price: it.unitPrice,
        expected_minutes: it.expectedMinutes,
        pricing_snapshot: {
          basePrice: it.row.price_amount,
          currency: it.row.currency_code,
          includedMinutes: it.row.included_minutes,
          blockMinutes: it.row.block_minutes,
          blockPrice: it.row.block_price,
        },
        clinical_requirements_snapshot: {
          requiresPrescription: it.row.requires_prescription,
          requiresClinicalReview: it.row.requires_clinical_review,
          requiredSkills: it.row.required_skills,
          riskClassification: it.row.risk_classification,
        },
      }));
      await client.query(`
        WITH bound AS (
          UPDATE request_create_keys SET request_id=$1 WHERE user_id=$3 AND key=$4
        )
        INSERT INTO care_request_items(
          request_id, service_id, quantity, unit_price, expected_minutes,
          pricing_snapshot, clinical_requirements_snapshot
        )
        SELECT $1::uuid, i.service_id, i.quantity, i.unit_price, i.expected_minutes,
          i.pricing_snapshot, i.clinical_requirements_snapshot
        FROM jsonb_to_recordset($2::jsonb) AS i(
          service_id uuid, quantity integer, unit_price numeric, expected_minutes integer,
          pricing_snapshot jsonb, clinical_requirements_snapshot jsonb
        )
      `, [request.id, JSON.stringify(itemRows), userId, key]);

      if (needsClinicalApproval) {
        await client.query(`INSERT INTO request_clinical_reviews(
          request_id,required_prescription,required_clinical_review
        ) VALUES($1,$2,$3)`, [
          request.id,
          clinicalRequirements.requiresPrescription,
          clinicalRequirements.requiresClinicalReview,
        ]);
        if (appointment) await saveSchedule(client,request.id,appointment);
      }

      if (isOpenMode && !needsClinicalApproval) {
        await client.query(
          `INSERT INTO outbox_events(event_type, aggregate_id, payload)
           VALUES('marketplace.request.published', $1, $2::jsonb)`,
          [
            request.id,
            JSON.stringify(buildNotificationPayload({
              eventType: 'marketplace.request.published',
              recipientUserId: userId,
              recipientRole: 'PATIENT',
              targetApp: 'PATIENT_APP',
              requestId: request.id,
              entityVersion: request.version,
              expiresAt: openExpiresAt?.toISOString() ?? null,
              skipPush: true,
              extra: { openExpiresAt },
            })),
          ],
        );
        await client.query('INSERT INTO request_events(request_id,actor_user_id,event_type) VALUES($1,$2,$3)',[request.id,userId,'marketplace.request.published']);
        await notifyMarketplaceNurses(client,request.id);
      } else if (!needsClinicalApproval) {
        if (appointment) await saveSchedule(client, request.id, appointment);
        await client.query(`WITH job AS (
            INSERT INTO dispatch_jobs(request_id) SELECT $1::uuid WHERE $4::boolean
          ), event AS (
            INSERT INTO request_events(request_id,actor_user_id,event_type) VALUES($1,$2,'request.created')
          )
          INSERT INTO outbox_events(event_type,aggregate_id,payload) VALUES('request.created',$1,$3::jsonb)`,[
          request.id, userId,
          JSON.stringify(buildNotificationPayload({
            eventType: 'request.created',
            recipientUserId: userId,
            recipientRole: 'PATIENT',
            targetApp: 'PATIENT_APP',
            requestId: request.id,
            entityVersion: request.version,
          })),
          !appointment,
        ]);
      }
      const canonical = await this.findOneWithRunner(client, userId, request.id);
      return {
        ...canonical,
        clinicalApprovalStatus: needsClinicalApproval ? 'PENDING' : 'NOT_REQUIRED',
        ...(appointment ? { scheduledAt: appointment.toISOString() } : {}),
        estimate,
        promoCode: promo?.code ?? auto?.label ?? null,
        replayed: false,
      };
    });
    perfStage('api.request_committed', performance.now() - received);
    return result;
  }
  async findOne(userId: string, requestId: string) {
    return this.findOneWithRunner(this.db, userId, requestId);
  }
  async findOneWithRunner(
    q: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> },
    userId: string,
    requestId: string,
  ) {
    const found = await q.query(`SELECT cr.id,cr.requester_user_id,cr.beneficiary_id,cr.service_id,cr.status,cr.version,cr.price_amount,cr.currency_code,cr.created_at,
       cr.booking_mode, cr.marketplace_status, cr.published_at, cr.open_expires_at, cr.latest_acceptable_arrival_at,cr.clinical_approval_status,
       cr.address_text, cr.payment_status, cr.amount_due, cr.tip_amount, cr.search_expires_at,
       v.outcome AS visit_outcome, a.reason AS visit_outcome_reason,
       s.title_ar AS service_title, b.display_name AS beneficiary_name,
       sv.appointment_at AS scheduled_at,
       a.id AS assignment_id, a.nurse_id AS assigned_nurse_id,
       cr.status='ASSIGNED' AND EXISTS (SELECT 1 FROM request_events evt
         WHERE evt.request_id=cr.id AND evt.event_type='visit.departure_blocked'
           AND evt.payload->>'assignmentId'=a.id::text) AS departure_review_required,
       CASE WHEN cr.status IN ('ASSIGNED','EN_ROUTE','ARRIVED','IN_SERVICE','COMPLETED') THEN u.display_name END AS nurse_name,
       (SELECT count(*)::int FROM marketplace_proposals mp WHERE mp.request_id = cr.id AND mp.status = 'PENDING' AND mp.expires_at > now()) AS active_proposals_count,
       (SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id',cri.id,'service_id',cri.service_id,'quantity',cri.quantity,
           'unit_price',cri.unit_price::text,'expected_minutes',cri.expected_minutes,
           'item_status',cri.item_status,'title_ar',si.title_ar,'code',si.code,
           'requires_prescription',si.requires_prescription) ORDER BY cri.created_at,cri.ctid),'[]'::jsonb)
         FROM care_request_items cri JOIN services si ON si.id=cri.service_id
         WHERE cri.request_id=cr.id) AS items
       FROM care_requests cr
       JOIN services s ON s.id = cr.service_id
       JOIN beneficiaries b ON b.id = cr.beneficiary_id
       LEFT JOIN scheduled_visits sv ON sv.request_id = cr.id
       LEFT JOIN request_assignments a ON a.request_id = cr.id AND a.status IN ('RESERVED','ACTIVE','RELEASED')
       LEFT JOIN visits v ON v.assignment_id=a.id
       LEFT JOIN nurses n ON n.id = a.nurse_id
       LEFT JOIN users u ON u.id = n.user_id
       WHERE cr.id=$1 AND cr.requester_user_id=$2
       ORDER BY a.accepted_at DESC NULLS LAST LIMIT 1`,[requestId,userId]);
    if(!found.rowCount) missing();
    return found.rows[0];
  }
  async list(userId: string, page: PageArgs) {
    // One joined query for request + service + beneficiary + winning assignment.
    // A correlated lookup per row would be a N+1 anti-pattern.
    const result = await this.db.query(`SELECT cr.id,cr.status,cr.price_amount,cr.currency_code,cr.clinical_approval_status,
      cr.created_at,cr.version,cr.payment_status,cr.amount_due,cr.tip_amount,
      (SELECT v.outcome FROM visits v JOIN request_assignments va ON va.id=v.assignment_id WHERE va.request_id=cr.id ORDER BY v.completed_at DESC NULLS LAST LIMIT 1) AS visit_outcome,
      cr.booking_mode, cr.marketplace_status, cr.open_expires_at, cr.latest_acceptable_arrival_at,
      sv.appointment_at AS scheduled_at,
      (SELECT count(*)::int FROM marketplace_proposals mp WHERE mp.request_id = cr.id AND mp.status = 'PENDING') AS active_proposals_count,
      to_char(cr.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at,
      s.title_ar AS service_title,b.display_name AS beneficiary_name,
      a.nurse_id AS assigned_nurse_id
      FROM care_requests cr
      JOIN services s ON s.id=cr.service_id
      JOIN beneficiaries b ON b.id=cr.beneficiary_id
      LEFT JOIN scheduled_visits sv ON sv.request_id=cr.id
      LEFT JOIN request_assignments a ON a.request_id=cr.id AND a.status='ACTIVE'
      WHERE cr.requester_user_id=$1
        AND ($2::timestamptz IS NULL OR (cr.created_at,cr.id)<($2::timestamptz,$3::uuid))
      ORDER BY cr.created_at DESC,cr.id DESC LIMIT $4`,
      [userId,page.cursor?.at??null,page.cursor?.id??null,page.limit+1]);
    return makePage(result.rows,page.limit,`patient:${userId}`);
  }
  async cancellationPolicy(userId: string, requestId: string) {
    const row = (await this.db.query(`SELECT r.status,r.version,a.departed_at IS NOT NULL AS departed,
      a.eta_status='AVAILABLE' AS eta_available,
      statement_timestamp()>=a.expected_arrival_at+interval '30 minutes' AS threshold_met
      FROM care_requests r LEFT JOIN request_assignments a ON a.request_id=r.id AND a.status='ACTIVE'
      WHERE r.id=$1 AND r.requester_user_id=$2`,[requestId,userId])).rows[0];
    if (!row) missing();
    const canCancel = [
      'REQUESTED',
      'SCHEDULED',
      'OFFERING',
      'AWAITING_RECOVERY_CHOICE',
      'OPEN_FOR_PROPOSALS',
      'ASSIGNED',
      'EN_ROUTE',
      'UNFULFILLED',
    ].includes(row.status);
    const classification = canCancel ? cancellationClassification({
      status: row.status, departed: row.departed,
      etaAvailable: row.eta_available === true, thresholdMet: row.threshold_met === true,
    },false) : null;
    return { canCancel, status: row.status, version: row.version, classification,
      requiresAcknowledgement: classification === 'EN_ROUTE_COUNTED' };
  }
  async cancel(userId: string, requestId: string, dto: CancelRequestDto = {}) {
    return this.db.transaction(client => cancelRequest(client, userId, requestId, dto,this.workStatus));
  }
  async track(userId:string, requestId:string) {
    const r=await this.db.query(`SELECT a.nurse_id,cr.id,cr.status,cr.version,cr.booking_mode,cr.clinical_approval_status,
      cr.search_max_location_seconds,cr.search_max_accuracy_meters,
      ST_Y(cr.location::geometry) AS patient_lat,ST_X(cr.location::geometry) AS patient_lng
      FROM care_requests cr LEFT JOIN request_assignments a ON a.request_id=cr.id AND a.status='ACTIVE'
      WHERE cr.id=$1 AND cr.requester_user_id=$2`,[requestId,userId]);
    if(!r.rowCount) missing();
    const { nurse_id: nurseId, search_max_location_seconds: maxLocAgeSec, search_max_accuracy_meters:maxAccuracy, ...row } = r.rows[0];
    const location=nurseId && row.status==='EN_ROUTE' ? await this.liveLocationRead?.getNurseLocation(nurseId).catch(error=>{
      if (error instanceof ServiceUnavailableException) return null;
      throw error;
    }) : null;
    Object.assign(row,patientTrackingLocation(location,Number(maxLocAgeSec??120),Number(maxAccuracy??100)));
    // "Top nurse" badge shown to the patient (marketing feature, switched on/off from the dashboard).
    let badge: { badge: boolean; rating: number; reviews: number } | null = null;
    if (nurseId) {
      const f = (await this.db.query(`SELECT enabled,config FROM marketing_features WHERE key='badge'`)).rows[0];
      if (f?.enabled) {
        const rep = await this.fees.reputation(this.db, nurseId);
        badge = { badge: rep.reviews >= Number(f.config.minReviews) && rep.reputation >= Number(f.config.minReputation), rating: Math.round(rep.reputation * 10) / 10, reviews: rep.reviews };
      }
    }
    return { ...row, nurseBadge: badge };
  }
}
