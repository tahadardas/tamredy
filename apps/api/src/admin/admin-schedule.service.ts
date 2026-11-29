import { NurseWorkStatusDerivationService } from '../nurses/nurse-work-status-derivation.service.js';
import { cancelRequestAdministratively } from '../requests/cancellation.service.js';
import { Injectable } from '@nestjs/common';
import { conflict, missing } from '../common/errors.js';
import { DbService } from '../db/db.service.js';

@Injectable()
export class AdminScheduleService {
  constructor(private readonly db: DbService,
    private readonly workStatus: NurseWorkStatusDerivationService = new NurseWorkStatusDerivationService()) {}

  async list(removed: boolean, page: number) {
    const visits = await this.db.query(`SELECT r.id,r.status,r.status AS "requestStatus",r.version,r.address_text,s.appointment_at,
        assigned.status AS "assignmentStatus",assigned.display_name AS "assignedNurse",
        assigned.planned_start_at AS "plannedStartAt",assigned.planned_end_at AS "plannedEndAt",
        CASE WHEN r.status='ASSIGNED' AND assigned.status IN ('RESERVED','ACTIVE')
          THEN coalesce(assigned.planned_start_at-assigned.travel_buffer_before_minutes*interval '1 minute'
            <=statement_timestamp(),true) ELSE false END AS "departureWindowOpen",
        (r.status IN ('COMPLETED','CANCELLED','UNFULFILLED','EXPIRED') OR
          (r.status='ESCALATED' AND NOT request_has_unresolved_escalation(r.id))) AS "canArchive",
        b.display_name AS beneficiary_name,svc.title_ar AS service_title,
        assigned.display_name AS assigned_nurse, performed.display_name AS arrived_nurse,
        performed.arrived_at
      FROM scheduled_visits s JOIN care_requests r ON r.id=s.request_id
      JOIN beneficiaries b ON b.id=r.beneficiary_id JOIN services svc ON svc.id=r.service_id
      LEFT JOIN LATERAL (
        SELECT u.display_name,a.status,a.planned_start_at,a.planned_end_at,a.travel_buffer_before_minutes
        FROM request_assignments a JOIN nurses n ON n.id=a.nurse_id
        JOIN users u ON u.id=n.user_id WHERE a.request_id=r.id AND a.status IN ('ACTIVE','RESERVED')
        ORDER BY (a.status='ACTIVE') DESC,a.accepted_at DESC,a.id LIMIT 1
      ) assigned ON true
      LEFT JOIN LATERAL (
        SELECT u.display_name,v.arrived_at FROM request_assignments a JOIN visits v ON v.assignment_id=a.id
        JOIN nurses n ON n.id=a.nurse_id JOIN users u ON u.id=n.user_id
        WHERE a.request_id=r.id AND v.arrived_at IS NOT NULL ORDER BY v.arrived_at DESC,a.id DESC LIMIT 1
      ) performed ON true
      WHERE (s.admin_removed_at IS NOT NULL)=$1
      ORDER BY s.appointment_at DESC,r.id DESC LIMIT 51 OFFSET $2`, [removed, (page - 1) * 50]);
    return { items: visits.rows.slice(0, 50), hasMore: visits.rows.length > 50 };
  }

  async plans(page: number) {
    const plans = await this.db.query(`SELECT p.id,b.display_name AS beneficiary_name,s.title_ar AS service_title,
        p.status,p.frequency_type,p.total_visits_planned,
        stats.completed,stats.next_visit
      FROM care_plans p JOIN beneficiaries b ON b.id=p.beneficiary_id JOIN services s ON s.id=p.primary_service_id
      LEFT JOIN LATERAL (
        SELECT count(*) FILTER (WHERE coalesce(r.status,o.status)='COMPLETED')::int AS completed,
          min(o.scheduled_for) FILTER (WHERE o.scheduled_for>=now() AND o.status IN ('PENDING','GENERATED')
            AND (r.id IS NULL OR r.status NOT IN ('CANCELLED','UNFULFILLED','EXPIRED','COMPLETED','ESCALATED'))) AS next_visit
        FROM care_plan_occurrences o LEFT JOIN care_requests r ON r.id=o.request_id WHERE o.care_plan_id=p.id
      ) stats ON true
      ORDER BY p.created_at DESC,p.id DESC LIMIT 51 OFFSET $1`, [(page - 1) * 50]);
    return { items: plans.rows.slice(0, 50), hasMore: plans.rows.length > 50 };
  }

  cancel(actor: string, id: string, reason: string, expectedVersion: number, key?: string) {
    return this.db.transaction(async c => {
      if (!(await c.query('SELECT 1 FROM scheduled_visits WHERE request_id=$1',[id])).rowCount) missing();
      return cancelRequestAdministratively(c,actor,id,{reason,expectedVersion,idempotencyKey:key??''},this.workStatus);
    });
  }

  remove(actor: string, id: string) {
    return this.db.transaction(async c => {
      const visit = (await c.query(`SELECT r.status,s.admin_removed_at,request_has_unresolved_escalation(r.id) AS unresolved
        FROM care_requests r JOIN scheduled_visits s ON s.request_id=r.id WHERE r.id=$1 FOR UPDATE OF r`,[id])).rows[0];
      if (!visit) missing();
      if (visit.admin_removed_at) return {id,removed:true};
      if (!['COMPLETED','CANCELLED','UNFULFILLED','EXPIRED','ESCALATED'].includes(visit.status) || visit.unresolved) {
        conflict('SCHEDULE_VISIT_IN_PROGRESS');
      }
      await c.query('UPDATE scheduled_visits SET admin_removed_at=now() WHERE request_id=$1', [id]);
      await c.query(`INSERT INTO audit_log(actor_user_id,action,target_type,target_id,detail)
        VALUES($1,'request.schedule_removed','care_request',$2,jsonb_build_object('previousStatus',$3::text))`, [actor,id,visit.status]);
      return { id, removed: true };
    });
  }
}
