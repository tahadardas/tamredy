import { BadRequestException, Injectable } from '@nestjs/common';
import { missing } from '../common/errors.js';
import { DbService } from '../db/db.service.js';

@Injectable()
export class PatientRecordService {
  constructor(private readonly db: DbService) {}

  summary(actor: string, patient: string) {
    return this.db.transaction(async c => {
      const profile = (await c.query(`SELECT id,display_name,phone_e164,status,created_at,
        (SELECT count(*)::int FROM care_requests WHERE requester_user_id=u.id) AS requests_count
        FROM users u WHERE id=$1 AND role='PATIENT'`,[patient])).rows[0];
      if (!profile) missing();
      const contacts = (await c.query(`SELECT name,phone_e164,relationship,consent_state FROM trusted_contacts
        WHERE owner_user_id=$1 AND deleted_at IS NULL ORDER BY priority,id`,[patient])).rows;
      const beneficiaries = (await c.query(`SELECT id,display_name,relationship,consent_status
        FROM beneficiaries WHERE owner_user_id=$1 ORDER BY created_at,id`,[patient])).rows;
      await c.query(`INSERT INTO audit_log(actor_user_id,action,target_type,target_id)
        VALUES($1,'patient.record_viewed','user',$2)`,[actor,patient]);
      return {profile,contacts,beneficiaries};
    });
  }

  requests(actor: string, patient: string, before?: string) {
    return this.db.transaction(async c => {
      if (!(await c.query("SELECT 1 FROM users WHERE id=$1 AND role='PATIENT'",[patient])).rowCount) missing();
      const rows = (await c.query(`WITH page AS (
        SELECT r.id,r.created_at,r.status,r.booking_mode,r.currency_code,r.payment_status,r.service_id,r.beneficiary_id
        FROM care_requests r WHERE r.requester_user_id=$1 AND ($2::uuid IS NULL OR (r.created_at,r.id)<(
          SELECT b.created_at,b.id FROM care_requests b WHERE b.id=$2 AND b.requester_user_id=$1))
        ORDER BY r.created_at DESC,r.id DESC LIMIT 26
      ) SELECT p.id,p.created_at,p.status,p.booking_mode,s.title_ar AS service_title,b.display_name AS beneficiary_name,
        p.payment_status,coalesce(i.currency_code,p.currency_code) AS currency_code,
        i.invoice_number,i.status AS invoice_status,(i.total_amount+i.tip_amount)::text AS invoice_total,
        i.paid_amount::text AS paid_amount,CASE WHEN i.status<>'VOID' THEN (i.total_amount+i.tip_amount-i.paid_amount)::text END AS outstanding,
        i.paid_at,nurse.name AS nurse_name,review.stars,review.behavior_notes,review.created_at AS reviewed_at,
        receipts.items AS receipts
      FROM page p JOIN services s ON s.id=p.service_id JOIN beneficiaries b ON b.id=p.beneficiary_id
      LEFT JOIN invoices i ON i.request_id=p.id
      LEFT JOIN LATERAL (SELECT u.display_name AS name FROM request_assignments a
        JOIN nurses n ON n.id=a.nurse_id JOIN users u ON u.id=n.user_id LEFT JOIN visits v ON v.assignment_id=a.id
        WHERE a.request_id=p.id ORDER BY coalesce(v.id=i.visit_id,false) DESC,a.accepted_at DESC,a.id DESC LIMIT 1) nurse ON true
      LEFT JOIN LATERAL (SELECT vr.stars,vr.behavior_notes,vr.created_at FROM request_assignments a
        JOIN visits v ON v.assignment_id=a.id JOIN visit_reviews vr ON vr.visit_id=v.id
        WHERE a.request_id=p.id AND vr.reviewer_role='PATIENT' AND vr.reviewer_user_id=$1
        ORDER BY vr.created_at DESC,vr.id DESC LIMIT 1) review ON true
      LEFT JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object('id',cc.id,'amount',cc.applied_amount::text,
        'received',cc.received_amount::text,'change',cc.change_amount::text,'status',cc.status,
        'createdAt',cc.created_at) ORDER BY cc.created_at,cc.id) AS items FROM request_assignments a
        JOIN visits v ON v.assignment_id=a.id JOIN cash_collections cc ON cc.visit_id=v.id WHERE a.request_id=p.id) receipts ON true
      ORDER BY p.created_at DESC,p.id DESC`,[patient,before??null])).rows;
      await c.query(`INSERT INTO audit_log(actor_user_id,action,target_type,target_id)
        VALUES($1,'patient.requests_viewed','user',$2)`,[actor,patient]);
      return {items:rows.slice(0,25),nextCursor:rows.length>25 ? rows[24].id : null};
    });
  }

  health(actor: string, patient: string, beneficiary: string, purpose: string, page: number) {
    const reason = purpose.trim();
    if (reason.length<8 || reason.length>300) throw new BadRequestException({code:'HEALTH_RECORD_ACCESS_REASON_REQUIRED'});
    return this.db.transaction(async c => {
      const profile = (await c.query(`SELECT b.display_name,b.date_of_birth,b.gender,b.known_allergies,b.chronic_conditions,
        b.current_medications,b.care_notes,b.emergency_contact_phone
        FROM beneficiaries b JOIN users u ON u.id=b.owner_user_id AND u.role='PATIENT'
        WHERE b.id=$1 AND b.owner_user_id=$2 AND b.consent_status='GRANTED' FOR SHARE OF b`,[beneficiary,patient])).rows[0];
      if (!profile) missing();
      const limit = 25;
      const offset = (page-1)*limit;
      const observations = (await c.query(`SELECT o.id,o.request_id,t.name_ar,o.numeric_value,o.unit,o.notes,o.measured_at,o.verification_status
        FROM clinical_observations o JOIN clinical_observation_types t ON t.code=o.observation_type
        WHERE o.beneficiary_id=$1 ORDER BY o.measured_at DESC,o.id DESC LIMIT $2 OFFSET $3`,[beneficiary,limit+1,offset])).rows;
      const notes = (await c.query(`SELECT id,request_id,clinical_notes,patient_response,followup_recommendations,submitted_at,status
        FROM clinical_visit_notes WHERE beneficiary_id=$1 AND status IN ('SUBMITTED','FINALIZED','AMENDED')
        ORDER BY submitted_at DESC NULLS LAST,id DESC LIMIT $2 OFFSET $3`,[beneficiary,limit+1,offset])).rows;
      await c.query(`INSERT INTO health_record_access_audit(actor_user_id,beneficiary_id,action,context_reason)
        SELECT $1,$2,action,$3 FROM unnest(ARRAY['VIEW_PROFILE','VIEW_OBSERVATIONS','VIEW_VISIT_NOTE']) AS a(action)`,[actor,beneficiary,reason]);
      return {profile,observations:observations.slice(0,limit),notes:notes.slice(0,limit),hasMore:observations.length>limit||notes.length>limit};
    });
  }
}
