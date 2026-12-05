import type { PoolClient } from 'pg';
import type { LiveLocationSnapshot } from '../live-location/live-location-read.service.js';

const roadFactor = 1.3;

export async function snapshotTravelDistance(client:PoolClient, requestId:string,
  location:LiveLocationSnapshot, pricingPolicyVersion:number, assignmentId:string):Promise<void> {
  await client.query(`WITH distance AS (
    SELECT round(ST_Distance(location,ST_SetSRID(ST_MakePoint($2::float8,$3::float8),4326)::geography)*$4::float8)::int AS meters
    FROM care_requests WHERE id=$1
  ), stored AS (
    INSERT INTO assignment_travel_distances(assignment_id,distance_m,snapshot)
    SELECT $8,d.meters,jsonb_build_object('assignmentId',$8::uuid,'distanceMeters',d.meters,
      'calculationMethod','GEODESIC_ROAD_FACTOR','roadFactor',$4::float8,'locationCapturedAt',$5::timestamptz,
      'calculatedAt',statement_timestamp(),'locationSource',$6::text,'pricingPolicyVersion',$7::int)
    FROM distance d JOIN request_assignments a ON a.id=$8 AND a.request_id=$1
    WHERE NOT EXISTS (SELECT 1 FROM invoices i WHERE i.request_id=$1)
    ON CONFLICT (assignment_id) DO NOTHING RETURNING distance_m,snapshot
  ) UPDATE care_requests r SET travel_distance_m=s.distance_m,travel_distance_snapshot=s.snapshot
  FROM stored s WHERE r.id=$1`,
  [requestId,location.longitude,location.latitude,roadFactor,location.capturedAt.toISOString(),location.source,
    pricingPolicyVersion,assignmentId]);
}

/** Records server-derived departure distance without changing the pricing snapshot. */
export async function recordDepartureTravelEvidence(client: PoolClient, input: {
  requestId: string; assignmentId: string; nurseUserId: string; location: LiveLocationSnapshot;
}) {
  const {requestId,assignmentId,nurseUserId,location}=input;
  await client.query(`INSERT INTO request_events(request_id,actor_user_id,event_type,payload)
    SELECT r.id,$3,'billing.travel_departure_evidence_recorded',
      jsonb_build_object('assignmentId',a.id,'distanceMeters',
        round(ST_Distance(r.location,ST_SetSRID(ST_MakePoint($4::float8,$5::float8),4326)::geography)*$6::float8)::int,
        'calculationMethod','GEODESIC_ROAD_FACTOR','roadFactor',$6::float8,
        'locationCapturedAt',$7::timestamptz)
    FROM care_requests r JOIN request_assignments a ON a.request_id=r.id AND a.id=$2
    JOIN nurses n ON n.id=a.nurse_id AND n.user_id=$3 WHERE r.id=$1 AND a.status='ACTIVE'`,
  [requestId,assignmentId,nurseUserId,location.longitude,location.latitude,roadFactor,location.capturedAt.toISOString()]);
}
