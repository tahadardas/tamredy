import { Injectable, NotFoundException } from '@nestjs/common';
import { DbService } from '../db/db.service.js';
import { HealthRecordsService } from '../health-records/health-records.service.js';
import { nurseLicenseStatus } from '../nurses/nurse-license-status.js';

const htmlEntities: Record<string,string> = {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'};
const html=(value: unknown) => String(value??'').replace(/[&<>"']/g,char=>htmlEntities[char]!);
const date=(value: Date|null|undefined) => value==null?null:new Date(value).toISOString();
const reportStatusAr={DRAFT:'مسودة',FINAL:'نهائي',HISTORICAL_UNVERIFIED:'سجل تاريخي غير متحقق'};
const outcomeAr: Record<string,string> = {
  PENDING:'بانتظار التوثيق',COMPLETED:'مكتملة',SKIPPED:'تم التخطي',CANCELLED:'ملغاة',
};

export interface ClinicalReportPayload {
  reportNumber: string;
  reportVersion: number|null;
  reportStatus: 'DRAFT'|'FINAL'|'HISTORICAL_UNVERIFIED';
  clinicalNoteId: string|null;
  clinicalNoteVersion: number|null;
  generatedAt: string;
  verificationToken: null;
  disclaimerAr: string;
  visit: {
    requestId: string;
    assignmentId: string|null;
    visitId: string|null;
    visitDate: string|null;
    arrivedAt: string|null;
    startedAt: string|null;
    completedAt: string|null;
    outcome: string|null;
    addressText: string;
  };
  beneficiary: {
    id: string;
    displayName: string;
    relationship?: string;
    ageYears?: number;
    gender?: string;
    knownAllergies: string[];
    chronicConditions: string[];
  };
  provider: {
    nurseId: string|null;
    displayName: string;
    licenseRef: string|null;
    licenseStatus: 'VALID'|'EXPIRED'|'UNVERIFIED';
  };
  services: Array<{
    itemId: string;
    code: string;
    titleAr: string;
    unitPrice: number;
    expectedMinutes: number;
    requestedQuantity: number;
    performedQuantity: number;
    itemStatus: string;
    actualMinutes: number|null;
    statusReason: string|null;
    outcomeAssignmentId: string|null;
    performedInReportedVisit: boolean;
  }>;
  observations: Array<{
    type: string;
    nameAr: string;
    value: number;
    unit: string;
    measuredAt: string;
    source: 'NURSE_VISIT';
  }>;
  notes: {
    clinicalNotes: string;
    patientResponse?: string;
    followupRecommendations?: string;
    materialsUsed: Array<{ name: string; quantity: number }>;
  };
}

@Injectable()
export class ClinicalReportsService {
  constructor(
    private readonly db: DbService,
    private readonly health: HealthRecordsService,
  ) {}

  /** Compiles complete structured clinical report for a completed visit */
  async generateReport(actorUserId: string, requestId: string): Promise<ClinicalReportPayload> {
    const reqRes = await this.db.query(`
      SELECT r.id,r.beneficiary_id,r.address_text,r.status,b.display_name AS ben_name,b.relationship,
        b.date_of_birth,b.gender,b.known_allergies,b.chronic_conditions,
        x.assignment_id,x.nurse_id,n.user_id AS nurse_user_id,x.visit_id,x.arrived_at,x.started_at,
        x.completed_at,x.outcome,x.transition_verified,
        (SELECT nc.license_ref FROM nurse_credentials nc WHERE nc.nurse_id=n.id AND nc.approved
          ORDER BY (nc.expires_at>statement_timestamp()) DESC,nc.expires_at DESC,nc.id LIMIT 1) AS license_ref
      FROM care_requests r JOIN beneficiaries b ON b.id=r.beneficiary_id
      LEFT JOIN LATERAL (
        WITH candidates AS (
          SELECT a.id AS assignment_id,a.nurse_id,a.accepted_at,a.status,v.id AS visit_id,
            v.arrived_at,v.started_at,v.completed_at,v.outcome,
            EXISTS (SELECT 1 FROM request_status_transitions t WHERE t.request_id=r.id
              AND t.to_status='COMPLETED' AND t.metadata->>'assignmentId'=a.id::text) AS transition_verified,
            count(*) FILTER (WHERE v.completed_at IS NOT NULL) OVER () AS historical_visits
          FROM request_assignments a LEFT JOIN visits v ON v.assignment_id=a.id
          WHERE a.request_id=r.id AND (a.status='ACTIVE' OR v.completed_at IS NOT NULL)
        )
        SELECT * FROM candidates c
        WHERE (r.status<>'COMPLETED' AND c.status='ACTIVE')
          OR (r.status='COMPLETED' AND c.completed_at IS NOT NULL AND (c.transition_verified OR c.historical_visits=1))
        ORDER BY c.transition_verified DESC,c.accepted_at DESC,c.assignment_id LIMIT 1
      ) x ON true
      LEFT JOIN nurses n ON n.id=x.nurse_id
      WHERE r.id=$1
    `,[requestId]);

    const row=reqRes.rows[0];
    if (!row) throw new NotFoundException({code:'VISIT_NOT_FOUND'});
    await this.health.assertBeneficiaryAccess(actorUserId,row.beneficiary_id,'EXPORT_REPORT',requestId);

    const [items,obs,noteResult,licenseStatus] = await Promise.all([
      this.db.query(`SELECT i.id,s.code,s.title_ar,i.unit_price,i.expected_minutes,
        i.quantity AS requested_quantity,i.performed_quantity,i.item_status,i.actual_minutes,
        i.status_reason,i.outcome_assignment_id
        FROM care_request_items i JOIN services s ON s.id=i.service_id
        WHERE i.request_id=$1 ORDER BY i.created_at,i.id`,[requestId]),
      this.db.query(`SELECT o.observation_type AS type,t.name_ar,o.numeric_value AS value,o.unit,o.measured_at,o.source
        FROM clinical_observations o JOIN clinical_observation_types t ON t.code=o.observation_type
        WHERE o.request_id=$1 AND o.assignment_id=$2 AND o.source='NURSE_VISIT'
        ORDER BY o.measured_at,o.id`,[requestId,row.assignment_id]),
      this.db.query(`SELECT id,status,clinical_notes,patient_response,followup_recommendations,materials_used,version
        FROM clinical_visit_notes WHERE request_id=$1 AND assignment_id=$2 AND nurse_user_id=$3
          AND ($4::boolean OR status IN ('SUBMITTED','FINALIZED','AMENDED'))`,
      [requestId,row.assignment_id,row.nurse_user_id,row.nurse_user_id===actorUserId]),
      row.nurse_id ? nurseLicenseStatus(this.db,row.nurse_id) : Promise.resolve('UNVERIFIED' as const),
    ]);
    const note=noteResult.rows[0];
    const verifiedOutcomes=items.rows.length>0 && items.rows.every(item=>
      item.item_status!=='PENDING' && item.outcome_assignment_id);
    const reportStatus = row.status!=='COMPLETED' ? 'DRAFT' :
      row.transition_verified && row.started_at && row.completed_at && row.outcome &&
      note && note.status!=='DRAFT' && verifiedOutcomes ? 'FINAL' : 'HISTORICAL_UNVERIFIED';

    // Age calculation
    let ageYears: number | undefined;
    if (row.date_of_birth) {
      const birth = new Date(row.date_of_birth);
      const diff = Date.now() - birth.getTime();
      ageYears = Math.floor(diff / (365.25 * 24 * 3600 * 1000));
    }

    const reportNumber = `TMR-RPT-${row.id.slice(0, 8).toUpperCase()}`;
    const generatedAt = new Date().toISOString();
    return {
      reportNumber,
      reportVersion: note?.version ?? null,
      reportStatus,
      clinicalNoteId: note?.id ?? null,
      clinicalNoteVersion: note?.version ?? null,
      generatedAt,
      verificationToken: null,
      disclaimerAr:
        'هذا التقرير صادر عن منصة تمريضي للرعاية التمريضية المنزلية لتوثيق الإجراءات والملاحظات المنفذة، ولا يعد تشخيصاً طبياً بديلاً عن استشارة الطبيب المختص أو وثيقة حكومية.',
      visit: {
        requestId: row.id,
        assignmentId: row.assignment_id ?? null,
        visitId: row.visit_id ?? null,
        visitDate: date(row.started_at ?? row.arrived_at),
        arrivedAt: date(row.arrived_at),
        startedAt: date(row.started_at),
        completedAt: date(row.completed_at),
        outcome: row.outcome ?? null,
        addressText: row.address_text,
      },
      beneficiary: {
        id: row.beneficiary_id,
        displayName: row.ben_name,
        relationship: row.relationship,
        ageYears,
        gender: row.gender,
        knownAllergies: row.known_allergies ?? [],
        chronicConditions: row.chronic_conditions ?? [],
      },
      provider: {
        nurseId: row.nurse_id ?? null,
        displayName: row.nurse_id ? 'مقدم الرعاية التمريضية' : 'غير محدد',
        licenseRef: row.license_ref ?? null,
        licenseStatus,
      },
      services: items.rows.map(item=>({
        itemId:item.id,code:item.code,titleAr:item.title_ar,unitPrice:Number(item.unit_price),
        expectedMinutes:Number(item.expected_minutes),requestedQuantity:Number(item.requested_quantity),
        performedQuantity:Number(item.performed_quantity),itemStatus:item.item_status,
        actualMinutes:item.actual_minutes,statusReason:item.status_reason,outcomeAssignmentId:item.outcome_assignment_id,
        performedInReportedVisit:item.item_status==='COMPLETED' && item.outcome_assignment_id!=null &&
          item.outcome_assignment_id===row.assignment_id,
      })),
      observations: obs.rows.map(o => ({
        type: o.type,
        nameAr: o.name_ar,
        value: Number(o.value),
        unit: o.unit,
        measuredAt: date(o.measured_at)!,
        source: 'NURSE_VISIT',
      })),
      notes: {
        clinicalNotes: note?.clinical_notes??'لا توجد ملاحظات سريرية مرتبطة بهذه الزيارة.',
        patientResponse: note?.patient_response ?? undefined,
        followupRecommendations: note?.followup_recommendations ?? undefined,
        materialsUsed: Array.isArray(note?.materials_used) ? note.materials_used : [],
      },
    };
  }

  /** Formats an RTL HTML document ready for print / PDF rendering */
  async renderReportHtml(actorUserId: string, requestId: string): Promise<string> {
    const report = await this.generateReport(actorUserId, requestId);

    return `
<!DOCTYPE html>
<html dir="rtl" lang="ar">
<head>
  <meta charset="utf-8" />
  <title>تقرير تمريضي الطبي - ${report.reportNumber}</title>
  <style>
    body { font-family: 'Segoe UI', Tahoma, Arial, sans-serif; margin: 40px; color: #163B52; background: #fff; line-height: 1.6; }
    .header { border-bottom: 2px solid #079D90; padding-bottom: 20px; display: flex; justify-content: space-between; align-items: center; }
    .logo { font-size: 24px; font-weight: bold; color: #074577; }
    .report-badge { background: #DFF4F2; color: #079D90; padding: 6px 12px; border-radius: 6px; font-size: 14px; font-weight: bold; }
    .section-title { color: #074577; font-size: 16px; border-right: 4px solid #079D90; padding-right: 8px; margin-top: 24px; margin-bottom: 12px; }
    .card { background: #F5FAFD; border: 1px solid #D5E8F3; border-radius: 8px; padding: 14px; margin-bottom: 16px; }
    .grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; }
    table { width: 100%; border-collapse: collapse; margin-top: 8px; }
    th, td { border: 1px solid #D5E8F3; padding: 8px 12px; text-align: right; }
    th { background: #EAF4F9; color: #074577; }
    .footer { margin-top: 40px; border-top: 1px solid #ddd; padding-top: 16px; font-size: 12px; color: #666; text-align: center; }
    .qr-box { font-family: monospace; font-size: 11px; color: #074577; background: #eee; padding: 6px; border-radius: 4px; display: inline-block; margin-top: 6px; }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <div class="logo">تمريضي — للرعاية التمريضية المنزلية</div>
      <div style="font-size: 13px; color: #555;">تقرير زيارة تمريضية</div>
    </div>
    <div style="text-align: left;">
      <span class="report-badge">${report.reportNumber} · ${reportStatusAr[report.reportStatus]}</span>
      <div style="font-size: 12px; color: #666; margin-top: 4px;">تاريخ الإصدار: ${new Date(report.generatedAt).toLocaleDateString('ar-SY')}</div>
    </div>
  </div>

  <div class="section-title">بيانات المستفيد والزيارة</div>
  <div class="card grid">
    <div><strong>المستفيد:</strong> ${html(report.beneficiary.displayName)} ${report.beneficiary.relationship ? `(${html(report.beneficiary.relationship)})` : ''}</div>
    <div><strong>العمر:</strong> ${report.beneficiary.ageYears ? `${report.beneficiary.ageYears} سنة` : 'غير محدد'}</div>
    <div><strong>العنوان:</strong> ${html(report.visit.addressText)}</div>
    <div><strong>مقدم الرعاية:</strong> ${html(report.provider.displayName)} (${html(report.provider.licenseRef??"رقم الترخيص غير متوفر")})</div>
  </div>

  <div class="card">
    <strong>بدء الخدمة</strong> ${report.visit.startedAt??'غير موثق'}
    <strong>انتهاء الخدمة</strong> ${report.visit.completedAt??'غير موثق'}
    <strong>نتيجة الزيارة</strong> ${report.visit.outcome==='NOT_PERFORMED'?'لم تُنفّذ':
      report.visit.outcome==='COMPLETED'?'مكتملة':'غير موثقة'}
  </div>
  <div class="section-title">نتائج الخدمات التمريضية</div>
  <table>
    <thead>
      <tr><th>الخدمة</th><th>الرمز</th><th>الكمية المنفذة</th><th>الحالة</th></tr>
    </thead>
    <tbody>
      ${report.services.map(s => `<tr><td>${html(s.titleAr)}</td><td>${html(s.code)}</td><td>${s.performedInReportedVisit?s.performedQuantity:'—'}</td>
      <td>${outcomeAr[s.itemStatus]??'غير معروفة'}${s.itemStatus==='COMPLETED'&&!s.performedInReportedVisit?' · من خارج الإسناد أو بلا توثيق للمصدر':''}</td></tr>`).join('')}
    </tbody>
  </table>

  ${report.observations.length ? `
  <div class="section-title">القياسات والعلامات الحيوية</div>
  <table>
    <thead>
      <tr><th>القياس الطبي</th><th>القيمة</th><th>الوحدة</th><th>توقيت القياس</th></tr>
    </thead>
    <tbody>
      ${report.observations.map(o => `<tr><td>${html(o.nameAr)}</td><td><strong>${o.value}</strong></td><td>${html(o.unit)}</td><td>${new Date(o.measuredAt).toLocaleTimeString('ar-SY')}</td></tr>`).join('')}
    </tbody>
  </table>` : ''}

  <div class="section-title">الملاحظات التمريضية وتوصيات المتابعة</div>
  <div class="card">
    <p><strong>الملاحظات السريرية:</strong> ${html(report.notes.clinicalNotes)}</p>
    ${report.notes.followupRecommendations ? `<p><strong>توصيات المتابعة:</strong> ${html(report.notes.followupRecommendations)}</p>` : ''}
    ${report.notes.patientResponse ? `<p><strong>استجابة المريض:</strong> ${html(report.notes.patientResponse)}</p>` : ''}
  </div>

  <div class="footer">
    <div>${report.disclaimerAr}</div>
    <div class="qr-box">التحقق الرسمي من المستند غير متاح</div>
  </div>
</body>
</html>
    `.trim();
  }

  /** Preserve the compatibility endpoint without asserting official verification. */
  verifyReportToken(_token: string) {
    return {verified:false,status:'VERIFICATION_UNAVAILABLE',message:'التحقق الرسمي من هذا المستند غير متاح.'};
  }
}
