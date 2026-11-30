/** Shared Redis/PostGIS reader used by the API and dispatch worker. */
export function decodeRedisLocation(value) {
  if (!value?.sessionId || !value.latitude || !value.longitude) return null;
  const location = {
    latitude:Number(value.latitude),longitude:Number(value.longitude),
    accuracyMeters:value.accuracyMeters?.trim()?Number(value.accuracyMeters):NaN,capturedAt:new Date(Number(value.capturedAtEpochMs)),
    recordedAt:new Date(Number(value.receivedAtEpochMs)),sequenceNumber:Number(value.sequenceNumber),
    sessionId:value.sessionId,source:'redis',locationSource:value.locationSource??null,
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
export async function readLiveLocation({nurseId,redis,db,redisEnabled,allowPostgresFallback}) {
  if (redisEnabled) {
    try {
      if (!redis) throw new Error('LIVE_LOCATION_REDIS_NOT_CONFIGURED');
      return decodeRedisLocation(await redis.hgetall(`live:location:${nurseId}`));
    } catch (error) {
      if (!allowPostgresFallback) throw error;
    }
  }
  const result=await db.query(`SELECT ST_Y(location::geometry) AS latitude,
    ST_X(location::geometry) AS longitude,accuracy_m,recorded_at,received_at,captured_at,sequence_number,session_id,location_source
    FROM nurse_locations WHERE nurse_id=$1`,[nurseId]);
  const row=result.rows[0];
  if (!row || row.latitude==null || row.longitude==null) return null;
  return {latitude:Number(row.latitude),longitude:Number(row.longitude),
    accuracyMeters:row.accuracy_m==null?NaN:Number(row.accuracy_m),recordedAt:new Date(row.received_at??row.recorded_at),
    capturedAt:new Date(row.captured_at??row.recorded_at),
    sequenceNumber:row.sequence_number==null?null:Number(row.sequence_number),sessionId:row.session_id??null,source:'postgres',locationSource:row.location_source??null};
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
