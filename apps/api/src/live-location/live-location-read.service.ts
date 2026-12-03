import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { DbService } from '../db/db.service.js';
import { readLiveLocation, readLiveLocations, validLocation } from '../../../../packages/backend-policy/live-location.mjs';
import { GeoIndexService } from './geo-index.service.js';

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
 * Canonical Redis/PostGIS reader for tracking, readiness, ETA and arrival,
 * with durable recovery and device-session authorization shared with dispatch.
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
      return location;
    } catch {
      throw new ServiceUnavailableException({code:'LIVE_LOCATION_UNAVAILABLE'});
    }
  }

  async getNurseLocation(nurseId: string, client?: PoolClient, expectedSessionId?: string): Promise<LiveLocationSnapshot | null> {
    const location=await this.readForEligibility(nurseId,client);
    return location?.sessionId && (!expectedSessionId || location.sessionId===expectedSessionId) ? location : null;
  }

  async getNurseLocations(nurseIds: string[]): Promise<Map<string,LiveLocationSnapshot>> {
    try {
      return await readLiveLocations({nurseIds,redis:this.geo.connection,db:this.db,
        redisEnabled:this.geo.active,allowPostgresFallback:process.env.LOCATION_POSTGRES_FALLBACK_ENABLED==='true'});
    } catch {
      throw new ServiceUnavailableException({code:'LIVE_LOCATION_UNAVAILABLE'});
    }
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
