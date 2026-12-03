import {createHash} from 'node:crypto';

export const checkpointQueue='live:checkpoint:due:v1';
export const checkpointMissingCounter='live:checkpoint:missing:v1';
export const checkpointKey=id=>'live:checkpoint:latest:v1:'+id;

export function gpsDigest(dto,capturedAt) {
  return createHash('sha256').update(JSON.stringify([dto.sessionId,dto.sequenceNumber,capturedAt.getTime(),
    dto.latitude,dto.longitude,dto.accuracyMeters,dto.locationSource,dto.speedMetersPerSecond??null,
    dto.heading??null,dto.assignmentId??null])).digest('hex');
}

export const acknowledgeCheckpoint=`
  if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end
  redis.call('DEL',KEYS[1])
  return redis.call('ZREM',KEYS[2],ARGV[2])
`;

export const discardMissingCheckpoint=`
  if redis.call('EXISTS',KEYS[1])==1 then return 0 end
  local removed=redis.call('ZREM',KEYS[2],ARGV[1])
  if removed==1 then redis.call('INCR',KEYS[3]) end
  return removed
`;

// All mutating paths share the lock namespace. Acquire it before a row/session lock.
export async function lockLocationAuthority(db,nurseId) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('tamreedy.live-location:'||$1::text,0))",[nurseId]);
}

export async function persistLocationCheckpoint(db,nurseId,dto,capturedAt,receivedAt,reconciliationRequired=false) {
  const result=await db.query(`INSERT INTO nurse_locations(
      nurse_id,location,accuracy_m,recorded_at,captured_at,received_at,sequence_number,
      session_id,speed_mps,heading_degrees,location_source,payload_digest,reconciliation_required)
    SELECT n.id,ST_SetSRID(ST_MakePoint($2,$3),4326)::geography,$4,$5,$5,$6,$7,$8,$9,$10,$11,$12,$13
    FROM nurses n JOIN users u ON u.id=n.user_id AND u.status='ACTIVE'
    JOIN device_sessions ds ON ds.user_id=n.user_id AND ds.id=$8 AND ds.revoked_at IS NULL
    WHERE n.id=$1 FOR SHARE OF ds
    ON CONFLICT(nurse_id) DO UPDATE SET location=EXCLUDED.location,accuracy_m=EXCLUDED.accuracy_m,
      recorded_at=EXCLUDED.captured_at,captured_at=EXCLUDED.captured_at,received_at=EXCLUDED.received_at,
      sequence_number=EXCLUDED.sequence_number,session_id=EXCLUDED.session_id,speed_mps=EXCLUDED.speed_mps,
      heading_degrees=EXCLUDED.heading_degrees,location_source=EXCLUDED.location_source,
      payload_digest=EXCLUDED.payload_digest,
      reconciliation_required=(nurse_locations.reconciliation_required OR EXCLUDED.reconciliation_required),
      reconciliation_updated_at=now()
    WHERE nurse_locations.captured_at<EXCLUDED.captured_at
      AND (nurse_locations.session_id IS DISTINCT FROM EXCLUDED.session_id OR nurse_locations.sequence_number<EXCLUDED.sequence_number)
    RETURNING nurse_id`,[nurseId,dto.longitude,dto.latitude,dto.accuracyMeters,capturedAt.toISOString(),
      receivedAt.toISOString(),dto.sequenceNumber,dto.sessionId,dto.speedMetersPerSecond??null,dto.heading??null,
      dto.locationSource,gpsDigest(dto,capturedAt),reconciliationRequired]);
  return Boolean(result.rowCount);
}
