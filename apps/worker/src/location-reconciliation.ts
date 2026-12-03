import type pg from 'pg';
import type { Redis } from 'ioredis';
import { lockLocationAuthority } from '../../../packages/backend-policy/location-checkpoint.mjs';

const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const RESTORE_LOCATION = `
-- Never replace a hash whose identity changed after the worker inspected it.
if (redis.call('HGET',KEYS[1],'sessionId') or '')~=ARGV[16]
  or (redis.call('HGET',KEYS[1],'sequenceNumber') or '')~=ARGV[17]
  or (redis.call('HGET',KEYS[1],'capturedAtEpochMs') or '')~=ARGV[18]
  or (redis.call('HGET',KEYS[1],'payloadDigest') or '')~=ARGV[19] then return 0 end
if tonumber(ARGV[12])<=0 then
  redis.call('DEL',KEYS[1])
  redis.call('ZREM',KEYS[2],ARGV[13])
  redis.call('ZREM',KEYS[3],ARGV[13])
  return 1
end
if math.abs(tonumber(ARGV[2]))<=85.05112878 then
  redis.call('GEOADD',KEYS[2],ARGV[2],ARGV[1],ARGV[13])
else
  redis.call('ZREM',KEYS[2],ARGV[13])
end
redis.call('HSET',KEYS[1],
  'latitude',ARGV[1],'longitude',ARGV[2],'capturedAtEpochMs',ARGV[3],'sequenceNumber',ARGV[4],
  'sessionId',ARGV[5],'accuracyMeters',ARGV[6],'receivedAtEpochMs',ARGV[7],'locationSource',ARGV[8],
  'speedMetersPerSecond',ARGV[9],'heading',ARGV[10],'assignmentId',ARGV[11],
  'payloadDigest',ARGV[15],'ingestionVersion','2')
redis.call('PEXPIRE',KEYS[1],ARGV[12])
redis.call('ZADD',KEYS[3],ARGV[14],ARGV[13])
return 1
`;

export async function inLocationTransaction<T>(pool:pg.Pool,nurseId:string,work:(client:pg.PoolClient)=>Promise<T>):Promise<T> {
  const client=await pool.connect();
  let destroy=false;
  try {
    await client.query('BEGIN');
    await lockLocationAuthority(client,nurseId);
    const value=await work(client);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { destroy=true; }
    throw error;
  } finally { client.release(destroy); }
}

async function restoreLocation(pool:pg.Pool,redis:Redis,nurseId:string):Promise<boolean> {
  return inLocationTransaction(pool,nurseId,async client=>{
    const {rows:[point]}=await client.query(`SELECT n.user_id,l.session_id,l.sequence_number,l.captured_at,l.received_at,
      ST_Y(l.location::geometry) AS latitude,ST_X(l.location::geometry) AS longitude,
      l.accuracy_m,l.speed_mps,l.heading_degrees,l.location_source,l.payload_digest
      FROM nurse_locations l JOIN nurses n ON n.id=l.nurse_id
      WHERE l.nurse_id=$1 AND l.reconciliation_required`,[nurseId]);
    if (!point) return false;

    const lockSession=async (sessionId:string)=>{
      if (!uuid.test(sessionId)) return false;
      const result=await client.query(`SELECT ds.id FROM device_sessions ds
        JOIN users u ON u.id=ds.user_id AND u.status='ACTIVE'
        WHERE ds.id=$1 AND ds.user_id=$2 AND ds.revoked_at IS NULL FOR SHARE OF ds`,[sessionId,point.user_id]);
      return Boolean(result.rowCount);
    };
    if (await lockSession(point.session_id)) {
      const key=`live:location:${nurseId}`;
      const cached=await redis.hgetall(key);
      const receivedAt=new Date(point.received_at).getTime();
      const expiresAt=receivedAt+Number(process.env.LIVE_LOCATION_TTL_SECONDS??150)*1000;
      const result=await redis.eval(RESTORE_LOCATION,3,key,'live:geo:nurses','live:geo:expiry',
        point.latitude,point.longitude,new Date(point.captured_at).getTime(),point.sequence_number,
        point.session_id,point.accuracy_m??'',receivedAt,point.location_source,point.speed_mps??'',point.heading_degrees??'','',
        Math.max(0,expiresAt-Date.now()),nurseId,expiresAt,point.payload_digest,cached.sessionId??'',
        cached.sequenceNumber??'',cached.capturedAtEpochMs??'',cached.payloadDigest??'');
      if (result!==1) return false;
    }
    await client.query(`UPDATE nurse_locations SET reconciliation_required=false,reconciliation_updated_at=now()
      WHERE nurse_id=$1 AND session_id=$2 AND sequence_number=$3 AND payload_digest=$4`,
    [nurseId,point.session_id,point.sequence_number,point.payload_digest]);
    return true;
  });
}

export async function reconcileLocationFences(pool:pg.Pool,redis:Redis):Promise<boolean> {
  const results=await pool.query(`SELECT nurse_id FROM nurse_locations WHERE reconciliation_required
    ORDER BY reconciliation_updated_at,nurse_id LIMIT 25`);
  let completed=0;
  for (const {nurse_id:nurseId} of results.rows) {
    if (await restoreLocation(pool,redis,nurseId)) completed++;
  }
  return completed===25;
}
