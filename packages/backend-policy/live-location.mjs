/** Shared Redis/PostGIS reader used by the API and dispatch worker. */
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function decodeRedisLocation(value) {
  if (!value?.sessionId || !value.latitude || !value.longitude) return null;
  const location = {
    latitude:Number(value.latitude),longitude:Number(value.longitude),
    accuracyMeters:value.accuracyMeters?.trim()?Number(value.accuracyMeters):NaN,capturedAt:new Date(Number(value.capturedAtEpochMs)),
    recordedAt:new Date(Number(value.receivedAtEpochMs)),sequenceNumber:Number(value.sequenceNumber),
    sessionId:value.sessionId,source:'redis',locationSource:value.locationSource??null,payloadDigest:value.payloadDigest,ingestionVersion:value.ingestionVersion,
  };
  return location;
}
export function locationRejection(value,maxAgeSeconds=120,maxAccuracyMeters=100,now=Date.now()) {
  if (!value || !Number.isFinite(value.latitude) || Math.abs(value.latitude)>90 ||
      !Number.isFinite(value.longitude) || Math.abs(value.longitude)>180) return 'LOCATION_REQUIRED';
  const captured=value.capturedAt.getTime(), received=value.recordedAt.getTime();
  if (!Number.isFinite(captured) || !Number.isFinite(received) ||
      now-Math.min(captured,received)>maxAgeSeconds*1000 || Math.max(captured,received)>now+30000) {
    return 'LOCATION_STALE';
  }
  if (!Number.isFinite(value.accuracyMeters) || value.accuracyMeters<0 ||
      value.accuracyMeters>maxAccuracyMeters) return 'LOCATION_INACCURATE';
  return null;
}
export function validLocation(value,maxAgeSeconds=120,maxAccuracyMeters=100,now=Date.now()) {
  return locationRejection(value,maxAgeSeconds,maxAccuracyMeters,now)===null;
}
export function isNewerLocation(point, other) {
  if (!point) return false;
  if (!other) return true;
  if (point.capturedAt.getTime() <= other.capturedAt.getTime()) return false;
  return point.sessionId !== other.sessionId || point.sequenceNumber > other.sequenceNumber;
}

export function sameLocationIdentity(point,other) {
  return !!point && !!other && point.sessionId===other.sessionId && point.sequenceNumber===other.sequenceNumber
    && point.capturedAt.getTime()===other.capturedAt.getTime() && point.payloadDigest===other.payloadDigest;
}

function fromPostgres(row) {
  if (row.latitude == null || row.longitude == null) return null;
  return {latitude:Number(row.latitude),longitude:Number(row.longitude),
    accuracyMeters:row.accuracy_m==null?NaN:Number(row.accuracy_m),recordedAt:new Date(row.received_at??row.recorded_at),
    capturedAt:new Date(row.captured_at??row.recorded_at),sequenceNumber:Number(row.sequence_number),
    sessionId:row.session_id,source:'postgres',locationSource:row.location_source,payloadDigest:row.payload_digest};
}

/** Decode only a complete committed identity. The caller checks session ownership and freshness. */
export function decodeAcceptedLocation(row) {
  if (!row || !uuid.test(row.accepted_session_id??'') ||
      !/^[0-9a-f]{64}$/.test(row.accepted_payload_digest??'')) return null;
  const fields=['accepted_latitude','accepted_longitude','accepted_accuracy_m',
    'accepted_captured_at','accepted_received_at','accepted_sequence_number','accepted_location_source'];
  if (fields.some(field=>row[field]==null)) return null;
  const fix={
    latitude:Number(row.accepted_latitude),longitude:Number(row.accepted_longitude),
    accuracyMeters:Number(row.accepted_accuracy_m),capturedAt:new Date(row.accepted_captured_at),
    recordedAt:new Date(row.accepted_received_at),sequenceNumber:Number(row.accepted_sequence_number),
    sessionId:row.accepted_session_id,source:'postgres',locationSource:row.accepted_location_source,
    payloadDigest:row.accepted_payload_digest,
  };
  if (!Number.isFinite(fix.latitude) || Math.abs(fix.latitude)>90 ||
      !Number.isFinite(fix.longitude) || Math.abs(fix.longitude)>180 ||
      !Number.isFinite(fix.accuracyMeters) || fix.accuracyMeters<0 ||
      !Number.isFinite(fix.capturedAt.getTime()) || !Number.isFinite(fix.recordedAt.getTime()) ||
      !Number.isSafeInteger(fix.sequenceNumber) || fix.sequenceNumber<1) return null;
  return fix;
}

export function sameAcceptedLocation(candidate,accepted) {
  return sameLocationIdentity(candidate,accepted) && candidate.latitude===accepted.latitude &&
    candidate.longitude===accepted.longitude && candidate.accuracyMeters===accepted.accuracyMeters &&
    candidate.locationSource===accepted.locationSource && candidate.recordedAt.getTime()===accepted.recordedAt.getTime();
}

export function liveLocationTtlMs(env=process.env) {
  const ttl=Number(env.LIVE_LOCATION_TTL_SECONDS??150)*1000;
  if (!Number.isSafeInteger(ttl) || ttl<=0) throw new Error('INVALID_LIVE_LOCATION_TTL_SECONDS');
  return ttl;
}

async function redisLocations(redis,nurseIds) {
  if (!redis) throw new Error('LIVE_LOCATION_REDIS_NOT_CONFIGURED');
  if (nurseIds.length===1) return [decodeRedisLocation(await redis.hgetall(`live:location:${nurseIds[0]}`))];
  const locations=[];
  for (let offset=0;offset<nurseIds.length;offset+=128) {
    const batch=nurseIds.slice(offset,offset+128);
    const pipeline=redis.pipeline();
    for (const id of batch) pipeline.hgetall(`live:location:${id}`);
    const replies=await pipeline.exec();
    if (!replies || replies.length!==batch.length) throw new Error('LIVE_LOCATION_REDIS_INCOMPLETE');
    for (const [error,value] of replies) {
      if (error) throw error;
      locations.push(decodeRedisLocation(value));
    }
  }
  return locations;
}

/** Read the cache first, then consult shared durable authority and sessions in one SQL snapshot. */
export async function readLiveLocations({nurseIds,redis,db,redisEnabled,allowPostgresFallback,requireRedisConnection=false}) {
  const ids=[...new Set(nurseIds)];
  const locations=new Map();
  if (!ids.length) return locations;

  let cached=[];
  let postgresOnly=!redisEnabled;
  if (redisEnabled) {
    try {
      cached=await redisLocations(redis,ids);
    } catch (error) {
      if (!allowPostgresFallback || requireRedisConnection) throw error;
      postgresOnly=true;
    }
  }

  const sessions=ids.map((_,index)=>uuid.test(cached[index]?.sessionId??'')?cached[index].sessionId:null);
  const {rows}=await db.query(`SELECT n.id AS nurse_id,ST_Y(l.location::geometry) AS latitude,
    ST_X(l.location::geometry) AS longitude,l.accuracy_m,l.recorded_at,l.received_at,l.captured_at,
    l.sequence_number,l.session_id,l.location_source,l.payload_digest,l.reconciliation_required,
    l.accepted_session_id,l.accepted_sequence_number,l.accepted_captured_at,l.accepted_received_at,
    l.accepted_payload_digest,l.accepted_latitude,l.accepted_longitude,l.accepted_accuracy_m,l.accepted_location_source,
    current_session.id IS NOT NULL AS durable_session_valid,
    accepted_session.id IS NOT NULL AS accepted_session_valid,
    cache_session.id IS NOT NULL AS cached_session_valid,
    requested.position
    FROM unnest($1::uuid[],$2::uuid[]) WITH ORDINALITY AS requested(nurse_id,cache_session_id,position)
    JOIN nurses n ON n.id=requested.nurse_id JOIN users u ON u.id=n.user_id AND u.status='ACTIVE'
    LEFT JOIN nurse_locations l ON l.nurse_id=n.id
    LEFT JOIN device_sessions current_session ON current_session.id=l.session_id
      AND current_session.user_id=n.user_id AND current_session.revoked_at IS NULL
    LEFT JOIN device_sessions accepted_session ON accepted_session.id=l.accepted_session_id
      AND accepted_session.user_id=n.user_id AND accepted_session.revoked_at IS NULL
    LEFT JOIN device_sessions cache_session ON cache_session.id=requested.cache_session_id
      AND cache_session.user_id=n.user_id AND cache_session.revoked_at IS NULL`,[ids,sessions]);

  for (const row of rows) {
    const authority=row.accepted_session_id!=null;
    const accepted=row.accepted_session_valid ? decodeAcceptedLocation(row) : null;
    const durable=row.durable_session_valid ? fromPostgres(row) : null;
    const cacheFix=row.cached_session_valid ? cached[Number(row.position)-1] : null;
    const exactCache=authority ? sameAcceptedLocation(cacheFix,accepted) : cacheFix?.ingestionVersion!=='2';
    const candidate=exactCache ? cacheFix : null;
    const durableWins=!authority && candidate && durable &&
      !sameLocationIdentity(durable,candidate) && !isNewerLocation(candidate,durable);
    const fallback=authority ? accepted : durable;
    const cacheUsable=!postgresOnly && !row.reconciliation_required && !durableWins;
    // A plain cache miss recovers only a committed accepted identity. Legacy rows
    // without one still need an outage, a fence or a newer durable fix.
    const mayRecover=authority || !cacheUsable;
    const selected=cacheUsable && candidate ? candidate :
      mayRecover && (!redisEnabled || allowPostgresFallback) ? fallback : null;
    if (selected) locations.set(row.nurse_id,selected);
  }
  return locations;
}

export async function readLiveLocation({nurseId,...input}) {
  return (await readLiveLocations({...input,nurseIds:[nurseId]})).get(nurseId)??null;
}
export function locationPolicyPayload(location) {
  const time=date=>Number.isFinite(date.getTime())?date.toISOString():null;
  return location && Number.isFinite(location.latitude) && Math.abs(location.latitude)<=90 &&
    Number.isFinite(location.longitude) && Math.abs(location.longitude)<=180
    ? {latitude:location.latitude,longitude:location.longitude,
      accuracyMeters:Number.isFinite(location.accuracyMeters)?location.accuracyMeters:null,
      capturedAt:time(location.capturedAt),receivedAt:time(location.recordedAt),sessionId:location.sessionId}
    : {unavailable:true};
}
