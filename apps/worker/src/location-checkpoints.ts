import type pg from 'pg';
import type { Redis } from 'ioredis';
import { acknowledgeCheckpoint, checkpointKey, checkpointQueue, discardMissingCheckpoint,
  persistLocationCheckpoint, type CheckpointPoint } from '../../../packages/backend-policy/location-checkpoint.mjs';

const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function flushLocationCheckpoints(pool:pg.Pool,redis:Redis):Promise<boolean> {
  const nurseIds=await redis.zrangebyscore(checkpointQueue,'-inf',Date.now(),'LIMIT',0,25);
  for (const nurseId of nurseIds) {
    const key=checkpointKey(nurseId);
    const raw=await redis.get(key);
    if (raw===null) {
      await redis.eval(discardMissingCheckpoint,2,key,checkpointQueue,nurseId);
      console.warn(JSON.stringify({service:'tamreedy-worker',event:'location.checkpoint_missing',degraded:true}));
      continue;
    }
    let point:{dto:CheckpointPoint;capturedAt:string;receivedAt:string};
    try {
      point=JSON.parse(raw);
      if (!uuid.test(nurseId) || !uuid.test(point.dto.sessionId) || !Number.isSafeInteger(point.dto.sequenceNumber)) {
        throw new Error('Malformed checkpoint identity');
      }
    } catch {
      await redis.eval(acknowledgeCheckpoint,2,key,checkpointQueue,raw,nurseId);
      console.warn(JSON.stringify({service:'tamreedy-worker',event:'location.checkpoint_invalid',degraded:true}));
      continue;
    }
    await persistLocationCheckpoint(pool,nurseId,point.dto,new Date(point.capturedAt),new Date(point.receivedAt));
    await redis.eval(acknowledgeCheckpoint,2,key,checkpointQueue,raw,nurseId);
  }
  return nurseIds.length===25;
}
