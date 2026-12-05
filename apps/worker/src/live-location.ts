import { Redis } from 'ioredis';
import type pg from 'pg';
import { readLiveLocations, validLocation, locationPolicyPayload } from '../../../packages/backend-policy/live-location.mjs';
import { featureCapabilities } from '../../../packages/backend-policy/capabilities.mjs';

const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

let redis: Redis | null=null;
function connection():Redis|null {
  if (!featureCapabilities().liveLocationRedisEnabled || !process.env.REDIS_URL) return null;
  redis??=new Redis(process.env.REDIS_URL,{enableOfflineQueue:false,maxRetriesPerRequest:1,commandTimeout:1500});
  return redis;
}
/** A null set selects bounded fresh PostGIS candidates. An empty set means no Redis candidates. */
export async function dispatchLocations(client:pg.PoolClient,requestId:string,radius:number):Promise<Record<string,unknown>[]|null> {
  const features=featureCapabilities();
  if (!features.liveLocationRedisEnabled) return null;
  const result=await client.query(`SELECT ST_Y(location::geometry) AS latitude,
    ST_X(location::geometry) AS longitude,search_max_location_seconds,search_max_accuracy_meters
    FROM care_requests WHERE id=$1`,[requestId]);
  const request=result.rows[0];
  if (!request) return [];

  const cache=connection();
  let ids:string[]=[];
  try {
    if (!cache) throw new Error('LIVE_LOCATION_REDIS_NOT_CONFIGURED');
    ids=(await cache.call('GEOSEARCH','live:geo:nurses','FROMLONLAT',request.longitude,request.latitude,
      'BYRADIUS',radius,'m','ASC') as string[]).filter(id=>uuid.test(id));
  } catch (error) {
    if (!features.locationPostgresFallbackEnabled) throw error;
  }
  if (features.locationPostgresFallbackEnabled) {
    // The committed point may be newer than the geographic checkpoint or missing from GEO.
    const committed=await client.query<{nurse_id:string}>(`
      SELECT l.nurse_id FROM nurse_locations l JOIN care_requests r ON r.id=$1
      WHERE l.accepted_location_source='GPS' AND l.accepted_received_at IS NOT NULL
        AND least(l.accepted_captured_at,l.accepted_received_at)>=statement_timestamp()
          -coalesce(r.search_max_location_seconds,120)*interval '1 second'
        AND ST_DWithin(ST_SetSRID(ST_MakePoint(l.accepted_longitude,l.accepted_latitude),4326)::geography,r.location,$2)
      UNION ALL
      SELECT l.nurse_id FROM nurse_locations l JOIN care_requests r ON r.id=$1
      WHERE l.accepted_session_id IS NULL AND l.location_source='GPS'
        AND ST_DWithin(l.location,r.location,$2)
        AND least(l.captured_at,l.received_at)>=statement_timestamp()
          -coalesce(r.search_max_location_seconds,120)*interval '1 second'`,[requestId,radius]);
    ids.push(...committed.rows.map(row=>row.nurse_id));
  }
  const locations=await readLiveLocations({nurseIds:ids,redis:cache,db:client,redisEnabled:true,
    allowPostgresFallback:features.locationPostgresFallbackEnabled});
  const candidates:Record<string,unknown>[]=[];
  const now=Date.now();
  for (const [nurseId,location] of locations) {
    if (location.locationSource==='GPS' && validLocation(location,Number(request.search_max_location_seconds??120),
      Number(request.search_max_accuracy_meters??100),now)) {
      // The SQL eligibility function rechecks session ownership and range.
      candidates.push({nurseId,...locationPolicyPayload(location)});
    }
  }
  return candidates;
}
export async function closeLocationReader():Promise<void> { await redis?.quit();redis=null; }
