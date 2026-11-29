import type { PoolClient } from 'pg';
import type { LiveLocationSnapshot } from '../live-location/live-location-read.service.js';

const roadFactor = 1.3;

export async function snapshotTravelDistance(client:PoolClient, requestId:string,
  location:LiveLocationSnapshot, pricingPolicyVersion:number):Promise<void> {
  await client.query(`WITH distance AS (
    SELECT round(ST_Distance(location,ST_SetSRID(ST_MakePoint($2::float8,$3::float8),4326)::geography)*$4::float8)::int AS meters
    FROM care_requests WHERE id=$1
  ) UPDATE care_requests r SET travel_distance_m=d.meters,
    travel_distance_snapshot=jsonb_build_object('distanceMeters',d.meters,'calculationMethod','GEODESIC_ROAD_FACTOR',
      'roadFactor',$4::float8,'locationCapturedAt',$5::timestamptz,'calculatedAt',statement_timestamp(),
      'locationSource',$6::text,'pricingPolicyVersion',$7::int)
    FROM distance d WHERE r.id=$1 AND r.travel_distance_snapshot IS NULL AND r.travel_distance_m IS NULL`,
  [requestId,location.longitude,location.latitude,roadFactor,location.capturedAt.toISOString(),location.source,pricingPolicyVersion]);
}
