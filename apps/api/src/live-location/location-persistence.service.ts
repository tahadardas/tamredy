import { decodeAcceptedLocation, type LocationDb } from '../../../../packages/backend-policy/live-location.mjs';
import { gpsDigest, lockLocationAuthority, persistLocationCheckpoint } from '../../../../packages/backend-policy/location-checkpoint.mjs';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { DbService } from '../db/db.service.js';
import type { LiveLocationUpdateDto } from './location-update.dto.js';
import type { PoolClient } from 'pg';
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

  async withAuthority<T>(nurseId:string,sessionId:string,run:(client:PoolClient)=>Promise<T>):Promise<T> {
    return this.db.transaction(async client=>{
      await lockLocationAuthority(client,nurseId);
      const session=await client.query(`SELECT ds.id FROM device_sessions ds
        JOIN nurses n ON n.user_id=ds.user_id JOIN users u ON u.id=n.user_id AND u.status='ACTIVE'
        WHERE n.id=$1 AND ds.id=$2 AND ds.revoked_at IS NULL FOR SHARE OF ds`,[nurseId,sessionId]);
      if (!session.rowCount) throw new ConflictException({code:'DEVICE_SESSION_MISMATCH'});
      return run(client);
    });
  }

  async current(nurseId: string, client?:PoolClient): Promise<(PreviousLocation & {reconciliationRequired:boolean;lastAccepted:PreviousLocation|null}) | null> {
    const connection: LocationDb = client??this.db;
    const result = await connection.query(
      `SELECT ST_Y(location::geometry) AS latitude,ST_X(location::geometry) AS longitude,
        captured_at,received_at,payload_digest,sequence_number,session_id,reconciliation_required,
        accepted_session_id,accepted_sequence_number,accepted_captured_at,accepted_received_at,
        accepted_payload_digest,accepted_latitude,accepted_longitude,accepted_accuracy_m,accepted_location_source
      FROM nurse_locations WHERE nurse_id=$1`,
      [nurseId],
    );
    if (!result.rows[0]?.session_id) return null;
    const row = result.rows[0];
    const accepted=decodeAcceptedLocation(row);
    return {
      latitude: Number(row.latitude),
      longitude: Number(row.longitude),
      capturedAt: new Date(row.captured_at),
      sequenceNumber: Number(row.sequence_number),
      sessionId: row.session_id,
      receivedAt: new Date(row.received_at),
      payloadDigest: row.payload_digest,
      reconciliationRequired: row.reconciliation_required,
      lastAccepted:accepted?.sessionId && accepted.sequenceNumber!==null ? {
        sessionId:accepted.sessionId,sequenceNumber:accepted.sequenceNumber,capturedAt:accepted.capturedAt,
        receivedAt:accepted.recordedAt,payloadDigest:accepted.payloadDigest,latitude:accepted.latitude,longitude:accepted.longitude,
      } : null,
    };
  }

  async persist(nurseId: string, dto: LiveLocationUpdateDto, capturedAt: Date, receivedAt: Date,
    client:PoolClient, reconciliationRequired:boolean): Promise<boolean> {
    return persistLocationCheckpoint(client,nurseId,dto,capturedAt,receivedAt,reconciliationRequired);
  }

  async recordAccepted(nurseId:string,dto:LiveLocationUpdateDto,capturedAt:Date,receivedAt:Date,client:PoolClient):Promise<void> {
    const changed=await client.query(`UPDATE nurse_locations SET accepted_session_id=$2,accepted_sequence_number=$3,
      accepted_captured_at=$4,accepted_received_at=$5,accepted_payload_digest=$6,accepted_latitude=$7,accepted_longitude=$8,
      accepted_accuracy_m=$9,accepted_location_source=$10,accepted_speed_mps=$11,accepted_heading_degrees=$12
      WHERE nurse_id=$1`,[nurseId,dto.sessionId,dto.sequenceNumber,capturedAt,receivedAt,gpsDigest(dto,capturedAt),
      dto.latitude,dto.longitude,dto.accuracyMeters,dto.locationSource,dto.speedMetersPerSecond??null,dto.heading??null]);
    if (changed.rowCount!==1) throw new Error('LOCATION_ACCEPTANCE_CHECKPOINT_REQUIRED');
  }

  async reconciliationPending():Promise<number> {
    const result=await this.db.query('SELECT count(*)::int AS pending FROM nurse_locations WHERE reconciliation_required');
    return Number(result.rows[0]?.pending??0);
  }
}
