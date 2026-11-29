import { validLocation, type LocationFix } from '../../../../packages/backend-policy/live-location.mjs';
import { Injectable } from '@nestjs/common';
import { DbService } from '../db/db.service.js';

export interface TrackingRecipient {
  requestId: string;
  assignmentId: string;
  patientUserId: string;
}

@Injectable()
export class TrackingAuthorizationService {
  constructor(private readonly db: DbService) {}

  async recipient(nurseId: string, location: LocationFix, assignmentId?: string): Promise<TrackingRecipient | null> {
    const result = await this.db.query(
      `SELECT r.id AS request_id,a.id AS assignment_id,r.requester_user_id AS patient_user_id,
         coalesce(r.search_max_location_seconds,120) AS max_age,coalesce(r.search_max_accuracy_meters,100) AS max_accuracy
       FROM request_assignments a
       JOIN care_requests r ON r.id=a.request_id
       WHERE a.nurse_id=$1 AND a.status='ACTIVE' AND r.status='EN_ROUTE'
         AND ($2::uuid IS NULL OR a.id=$2)
       ORDER BY a.accepted_at DESC LIMIT 1`,
      [nurseId, assignmentId ?? null],
    );
    const row=result.rows[0];
    if (!row || !validLocation(location,Number(row.max_age),Number(row.max_accuracy))) return null;
    return {
      requestId: row.request_id,
      assignmentId: row.assignment_id,
      patientUserId: row.patient_user_id,
    };
  }
}

