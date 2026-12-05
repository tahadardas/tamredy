import type pg from 'pg';
import type { Redis } from 'ioredis';
import { lockLocationAuthority } from '../../../packages/backend-policy/location-checkpoint.mjs';
import { decodeAcceptedLocation, decodeRedisLocation, liveLocationTtlMs, sameAcceptedLocation,
  type SharedLocation } from '../../../packages/backend-policy/live-location.mjs';

const batchSize=25;
const geoKey='live:geo:nurses';
const expiryKey='live:geo:expiry';
const locationKey=(nurseId:string)=>`live:location:${nurseId}`;
type RecoveryOutcome='RESTORED'|'SUPERSEDED'|'EXPIRED'|'SESSION_REVOKED'|'UNRECOVERABLE';

export const RESTORE_LOCATION = `
-- Never replace a hash whose identity changed after the worker inspected it.
if (redis.call('HGET',KEYS[1],'sessionId') or '')~=ARGV[16]
  or (redis.call('HGET',KEYS[1],'sequenceNumber') or '')~=ARGV[17]
  or (redis.call('HGET',KEYS[1],'capturedAtEpochMs') or '')~=ARGV[18]
  or (redis.call('HGET',KEYS[1],'payloadDigest') or '')~=ARGV[19] then return 0 end
local previousCaptured=tonumber(ARGV[18])
local previousSequence=tonumber(ARGV[17])
local previousSession=ARGV[16]
if (previousCaptured and previousCaptured>tonumber(ARGV[3]))
  or (previousSession==ARGV[5] and previousSequence and previousSequence>tonumber(ARGV[4]))
  or tonumber(ARGV[12])<=0 then return 0 end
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

const acceptedFields=`accepted_session_id,accepted_sequence_number,accepted_captured_at,
  accepted_received_at,accepted_payload_digest,accepted_latitude,accepted_longitude,
  accepted_accuracy_m,accepted_location_source`;

async function lockAcceptedPoint(client:pg.PoolClient,nurseId:string) {
  const {rows:[row]}=await client.query(`SELECT n.user_id,u.status AS user_status,
    l.accepted_speed_mps,l.accepted_heading_degrees,${acceptedFields}
    FROM nurse_locations l JOIN nurses n ON n.id=l.nurse_id JOIN users u ON u.id=n.user_id
    WHERE l.nurse_id=$1`,[nurseId]);
  const point=decodeAcceptedLocation(row);
  if (!point) return {outcome:'UNRECOVERABLE' as const};
  const session=await client.query(`SELECT id FROM device_sessions WHERE id=$1
    AND user_id=$2 AND revoked_at IS NULL FOR SHARE`,[point.sessionId,row.user_id]);
  if (row.user_status!=='ACTIVE' || !session.rowCount) return {outcome:'SESSION_REVOKED' as const,point};
  const expiresAt=point.recordedAt.getTime()+liveLocationTtlMs();
  if (expiresAt<=Date.now()) return {outcome:'EXPIRED' as const,point};
  return {point,expiresAt,speed:row.accepted_speed_mps,heading:row.accepted_heading_degrees};
}

async function clearFence(client:pg.PoolClient,nurseId:string,point:SharedLocation) {
  await client.query(`UPDATE nurse_locations SET reconciliation_required=false,reconciliation_updated_at=now()
    WHERE nurse_id=$1 AND reconciliation_required AND accepted_session_id=$2
      AND accepted_sequence_number=$3 AND accepted_captured_at=$4 AND accepted_payload_digest=$5`,
  [nurseId,point.sessionId,point.sequenceNumber,point.capturedAt,point.payloadDigest]);
}

/** Recover the durable geographic checkpoint from the committed point without recomputing its identity. */
export async function persistAcceptedCheckpoint(client:pg.PoolClient,nurseId:string):Promise<RecoveryOutcome> {
  const result=await lockAcceptedPoint(client,nurseId);
  if (result.outcome) return result.outcome;
  const stored=await client.query(`UPDATE nurse_locations SET
    location=ST_SetSRID(ST_MakePoint(accepted_longitude,accepted_latitude),4326)::geography,
    accuracy_m=accepted_accuracy_m,recorded_at=accepted_captured_at,captured_at=accepted_captured_at,
    received_at=accepted_received_at,sequence_number=accepted_sequence_number,session_id=accepted_session_id,
    speed_mps=accepted_speed_mps,heading_degrees=accepted_heading_degrees,location_source=accepted_location_source,
    payload_digest=accepted_payload_digest
    WHERE nurse_id=$1 AND (captured_at IS NULL OR accepted_captured_at>captured_at OR
      (accepted_captured_at=captured_at AND (session_id,sequence_number,payload_digest)
        IS DISTINCT FROM (accepted_session_id,accepted_sequence_number,accepted_payload_digest)))
    RETURNING nurse_id`,[nurseId]);
  return stored.rowCount ? 'RESTORED' : 'SUPERSEDED';
}

async function restoreLocation(pool:pg.Pool,redis:Redis,nurseId:string):Promise<RecoveryOutcome> {
  return inLocationTransaction(pool,nurseId,async client=>{
    const result=await lockAcceptedPoint(client,nurseId);
    if (result.outcome) {
      if (result.point) await clearFence(client,nurseId,result.point);
      return result.outcome;
    }
    const {point,expiresAt}=result;
    const cached=await redis.hgetall(locationKey(nurseId));
    const remainingTtl=expiresAt-Date.now();
    if (remainingTtl<=0) {
      await clearFence(client,nurseId,point);
      return 'EXPIRED';
    }
    const restored=await redis.eval(RESTORE_LOCATION,3,locationKey(nurseId),geoKey,expiryKey,
      point.latitude,point.longitude,point.capturedAt.getTime(),point.sequenceNumber!,point.sessionId!,
      point.accuracyMeters,point.recordedAt.getTime(),point.locationSource??'',result.speed??'',result.heading??'','',
      remainingTtl,nurseId,expiresAt,point.payloadDigest!,cached.sessionId??'',cached.sequenceNumber??'',
      cached.capturedAtEpochMs??'',cached.payloadDigest??'');
    if (restored!==1) return 'SUPERSEDED';
    await clearFence(client,nurseId,point);
    return 'RESTORED';
  });
}

interface SweepCandidate extends Record<string,unknown> {
  nurse_id:string;
  received_cursor:string;
}
const recentCursors=new WeakMap<pg.Pool,{received:string;nurseId:string}>();

export async function reconcileLocationFences(pool:pg.Pool,redis:Redis):Promise<boolean> {
  const pending=await pool.query<{nurse_id:string}>(`SELECT nurse_id FROM nurse_locations
    WHERE reconciliation_required AND accepted_session_id IS NOT NULL
    ORDER BY reconciliation_updated_at,nurse_id LIMIT $1`,[batchSize]);
  const cursor=recentCursors.get(pool);
  const recent=await pool.query<SweepCandidate>(`SELECT nurse_id,accepted_received_at::text AS received_cursor,
    ${acceptedFields} FROM nurse_locations
    WHERE accepted_received_at IS NOT NULL AND accepted_received_at>now()-$1::interval
      AND ($2::timestamptz IS NULL OR (accepted_received_at,nurse_id)>($2,$3::uuid))
    ORDER BY accepted_received_at,nurse_id LIMIT $4`,
  [`${liveLocationTtlMs()} milliseconds`,cursor?.received??null,cursor?.nurseId??null,batchSize]);

  const missing=new Set(pending.rows.map(row=>row.nurse_id));
  if (recent.rows.length) {
    const pipe=redis.pipeline();
    for (const row of recent.rows) {
      pipe.hgetall(locationKey(row.nurse_id)).geopos(geoKey,row.nurse_id).zscore(expiryKey,row.nurse_id);
    }
    const replies=await pipe.exec();
    if (!replies || replies.length!==recent.rows.length*3 || replies.some(([error])=>error)) {
      throw new Error('LOCATION_RECOVERY_CACHE_READ_FAILED');
    }
    for (const [index,row] of recent.rows.entries()) {
      if (missing.has(row.nurse_id)) continue;
      const point=decodeAcceptedLocation(row);
      if (!point) continue;
      const cached=decodeRedisLocation(replies[index*3]![1] as Record<string,string>);
      const needsGeo=Math.abs(point.latitude)<=85.05112878;
      const [position]=(replies[index*3+1]![1] as Array<[string,string]|null>);
      // Redis coordinates are geohash cell centers, so exact equality would rewrite healthy entries.
      const geoMatches=needsGeo ? !!position && Math.abs(Number(position[0])-point.longitude)<0.00001
        && Math.abs(Number(position[1])-point.latitude)<0.00001 : !position;
      const expiry=Number(replies[index*3+2]![1]??0);
      if (!sameAcceptedLocation(cached,point) || !geoMatches ||
          expiry!==point.recordedAt.getTime()+liveLocationTtlMs()) {
        missing.add(row.nurse_id);
      }
    }
  }

  let recovered=0;
  for (const nurseId of missing) if (await restoreLocation(pool,redis,nurseId)==='RESTORED') recovered++;
  const last=recent.rows.at(-1);
  if (last && recent.rows.length===batchSize) recentCursors.set(pool,{received:last.received_cursor,nurseId:last.nurse_id});
  else recentCursors.delete(pool);
  return recovered>=batchSize;
}
