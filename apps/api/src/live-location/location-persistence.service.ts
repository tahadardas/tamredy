import { persistLocationCheckpoint } from '../../../../packages/backend-policy/location-checkpoint.mjs';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { DbService } from '../db/db.service.js';
import type { LiveLocationUpdateDto } from './location-update.dto.js';
import type { PreviousLocation } from './location-validator.js';

export interface NurseLocationContext {
  nurseId: string;
  workStatus: string;
  availabilityIntent: string;
  hasPatientTracking: boolean;
}

@Injectable()
export class LocationPersistenceService {
  constructor(private readonly db: DbService) {}

  async context(userId: string): Promise<NurseLocationContext> {
    const result = await this.db.query(
       `SELECT n.id,n.work_status,n.availability_intent,
        EXISTS (SELECT 1 FROM request_assignments a JOIN care_requests r ON r.id=a.request_id
          WHERE a.nurse_id=n.id AND a.status='ACTIVE' AND r.status='EN_ROUTE') AS has_patient_tracking
      FROM nurses n WHERE n.user_id=$1`,
      [userId],
    );
    if (!result.rowCount) throw new NotFoundException({ code: 'NURSE_NOT_FOUND' });
    const nurse = result.rows[0];
    const active = ['RESERVED', 'EN_ROUTE', 'ARRIVED', 'IN_SERVICE'].includes(nurse.work_status);
    if ((nurse.availability_intent === 'OFFLINE' && !active) || nurse.work_status === 'SUSPENDED') {
      throw new ConflictException({ code: 'LOCATION_UPDATES_NOT_ALLOWED' });
    }
    return { nurseId: nurse.id, workStatus: nurse.work_status, availabilityIntent: nurse.availability_intent,
      hasPatientTracking:nurse.has_patient_tracking };
  }

  async current(nurseId: string): Promise<PreviousLocation | null> {
    const result = await this.db.query(
      `SELECT ST_Y(location::geometry) AS latitude,ST_X(location::geometry) AS longitude,
        captured_at,received_at,payload_digest,sequence_number,session_id FROM nurse_locations WHERE nurse_id=$1`,
      [nurseId],
    );
    if (!result.rowCount) return null;
    const row = result.rows[0];
    return {
      latitude: Number(row.latitude),
      longitude: Number(row.longitude),
      capturedAt: new Date(row.captured_at),
      sequenceNumber: Number(row.sequence_number),
      sessionId: row.session_id,
      receivedAt: new Date(row.received_at),
      payloadDigest: row.payload_digest,
    };
  }

  async persist(nurseId: string, dto: LiveLocationUpdateDto, capturedAt: Date, receivedAt: Date): Promise<boolean> {
    return persistLocationCheckpoint(this.db,nurseId,dto,capturedAt,receivedAt);
  }
}
