import {locationRejection} from '../../../../packages/backend-policy/live-location.mjs';
import { ServiceUnavailableException, Controller, Get, Optional, Query, Request, UseGuards } from '@nestjs/common';
import { AuthGuard, AuthRequest, requireRole } from '../auth/auth.guard.js';
import { DbService } from '../db/db.service.js';
import { missing } from '../common/errors.js';
import { DuesService } from '../pricing/fees.service.js';
import { RequestRecoveryService } from '../requests/request-recovery.service.js';
import { NurseEligibilityEngine } from '../dispatch/nurse-eligibility.engine.js';
import { LiveLocationReadService } from '../live-location/live-location-read.service.js';
import { NurseFinancialAccountService } from './nurse-financial-account.service.js';
import { CASH_CURRENCY_CODE } from '../pricing/cash-currency.js';
import { nurseLicenseStatus } from './nurse-license-status.js';

/** Read-only nurse views used by N01, N06, N07 and N09. Amounts are computed
 *  from completed requests; no real balance exists until a licensed provider
 *  and a balanced ledger are in place. */
@Controller('v1/nurse/me') @UseGuards(AuthGuard)
export class NurseMeController {
  constructor(
    private readonly db: DbService,
    private readonly recovery: RequestRecoveryService,
    private readonly dues: DuesService,
    @Optional() private readonly liveLocationRead?: LiveLocationReadService,
    @Optional() private readonly eligibility?: NurseEligibilityEngine,
    private readonly finance: NurseFinancialAccountService = new NurseFinancialAccountService(),
  ) {}

  @Get('summary') async summary(@Request() r: AuthRequest) {
    requireRole(r.user!, 'NURSE');
    const q = await this.db.query(`SELECT n.id,n.availability_intent,n.work_status,
      (SELECT count(*)::int FROM request_offers o WHERE o.nurse_id=n.id AND o.created_at>=date_trunc('day',now())) AS requests_today,
      (SELECT count(*)::int FROM request_assignments a JOIN visits v ON v.assignment_id=a.id
         WHERE a.nurse_id=n.id AND v.completed_at>=date_trunc('day',now())) AS completed_today,
      (SELECT count(*)::int FROM request_assignments a JOIN visits v ON v.assignment_id=a.id
         WHERE a.nurse_id=n.id AND v.completed_at>=date_trunc('month',now())) AS completed_month,
      (SELECT round(avg(vr.stars)::numeric,1) FROM visit_reviews vr JOIN visits v ON v.id=vr.visit_id
         JOIN request_assignments a ON a.id=v.assignment_id WHERE a.nurse_id=n.id AND vr.reviewer_role='PATIENT') AS avg_rating,
      (SELECT CASE WHEN count(*)=0 THEN NULL ELSE round(100.0*count(*) FILTER (WHERE cr.status='COMPLETED')/count(*)) END
         FROM request_assignments a JOIN care_requests cr ON cr.id=a.request_id WHERE a.nurse_id=n.id) AS completion_rate
      FROM nurses n WHERE n.user_id=$1`, [r.user!.id]);
    if (!q.rowCount) missing();
    return q.rows[0];
  }

  @Get('earnings') async earnings(@Request() r: AuthRequest) {
    requireRole(r.user!, 'NURSE');
    const n = await this.db.query('SELECT id FROM nurses WHERE user_id=$1', [r.user!.id]);
    if (!n.rowCount) missing();
    const nurseId = n.rows[0].id;
    const totals = await this.db.query(`SELECT count(*)::int AS visits,
        coalesce(sum(cr.gross_amount),0) AS gross,
        coalesce(sum(cr.commission_amount),0) AS commission,
        coalesce(sum(cr.nurse_earning),0) AS net_due,
        cr.currency_code
      FROM request_assignments a JOIN visits v ON v.assignment_id=a.id
      JOIN care_requests cr ON cr.id=a.request_id
      WHERE a.nurse_id=$1 AND v.completed_at>=date_trunc('month',now()) AND cr.status='COMPLETED'
      GROUP BY cr.currency_code`, [nurseId]);
    const recent = await this.db.query(`SELECT s.title_ar AS title,v.completed_at,
        cr.nurse_earning AS nurse_share,cc.status AS cash_status
      FROM request_assignments a JOIN visits v ON v.assignment_id=a.id
      JOIN care_requests cr ON cr.id=a.request_id JOIN services s ON s.id=cr.service_id
      LEFT JOIN cash_collections cc ON cc.visit_id=v.id
      WHERE a.nurse_id=$1 AND v.completed_at IS NOT NULL
      ORDER BY v.completed_at DESC LIMIT 10`, [nurseId]);
    return {monthsByCurrency:totals.rows,month: totals.rows.find(row=>row.currency_code===CASH_CURRENCY_CODE) ?? {visits: 0, gross: '0', commission: '0', net_due: '0'}, recent: recent.rows, settlementMode: 'ESTIMATE_ONLY'};
  }

  /** What the nurse owes the company (or is owed) from cash collected, and the settlement history. */
  @Get('dues') async duesView(@Request() r: AuthRequest) {
    requireRole(r.user!, 'NURSE');
    const n = await this.db.query('SELECT id FROM nurses WHERE user_id=$1', [r.user!.id]);
    if (!n.rowCount) missing();
    const history = await this.db.query(`SELECT s.direction,s.amount,s.note,s.created_at,t.currency_code FROM nurse_settlements s LEFT JOIN financial_transactions t ON t.id=s.transaction_id WHERE s.nurse_id=$1 ORDER BY s.created_at DESC LIMIT 20`, [n.rows[0].id]);
    return { ...await this.dues.balance(this.db,n.rows[0].id,CASH_CURRENCY_CODE), balancesByCurrency:await this.dues.balancesByCurrency(this.db,n.rows[0].id), history:history.rows };
  }

  @Get('profile') async profile(@Request() r: AuthRequest) {
    requireRole(r.user!, 'NURSE');
    const n = await this.db.query('SELECT id,verified FROM nurses WHERE user_id=$1', [r.user!.id]);
    if (!n.rowCount) missing();
    const id = n.rows[0].id;
    const [creds, skills] = await Promise.all([
      this.db.query(`SELECT id,approved,review_status,expires_at FROM nurse_credentials WHERE nurse_id=$1 ORDER BY submitted_at DESC`, [id]),
      this.db.query(`SELECT s.id,s.title_ar FROM nurse_skills k JOIN services s ON s.id=k.service_id WHERE k.nurse_id=$1 AND k.approved=true AND s.active=true`, [id]),
    ]);
    return {verified: n.rows[0].verified, credentials: creds.rows, skills: skills.rows};
  }

  @Get('readiness') async readiness(@Request() r: AuthRequest,@Query('requestId') requestId?:string) {
    requireRole(r.user!, 'NURSE');
    const n = await this.db.query(`SELECT n.id, n.verified, n.availability_intent, n.work_status, n.last_heartbeat_at,
        EXTRACT(EPOCH FROM (now() - n.last_heartbeat_at))::int AS heartbeat_age_s,
        n.id AS nurse_id,u.closure_requested_at
      FROM nurses n JOIN users u ON u.id=n.user_id
      WHERE n.user_id = $1`, [r.user!.id]);
    if (!n.rowCount) missing();
    const row = n.rows[0];
    const nurseId = row.id;

    // Load active dispatch location/heartbeat policy thresholds
    const dispatchSettings = (await this.db.query(`SELECT value FROM app_settings WHERE key='dispatch'`)).rows[0]?.value ?? {};
    const maxLocationAgeSeconds = Number(dispatchSettings.maxLocationAgeSeconds ?? 120);
    const maxLocationAccuracyMeters = Number(dispatchSettings.maxLocationAccuracyMeters ?? 100);
    const maxHeartbeatAgeSeconds = Number(dispatchSettings.maxHeartbeatAgeSeconds ?? 120);

    // Check credentials
    const licenseStatus = await nurseLicenseStatus(this.db, nurseId);
    const credentialsApproved = licenseStatus === 'VALID';

    // Check skills
    const skills = await this.db.query(`SELECT s.id, s.title_ar FROM nurse_skills ns JOIN services s ON s.id=ns.service_id WHERE ns.nurse_id=$1 AND ns.approved=true AND s.active=true`, [nurseId]);
    const skillsCount = skills.rowCount ?? 0;

    const financialAccount = await this.finance.accountStatus(this.db,nurseId);
    const settlementBlocked = financialAccount.configured && financialAccount.blocked;

    // Check active assignment
    const active = await this.db.query(`SELECT 1 FROM request_assignments a JOIN care_requests cr ON cr.id=a.request_id WHERE a.nurse_id=$1 AND a.status='ACTIVE' AND cr.status IN ('ASSIGNED','EN_ROUTE','ARRIVED','IN_SERVICE')`, [nurseId]);
    const hasActiveAssignment = (active.rowCount ?? 0) > 0;

    let locationUnavailable=false;
    const liveLoc=await this.liveLocationRead?.getNurseLocation(nurseId,undefined,r.user!.deviceSessionId).catch(error=>{
      if (!(error instanceof ServiceUnavailableException)) throw error;
      locationUnavailable=true;
      return null;
    });
    const locationReason=locationUnavailable?'LIVE_LOCATION_UNAVAILABLE':
      locationRejection(liveLoc?.locationSource === 'GPS' ? liveLoc : null,maxLocationAgeSeconds,maxLocationAccuracyMeters);
    const effectiveLocationAgeS=liveLoc
      ? Math.max(0,Math.floor((Date.now()-Math.min(liveLoc.capturedAt.getTime(),liveLoc.recordedAt.getTime()))/1000)) : null;
    const effectiveAccuracyM=liveLoc && Number.isFinite(liveLoc.accuracyMeters)?liveLoc.accuracyMeters:null;
    const isHeartbeatFresh=row.heartbeat_age_s!==null && row.heartbeat_age_s<=maxHeartbeatAgeSeconds;
    const isLocationFresh=locationReason===null;
    const isLocationAccurate=effectiveAccuracyM!==null && effectiveAccuracyM>=0 && effectiveAccuracyM<=maxLocationAccuracyMeters;

    const unmet: string[] = [];
    let calculatedStatus = 'READY';

    if (hasActiveAssignment || ['RESERVED', 'EN_ROUTE', 'ARRIVED', 'IN_SERVICE'].includes(row.work_status)) {
      calculatedStatus = 'BUSY';
    } else if (row.closure_requested_at) {
      calculatedStatus = 'ACCOUNT_CLOSURE_PENDING';
      unmet.push('طلب إغلاق الحساب قيد المعالجة.');
    } else if (!row.verified) {
      calculatedStatus = 'VERIFICATION_REQUIRED';
      unmet.push('الحساب بانتظار الاعتماد الإداري النهائي');
    } else if (!credentialsApproved) {
      calculatedStatus = 'VERIFICATION_REQUIRED';
      unmet.push(licenseStatus === 'EXPIRED'
        ? 'انتهت صلاحية الترخيص المهني. راجع الإدارة لتقديم وثيقة سارية.'
        : 'الترخيص المهني بحاجة إلى اعتماد.');
    } else if (!financialAccount.configured) {
      calculatedStatus = 'FINANCIAL_SETUP_REQUIRED';
      unmet.push('حسابك معتمد طبيًا، ويحتاج إلى استكمال الإعداد المالي من الإدارة.');
    } else if (skillsCount === 0) {
      calculatedStatus = 'SKILLS_REQUIRED';
      unmet.push('لم يتم اعتماد أي خدمات تمريضية مؤهل لتنفيذها');
    } else if (settlementBlocked) {
      calculatedStatus = 'SETTLEMENT_BLOCKED';
      unmet.push('استقبال الطلبات موقوف حتى تسوية الالتزامات المالية');
    } else if (row.availability_intent !== 'AVAILABLE') {
      calculatedStatus = 'OFFLINE';
    } else if (locationReason==='LIVE_LOCATION_UNAVAILABLE') {
      calculatedStatus = locationReason;
      unmet.push('تعذّر التحقق من الموقع المعتمد. حاول مجددًا.');
    } else if (locationReason==='LOCATION_REQUIRED') {
      calculatedStatus = locationReason;
      unmet.push('يرجى تمكين أذونات وخدمة الموقع الجغرافي');
    } else if (locationReason==='LOCATION_STALE') {
      calculatedStatus = 'LOCATION_STALE';
      unmet.push('إحداثيات الموقع قديمة؛ يرجى تحديث الموقع الجغرافي');
    } else if (locationReason==='LOCATION_INACCURATE') {
      calculatedStatus = 'LOCATION_INACCURATE';
      unmet.push('دقة تحديد الموقع غير كافية لاستقبال الطلبات');
    } else if (!isHeartbeatFresh) {
      calculatedStatus = 'CONNECTION_LOST';
      unmet.push('الاتصال بالخادم غير مستقر أو انقطع نبض الاتصال');
    } else if (row.work_status !== 'AVAILABLE') {
      calculatedStatus = 'OFFLINE';
    }

    const requestEligibility=requestId && this.eligibility ? await this.eligibility.evaluate(nurseId,requestId,{context:'OFFER'}) : null;
    const generalReasonCodes = [
      ...(!row.verified?['NURSE_NOT_VERIFIED']:[]),...(!credentialsApproved?['LICENSE_MISSING_OR_EXPIRED']:[]),
      ...(skillsCount===0?['MISSING_REQUIRED_SKILLS']:[]),
      ...(!isHeartbeatFresh?['HEARTBEAT_STALE']:[]),
      ...(hasActiveAssignment?['NURSE_HAS_ACTIVE_EXECUTION']:[]),
    ];
    const eligibilityReasonCodes = [...new Set([
      ...(requestEligibility?.reasons.map(reason => reason.code) ?? generalReasonCodes),
      ...financialAccount.reasonCodes,
      ...(row.closure_requested_at?['ACCOUNT_CLOSURE_PENDING']:[]),
      ...(locationReason?[locationReason]:[]),
    ])];
    const canReceiveOffers = eligibilityReasonCodes.length===0 && calculatedStatus === 'READY';

    return {
      status: calculatedStatus,
      eligibilityReasonCodes,
      requestEligibility,
      canReceiveOffers,
      availabilityIntent: row.availability_intent,
      workStatus: row.work_status,
      verified: row.verified,
      credentialsApproved,
      licenseStatus,
      skillsCount,
      approvedSkills: skills.rows.map(s => s.title_ar),
      settlementBlocked,
      financialAccount,
      hasActiveAssignment,
      lastHeartbeatSecondsAgo: row.heartbeat_age_s,
      lastLocationSecondsAgo: effectiveLocationAgeS,
      locationAccuracyMeters: effectiveAccuracyM,
      maxLocationAgeSeconds,
      maxLocationAccuracyMeters,
      isLocationFresh,
      isLocationAccurate,
      isHeartbeatFresh,
      unmetRequirements: unmet,
    };
  }

  @Get('active-assignment') async activeAssignment(@Request() r: AuthRequest) {
    requireRole(r.user!, 'NURSE');
    return this.recovery.nurseAssignments(r.user!.id);
  }
}
