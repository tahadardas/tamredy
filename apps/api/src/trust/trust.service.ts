import { Injectable, BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { DbService } from '../db/db.service.js';

export interface CreateBlockDto {
  targetUserId: string;
  reasonCode?: string;
  privateNote?: string;
}

export interface CreateReportDto {
  clientSubmissionId?: string;
  reportedUserId?: string;
  requestId?: string;
  reportType: 'TECHNICAL_SUPPORT' | 'FINANCIAL_DISPUTE' | 'CLINICAL_COMPLAINT' | 'SAFETY_INCIDENT' | 'COMMITMENT_APPEAL';
  severity?: 'LOW' | 'STANDARD' | 'URGENT' | 'CRITICAL_SAFETY';
  title: string;
  description: string;
}
export const reportStatuses = ['OPEN','INVESTIGATING','ESCALATED_TO_GUARDIAN','RESOLVED','DISMISSED'] as const;
export const reportTypes = ['TECHNICAL_SUPPORT','FINANCIAL_DISPUTE','CLINICAL_COMPLAINT','SAFETY_INCIDENT','COMMITMENT_APPEAL'] as const;
export const triageStatuses = ['INVESTIGATING','RESOLVED','DISMISSED'] as const;

@Injectable()
export class TrustService {
  constructor(private readonly db: DbService) {}

  /** Blocks another user from future interactions */
  async blockUser(blockerUserId: string, dto: CreateBlockDto) {
    if (blockerUserId === dto.targetUserId) {
      throw new BadRequestException({ code: 'CANNOT_BLOCK_SELF' });
    }

    return this.db.transaction(async client => {
      // Check existing active block
      const existing = await client.query(
        `SELECT id FROM user_blocks WHERE blocker_user_id = $1 AND blocked_user_id = $2 AND revoked_at IS NULL`,
        [blockerUserId, dto.targetUserId],
      );
      if (existing.rowCount) {
        throw new ConflictException({ code: 'ALREADY_BLOCKED' });
      }

      const res = await client.query(
        `INSERT INTO user_blocks(blocker_user_id, blocked_user_id, reason_code, private_note)
         VALUES($1, $2, coalesce($3, 'GENERAL_PREFERENCE'), $4)
         RETURNING id, blocker_user_id, blocked_user_id, reason_code, created_at`,
        [blockerUserId, dto.targetUserId, dto.reasonCode, dto.privateNote ?? null],
      );

      return res.rows[0];
    });
  }

  /** Unblocks a previously blocked user */
  async unblockUser(blockerUserId: string, targetUserId: string) {
    const res = await this.db.query(
      `UPDATE user_blocks SET revoked_at = now()
       WHERE blocker_user_id = $1 AND blocked_user_id = $2 AND revoked_at IS NULL
       RETURNING id`,
      [blockerUserId, targetUserId],
    );
    if (!res.rowCount) {
      throw new NotFoundException({ code: 'BLOCK_NOT_FOUND' });
    }
    return { ok: true };
  }

  /** Lists blocked users for the authenticated user */
  async listBlockedUsers(userId: string) {
    const res = await this.db.query(
      `SELECT ub.id, ub.blocked_user_id, ub.reason_code, ub.created_at, u.role
       FROM user_blocks ub
       JOIN users u ON u.id = ub.blocked_user_id
       WHERE ub.blocker_user_id = $1 AND ub.revoked_at IS NULL
       ORDER BY ub.created_at DESC`,
      [userId],
    );
    return res.rows;
  }

  /** Checks if there is an active mutual block between two users */
  async isMutuallyBlocked(userA: string, userB: string): Promise<boolean> {
    const res = await this.db.query(
      `SELECT 1 FROM user_blocks
       WHERE ((blocker_user_id = $1 AND blocked_user_id = $2)
          OR (blocker_user_id = $2 AND blocked_user_id = $1))
         AND revoked_at IS NULL
       LIMIT 1`,
      [userA, userB],
    );
    return (res.rowCount ?? 0) > 0;
  }

  /** Submits an auditable complaint or support report */
  async createReport(reporterUserId: string, dto: CreateReportDto) {
    const title = dto.title.trim(), description = dto.description.trim();
    if (!title || !description) throw new BadRequestException({code:'REPORT_DETAILS_REQUIRED'});
    return this.db.transaction(async client => {
      if (dto.requestId) {
        const linked = await client.query(`SELECT 1 FROM care_requests r WHERE r.id=$1 AND (
          (r.requester_user_id=$2 AND ($3::uuid IS NULL OR EXISTS(
            SELECT 1 FROM request_assignments a JOIN nurses n ON n.id=a.nurse_id
            WHERE a.request_id=r.id AND n.user_id=$3)))
          OR (($3::uuid IS NULL OR r.requester_user_id=$3) AND EXISTS(
            SELECT 1 FROM request_assignments a JOIN nurses n ON n.id=a.nurse_id
            WHERE a.request_id=r.id AND n.user_id=$2))
        )`,[dto.requestId,reporterUserId,dto.reportedUserId ?? null]);
        if (!linked.rowCount) throw new NotFoundException({code:'REPORT_REQUEST_NOT_FOUND'});
      } else if (dto.reportedUserId) {
        throw new BadRequestException({code:'REPORT_REQUEST_REQUIRED'});
      }
      const isSafetyIncident = dto.reportType === 'SAFETY_INCIDENT' || dto.severity === 'CRITICAL_SAFETY';
      const initialStatus = isSafetyIncident ? 'ESCALATED_TO_GUARDIAN' : 'OPEN';

      const res = await client.query(
        `INSERT INTO user_reports(
           reporter_user_id, reported_user_id, request_id,
           report_type, severity, title, description, status,client_submission_id
         )
         VALUES($1, $2, $3, $4, coalesce($5, 'STANDARD'), $6, $7, $8, $9)
         ON CONFLICT(reporter_user_id,client_submission_id) DO NOTHING
         RETURNING id,request_id,report_type,title,status,created_at,resolved_at`,
        [
          reporterUserId,
          dto.reportedUserId ?? null,
          dto.requestId ?? null,
          dto.reportType,
          dto.severity ?? 'STANDARD',
          title,
          description,
          initialStatus,
          dto.clientSubmissionId ?? null,
        ],
      );

      const report = res.rows[0];
      if (!report) {
        const previous = (await client.query(`SELECT id,request_id,report_type,title,status,created_at,resolved_at,
          description,severity,reported_user_id FROM user_reports
          WHERE reporter_user_id=$1 AND client_submission_id=$2`,[reporterUserId,dto.clientSubmissionId])).rows[0];
        if (previous?.title !== title || previous.description !== description || previous.report_type !== dto.reportType
          || previous.severity !== (dto.severity ?? 'STANDARD') || previous.request_id !== (dto.requestId ?? null)
          || previous.reported_user_id !== (dto.reportedUserId ?? null)) {
          throw new ConflictException({code:'REPORT_SUBMISSION_CONFLICT'});
        }
        const {id,request_id,report_type,status,created_at,resolved_at} = previous;
        return {id,request_id,report_type,title,status,created_at,resolved_at};
      }
      await client.query(`INSERT INTO audit_log(actor_user_id,action,target_type,target_id)
        VALUES($1,'trust.report_submitted','user_report',$2)`,[reporterUserId,report.id]);

      // If escalated to Guardian, record an audit event
      if (isSafetyIncident) {
        await client.query(
          `INSERT INTO outbox_events(event_type, aggregate_id, payload)
           VALUES('safety.incident.escalated', $1, $2::jsonb)`,
          [
            report.id,
            JSON.stringify({
              reportId: report.id,
              reporterUserId,
              reportedUserId: dto.reportedUserId,
              requestId: dto.requestId,
              severity: dto.severity ?? 'STANDARD',
            }),
          ],
        );
      }

      return report;
    });
  }

  /** Admin / Supervisor report listing */
  async listReports(filter: {status?: string; type?: string; q?: string; page?: number} = {}, actor?:string) {
    const {status,type,q='',page} = filter;
    return this.db.transaction(async client => {
      const {rows} = await client.query(`
        SELECT r.id,r.request_id,r.report_type,r.severity,r.title,r.description,r.status,r.created_at,r.resolved_at,
          r.resolution_note,u.display_name AS reporter_name,u.phone_e164 AS reporter_phone,u.role AS reporter_role,
          target.display_name AS target_name
        FROM user_reports r JOIN users u ON u.id=r.reporter_user_id
        LEFT JOIN users target ON target.id=r.reported_user_id
        WHERE ($1::text IS NULL OR r.status=$1) AND ($2::text IS NULL OR r.report_type=$2)
        AND ($3='' OR strpos(lower(r.title),lower($3))>0 OR strpos(lower(coalesce(u.display_name,'')),lower($3))>0
          OR strpos(u.phone_e164,$3)>0 OR strpos(r.id::text,lower($3))=1)
        ORDER BY r.created_at DESC,r.id DESC LIMIT $4 OFFSET $5`,
      [status??null,type??null,q,page===undefined?100:26,((page??1)-1)*25]);
      if (actor) await client.query(`INSERT INTO audit_log(actor_user_id,action,target_type,target_id)
        VALUES($1,'trust.reports_viewed','user', $1)`,[actor]);
      if (page===undefined) return rows;
      const counts = (await client.query(`SELECT count(*) FILTER(WHERE status='OPEN')::int AS open,
        count(*) FILTER(WHERE status IN ('INVESTIGATING','ESCALATED_TO_GUARDIAN'))::int AS investigating,
        count(*) FILTER(WHERE status IN ('RESOLVED','DISMISSED'))::int AS closed FROM user_reports`)).rows[0];
      return {items:rows.slice(0,25),hasMore:rows.length>25,counts};
    });
  }

  async myReports(actor:string,page:number) {
    const {rows} = await this.db.query(`SELECT id,request_id,title,report_type,status,created_at,resolved_at
      FROM user_reports WHERE reporter_user_id=$1 ORDER BY created_at DESC,id DESC LIMIT 26 OFFSET $2`,
    [actor,(page-1)*25]);
    return {items:rows.slice(0,25),hasMore:rows.length>25};
  }

  /** Admin resolution / triage update */
  async triageReport(reportId: string, adminUserId: string, status: string, resolutionNote?: string, expectedStatus?:string) {
    if (!(triageStatuses as readonly string[]).includes(status)) throw new BadRequestException({code:'INVALID_STATUS'});
    const note = resolutionNote?.trim() || null;
    const terminal = status==='RESOLVED' || status==='DISMISSED';
    if (terminal && !note) throw new BadRequestException({code:'REPORT_RESOLUTION_REQUIRED'});
    return this.db.transaction(async client => {
      const previous = (await client.query('SELECT status FROM user_reports WHERE id=$1 FOR UPDATE',[reportId])).rows[0];
      if (!previous) throw new NotFoundException({code:'REPORT_NOT_FOUND'});
      if (expectedStatus && previous.status!==expectedStatus) throw new ConflictException({code:'REPORT_STATUS_CHANGED'});
      if (['RESOLVED','DISMISSED'].includes(previous.status) || previous.status===status) {
        throw new ConflictException({code:'REPORT_STATUS_CHANGED'});
      }
      const {rows} = await client.query(`UPDATE user_reports SET status=$1,resolution_note=$2,
        resolved_by=CASE WHEN $4 THEN $3::uuid ELSE NULL END,resolved_at=CASE WHEN $4 THEN now() ELSE NULL END
        WHERE id=$5 RETURNING id,status,resolved_at`,[status,note,adminUserId,terminal,reportId]);
      await client.query(`INSERT INTO audit_log(actor_user_id,action,target_type,target_id,detail)
        VALUES($1,'trust.report_triaged','user_report',$2,jsonb_build_object('previousStatus',$3::text,'status',$4::text))`,
      [adminUserId,reportId,previous.status,status]);
      return rows[0];
    });
  }
}
