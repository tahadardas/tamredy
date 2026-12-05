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
export interface LocationContext {
  requestId: string; latitude: number; longitude: number; radiusMeters: number;
  searchGeneration: string | null; maxLocationAgeSeconds: number; maxLocationAccuracyMeters: number;
}

/** Builds the context from request columns the caller already holds under its request lock. */
export function locationContext(requestId:string,radiusMeters:number,row:Record<string,unknown>):LocationContext {
  return {requestId,radiusMeters,latitude:Number(row.latitude),longitude:Number(row.longitude),
    searchGeneration:row.search_generation==null?null:String(row.search_generation),
    maxLocationAgeSeconds:Number(row.search_max_location_seconds??120),
    maxLocationAccuracyMeters:Number(row.search_max_accuracy_meters??100)};
}
export const locationContextColumns=(alias:string)=>`ST_Y(${alias}.location::geometry) AS latitude,
  ST_X(${alias}.location::geometry) AS longitude,${alias}.search_started_at::text AS search_generation,
  ${alias}.search_max_location_seconds,${alias}.search_max_accuracy_meters`;

async function loadLocationContext(client:pg.PoolClient,requestId:string,radius:number):Promise<LocationContext|null> {
  const row=(await client.query(`SELECT ${locationContextColumns('r')} FROM care_requests r WHERE r.id=$1`,[requestId])).rows[0];
  return row ? locationContext(requestId,radius,row) : null;
}

/** A null set selects bounded fresh PostGIS candidates. An empty set means no Redis candidates. */
export async function dispatchLocations(client:pg.PoolClient,requestId:string,radius:number,
  loaded?:LocationContext):Promise<Record<string,unknown>[]|null> {
  const features=featureCapabilities();
  if (!features.liveLocationRedisEnabled) return null;
  const request=loaded ?? await loadLocationContext(client,requestId,radius);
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
      SELECT l.nurse_id FROM nurse_locations l
      WHERE l.accepted_location_source='GPS' AND l.accepted_received_at IS NOT NULL
        AND least(l.accepted_captured_at,l.accepted_received_at)>=statement_timestamp()
          -$4::integer*interval '1 second'
        AND ST_DWithin(ST_SetSRID(ST_MakePoint(l.accepted_longitude,l.accepted_latitude),4326)::geography,
          ST_SetSRID(ST_MakePoint($1,$2),4326)::geography,$3)
      UNION ALL
      SELECT l.nurse_id FROM nurse_locations l
      WHERE l.accepted_session_id IS NULL AND l.location_source='GPS'
        AND ST_DWithin(l.location,ST_SetSRID(ST_MakePoint($1,$2),4326)::geography,$3)
        AND least(l.captured_at,l.received_at)>=statement_timestamp()
          -$4::integer*interval '1 second'`,
      [request.longitude,request.latitude,radius,request.maxLocationAgeSeconds]);
    ids.push(...committed.rows.map(row=>row.nurse_id));
  }
  const locations=await readLiveLocations({nurseIds:ids,redis:cache,db:client,redisEnabled:true,
    allowPostgresFallback:features.locationPostgresFallbackEnabled});
  const candidates:Record<string,unknown>[]=[];
  const now=Date.now();
  for (const [nurseId,location] of locations) {
    if (location.locationSource==='GPS' && validLocation(location,request.maxLocationAgeSeconds,
      request.maxLocationAccuracyMeters,now)) {
      // The SQL eligibility function rechecks session ownership and range.
      candidates.push({nurseId,...locationPolicyPayload(location)});
    }
  }
  return candidates;
}
/** Connect before the first dispatch, so startup does not race a socket that cannot queue commands. */
export async function warmLocationReader(timeoutMs=3000):Promise<void> {
  const cache=connection();
  if (cache) await whenReady(cache,timeoutMs);
}
export function whenReady(client:Redis,timeoutMs:number):Promise<void> {
  if (client.status==='ready') return Promise.resolve();
  return new Promise(resolve=>{
    const done=()=>{clearTimeout(timer);client.off('ready',done);resolve();};
    const timer=setTimeout(done,timeoutMs);
    client.once('ready',done);
  });
}
export async function closeLocationReader():Promise<void> { await redis?.quit();redis=null; }
