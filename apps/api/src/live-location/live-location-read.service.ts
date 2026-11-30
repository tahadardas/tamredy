import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { DbService } from '../db/db.service.js';
import { decodeRedisLocation, readLiveLocation, validLocation } from '../../../../packages/backend-policy/live-location.mjs';
import { GeoIndexService } from './geo-index.service.js';

const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface LiveLocationSnapshot {
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  recordedAt: Date;
  capturedAt: Date;
  sequenceNumber: number | null;
  source: 'redis' | 'postgres';
  locationSource?: string | null;
  sessionId: string | null;
}

export function haversineDistanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const radians = (value: number) => (value * Math.PI) / 180;
  const dLat = radians(lat2 - lat1);
  const dLon = radians(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * BUG-033 / BUG-037: Canonical Redis-first live location reader with PostGIS fallback.
 * Prevents stale 30s PostgreSQL checkpoints from masking fresher Redis coordinates
 * during tracking, readiness checks, ETA estimation, and arrival geofence verification.
 */
@Injectable()
export class LiveLocationReadService {
  constructor(
    private readonly db: DbService,
    private readonly geo: GeoIndexService,
  ) {}

  async readForEligibility(nurseId:string,client?:PoolClient):Promise<LiveLocationSnapshot|null> {
    try {
      const location=await readLiveLocation({nurseId,redis:this.geo.connection,db:client??this.db,
        redisEnabled:this.geo.active,allowPostgresFallback:process.env.LOCATION_POSTGRES_FALLBACK_ENABLED==='true'});
      return location?.sessionId && uuid.test(location.sessionId) ? location : null;
    } catch {
      throw new ServiceUnavailableException({code:'LIVE_LOCATION_UNAVAILABLE'});
    }
  }

  async getNurseLocation(nurseId: string, client?: PoolClient, expectedSessionId?: string): Promise<LiveLocationSnapshot | null> {
    try {
      const location = await this.readForEligibility(nurseId,client);
      if (!location?.sessionId || (expectedSessionId && location.sessionId !== expectedSessionId)) return null;
      const sql=`SELECT 1 FROM device_sessions ds JOIN nurses n ON n.user_id=ds.user_id
        WHERE n.id=$1 AND ds.id=$2 AND ds.revoked_at IS NULL`;
      const params=[nurseId,location.sessionId];
      const validSession=client ? await client.query(sql,params) : await this.db.query(sql,params);
      return validSession.rowCount ? location : null;
    } catch {
      throw new ServiceUnavailableException({code:'LIVE_LOCATION_UNAVAILABLE'});
    }
  }

  async getNurseLocations(nurseIds: string[]): Promise<Map<string,LiveLocationSnapshot>> {
    const ids=[...new Set(nurseIds)];
    const locations=new Map<string,LiveLocationSnapshot>();
    if (!ids.length) return locations;
    if (this.geo.active) {
      try {
        if (!this.geo.connection) throw new Error('LIVE_LOCATION_REDIS_NOT_CONFIGURED');
        for (let offset=0;offset<ids.length;offset+=128) {
          const batch=ids.slice(offset,offset+128);
          const pipeline=this.geo.connection.pipeline();
          batch.forEach(id=>pipeline.hgetall(`live:location:${id}`));
          const replies=await pipeline.exec();
          if (!replies || replies.length!==batch.length) throw new Error('LIVE_LOCATION_REDIS_INCOMPLETE');
          replies.forEach(([error,hash],index)=>{
            if (error) throw error;
            const location=decodeRedisLocation((hash??{}) as Record<string,string>);
            if (location && location.sessionId && uuid.test(location.sessionId)) locations.set(batch[index]!,location);
          });
        }
        if (!locations.size) return locations;
        const entries=[...locations];
        const sessions=await this.db.query(`SELECT n.id FROM unnest($1::uuid[],$2::uuid[]) AS requested(nurse_id,session_id)
          JOIN nurses n ON n.id=requested.nurse_id JOIN device_sessions ds ON ds.user_id=n.user_id
          AND ds.id=requested.session_id AND ds.revoked_at IS NULL`,
        [entries.map(([id])=>id),entries.map(([,location])=>location.sessionId)]);
        const valid=new Set(sessions.rows.map(row=>row.id));
        for (const id of locations.keys()) if (!valid.has(id)) locations.delete(id);
        return locations;
      } catch {
        if (process.env.LOCATION_POSTGRES_FALLBACK_ENABLED!=='true') {
          throw new ServiceUnavailableException({code:'LIVE_LOCATION_UNAVAILABLE'});
        }
        locations.clear();
      }
    }
    const rows=await this.db.query(`SELECT l.nurse_id,ST_Y(l.location::geometry) AS lat,ST_X(l.location::geometry) AS lng,
      l.accuracy_m,l.recorded_at,l.captured_at,l.received_at,l.sequence_number,l.session_id,l.location_source
      FROM nurse_locations l JOIN nurses n ON n.id=l.nurse_id JOIN device_sessions ds ON ds.id=l.session_id
      AND ds.user_id=n.user_id AND ds.revoked_at IS NULL WHERE l.nurse_id=ANY($1::uuid[])`,[ids]);
    for (const row of rows.rows) locations.set(row.nurse_id,{
      latitude:Number(row.lat),longitude:Number(row.lng),accuracyMeters:row.accuracy_m==null?NaN:Number(row.accuracy_m),
      capturedAt:new Date(row.captured_at??row.recorded_at),recordedAt:new Date(row.received_at??row.recorded_at),
      sequenceNumber:row.sequence_number,sessionId:row.session_id,source:'postgres',locationSource:row.location_source,
    });
    return locations;
  }
}

export function patientTrackingLocation(location:LiveLocationSnapshot|null|undefined,maxAge:number,maxAccuracy:number) {
  const fresh=!!location && validLocation(location,maxAge,maxAccuracy);
  const captured=fresh?location.capturedAt:null;
  const received=fresh?location.recordedAt:null;
  const accuracy=fresh?location.accuracyMeters:null;
  const source=fresh?location.source:null;
  const session=fresh?location.sessionId:null;
  const freshness=fresh?'fresh':location?'stale':'unavailable';
  return { nurse_lat:fresh?location.latitude:null,nurse_lng:fresh?location.longitude:null,
    location_at:received,location_captured_at:captured,location_received_at:received,location_accuracy_m:accuracy,
    location_freshness:freshness,location_source:source,location_session_id:session,
    locationCapturedAt:captured,locationReceivedAt:received,locationAccuracy:accuracy,locationFreshness:freshness,
    locationSource:source,locationSessionId:session };
}
