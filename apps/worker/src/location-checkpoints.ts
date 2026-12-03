import type pg from 'pg';
import type { Redis } from 'ioredis';
import { acknowledgeCheckpoint, checkpointKey, checkpointQueue, checkpointMissingCounter, discardMissingCheckpoint,
  gpsDigest, persistLocationCheckpoint, type CheckpointPoint } from '../../../packages/backend-policy/location-checkpoint.mjs';

import { inLocationTransaction } from './location-reconciliation.js';

const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function flushLocationCheckpoints(pool:pg.Pool,redis:Redis):Promise<boolean> {
  const nurseIds=await redis.zrangebyscore(checkpointQueue,'-inf',Date.now(),'LIMIT',0,25);
  let completed=0;
  for (const nurseId of nurseIds) {
    const key=checkpointKey(nurseId);
    const raw=await redis.get(key);
    if (raw===null) {
      await redis.eval(discardMissingCheckpoint,3,key,checkpointQueue,checkpointMissingCounter,nurseId);
      completed++;
      console.warn(JSON.stringify({service:'tamreedy-worker',event:'location.checkpoint_missing',degraded:true}));
      continue;
    }
    let point:{dto:CheckpointPoint;capturedAt:string;receivedAt:string;requiresCommittedIdentity?:boolean};
    try {
      point=JSON.parse(raw);
      if (!uuid.test(nurseId) || !uuid.test(point.dto.sessionId) || !Number.isSafeInteger(point.dto.sequenceNumber)
        || !Number.isFinite(Date.parse(point.capturedAt)) || !Number.isFinite(Date.parse(point.receivedAt))) {
        throw new Error('Malformed checkpoint identity');
      }
    } catch {
      await redis.eval(acknowledgeCheckpoint,2,key,checkpointQueue,raw,nurseId);
      console.warn(JSON.stringify({service:'tamreedy-worker',event:'location.checkpoint_invalid',degraded:true}));
      completed++;
      continue;
    }
    const capturedAt=new Date(point.capturedAt);
    const outcome=await inLocationTransaction(pool,nurseId,async client=>{
      if (point.requiresCommittedIdentity) {
        // A failed API transaction can leave an uncommitted replacement in Redis. PostgreSQL still
        // has the last committed fix, including enough data to finish its checkpoint.
        const {rows:[authority]}=await client.query(`SELECT l.accepted_session_id,ds.id IS NOT NULL AS session_valid
          FROM nurse_locations l JOIN nurses n ON n.id=l.nurse_id JOIN users u ON u.id=n.user_id AND u.status='ACTIVE'
          LEFT JOIN device_sessions ds ON ds.id=l.accepted_session_id AND ds.user_id=n.user_id AND ds.revoked_at IS NULL
          WHERE l.nurse_id=$1`,[nurseId]);
        if (!authority?.accepted_session_id) return 'uncommitted_or_superseded';
        if (!authority.session_valid) return 'session_invalid';
        const session=await client.query('SELECT id FROM device_sessions WHERE id=$1 AND revoked_at IS NULL FOR SHARE',
          [authority.accepted_session_id]);
        if (!session.rowCount) return 'session_invalid';
        await client.query(`UPDATE nurse_locations SET
          location=ST_SetSRID(ST_MakePoint(accepted_longitude,accepted_latitude),4326)::geography,
          accuracy_m=accepted_accuracy_m,recorded_at=accepted_captured_at,captured_at=accepted_captured_at,
          received_at=accepted_received_at,sequence_number=accepted_sequence_number,session_id=accepted_session_id,
          speed_mps=accepted_speed_mps,heading_degrees=accepted_heading_degrees,location_source=accepted_location_source,
          payload_digest=accepted_payload_digest
          WHERE nurse_id=$1 AND (accepted_captured_at>captured_at OR
            (accepted_captured_at=captured_at AND (session_id,sequence_number,payload_digest)
            IS DISTINCT FROM (accepted_session_id,accepted_sequence_number,accepted_payload_digest)))`,[nurseId]);
        return 'stored';
      }
      if (await persistLocationCheckpoint(client,nurseId,point.dto,capturedAt,new Date(point.receivedAt))) return 'stored';
      const {rows:[row]}=await client.query(`SELECT EXISTS(
        SELECT 1 FROM device_sessions ds JOIN users u ON u.id=ds.user_id AND u.status='ACTIVE'
        WHERE ds.id=$2 AND ds.user_id=n.user_id AND ds.revoked_at IS NULL
      ) AS valid,l.session_id,l.captured_at,l.sequence_number,l.payload_digest
      FROM nurses n LEFT JOIN nurse_locations l ON l.nurse_id=n.id WHERE n.id=$1`,[nurseId,point.dto.sessionId]);
      if (!row?.valid) return 'session_invalid';
      if (row.session_id!==point.dto.sessionId && new Date(row.captured_at)>capturedAt) return 'superseded';
      if (row.session_id===point.dto.sessionId && Number(row.sequence_number)>point.dto.sequenceNumber) return 'superseded';
      if (row.payload_digest===gpsDigest(point.dto,capturedAt)) return 'stored';
      return 'inconsistent';
    });
    if (outcome==='inconsistent') {
      console.warn(JSON.stringify({service:'tamreedy-worker',event:'location.checkpoint_inconsistent',degraded:true}));
      continue;
    }
    if (outcome==='session_invalid') {
      console.info(JSON.stringify({service:'tamreedy-worker',event:'location.checkpoint_session_invalid'}));
    }
    if (outcome==='uncommitted_or_superseded') {
      console.info(JSON.stringify({service:'tamreedy-worker',event:'location.checkpoint_uncommitted_or_superseded'}));
    }
    await redis.eval(acknowledgeCheckpoint,2,key,checkpointQueue,raw,nurseId);
    completed++;
  }
  return completed===25;
}
