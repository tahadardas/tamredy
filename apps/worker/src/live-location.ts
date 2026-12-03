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
  try {
    const cache=connection();
    if (!cache) throw new Error('LIVE_LOCATION_REDIS_NOT_CONFIGURED');
    const result=await client.query(`SELECT ST_Y(location::geometry) AS latitude,
      ST_X(location::geometry) AS longitude,search_max_location_seconds,search_max_accuracy_meters
      FROM care_requests WHERE id=$1`,[requestId]);
    const request=result.rows[0];
    if (!request) return [];
    const ids=await cache.call('GEOSEARCH','live:geo:nurses','FROMLONLAT',request.longitude,request.latitude,
      'BYRADIUS',radius,'m','ASC') as string[];
    const candidates:Record<string,unknown>[]=[];
    const nurseIds=ids.filter(id=>uuid.test(id));
    if (features.locationPostgresFallbackEnabled) {
      // A nurse may have entered the radius while Redis was unavailable.
      const pending=await client.query<{nurse_id:string}>(`SELECT l.nurse_id FROM nurse_locations l
        JOIN care_requests r ON r.id=$1
        WHERE l.reconciliation_required AND l.location_source='GPS'
          AND ST_DWithin(l.location,r.location,$2)
          AND least(l.captured_at,l.received_at)>=statement_timestamp()
            -coalesce(r.search_max_location_seconds,120)*interval '1 second'`,[requestId,radius]);
      nurseIds.push(...pending.rows.map(row=>row.nurse_id));
    }
    const locations=await readLiveLocations({nurseIds,redis:cache,db:client,redisEnabled:true,
      allowPostgresFallback:features.locationPostgresFallbackEnabled,requireRedisConnection:true});
    const now=Date.now();
    for (const [nurseId,location] of locations) {
      if (location.locationSource==='GPS' && validLocation(location, Number(request.search_max_location_seconds ?? 120),
        Number(request.search_max_accuracy_meters ?? 100), now)) {
        // The SQL eligibility function rechecks session ownership/revocation and range.
        candidates.push({nurseId,...locationPolicyPayload(location)});
      }
    }
    return candidates;
  } catch(error) {
    if (features.locationPostgresFallbackEnabled) return null;
    throw error;
  }
}
export async function closeLocationReader():Promise<void> { await redis?.quit();redis=null; }
