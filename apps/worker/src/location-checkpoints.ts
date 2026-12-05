import type pg from 'pg';
import type { Redis } from 'ioredis';
import { acknowledgeCheckpoint, checkpointKey, checkpointQueue, checkpointMissingCounter, discardMissingCheckpoint,
  gpsDigest, persistLocationCheckpoint, type CheckpointPoint } from '../../../packages/backend-policy/location-checkpoint.mjs';

import { inLocationTransaction, persistAcceptedCheckpoint } from './location-reconciliation.js';

const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function flushLocationCheckpoints(pool:pg.Pool,redis:Redis):Promise<boolean> {
  const nurseIds=await redis.zrangebyscore(checkpointQueue,'-inf',Date.now(),'LIMIT',0,25);
  let completed=0;
  for (const nurseId of nurseIds) {
    const key=checkpointKey(nurseId);
    const raw=await redis.get(key);
    if (raw===null) {
      const outcome=uuid.test(nurseId) ? await inLocationTransaction(pool,nurseId,async client=>{
        if (await redis.get(key)!==null) return 'SUPERSEDED';
        return persistAcceptedCheckpoint(client,nurseId);
      }) : 'UNRECOVERABLE';
      const removed=await redis.eval(discardMissingCheckpoint,3,key,checkpointQueue,checkpointMissingCounter,nurseId);
      if (removed===1) {
        completed++;
        console.info(JSON.stringify({service:'tamreedy-worker',event:'location.checkpoint_missing',outcome,
          degraded:outcome==='UNRECOVERABLE'}));
      }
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
      // If the cache was overwritten before a rollback, recover the last committed fix.
      if (point.requiresCommittedIdentity) return persistAcceptedCheckpoint(client,nurseId);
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
    if (['SESSION_REVOKED','EXPIRED','UNRECOVERABLE'].includes(outcome)) {
      console.info(JSON.stringify({service:'tamreedy-worker',event:'location.checkpoint_recovery',outcome}));
    }
    await redis.eval(acknowledgeCheckpoint,2,key,checkpointQueue,raw,nurseId);
    completed++;
  }
  return completed===25;
}
