import { gpsDigest } from '../../../../packages/backend-policy/location-checkpoint.mjs';
import { ConflictException, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { RateLimitPolicyService } from '../rate-limit/rate-limit-policy.service.js';
import type { LiveLocationUpdateDto } from './location-update.dto.js';
import { GeoIndexService } from './geo-index.service.js';
import { LocationPersistenceService } from './location-persistence.service.js';
import { LocationValidator } from './location-validator.js';
import { TrackingAuthorizationService } from './tracking-authorization.service.js';
import { OperationalMetricsService } from '../observability/operational-metrics.service.js';

export interface LocationIngestionResult {
  accepted: true;
  checkpointStatus:'NOT_REQUIRED'|'PERSISTED'|'DEFERRED';
  replayed:boolean;
  receivedAt: string;
  sequenceNumber: number;
  tracking: {
    requestId: string;
    assignmentId: string;
    patientUserId: string;
  } | null;
}

@Injectable()
export class LiveLocationService {
  constructor(
    private readonly geo: GeoIndexService,
    private readonly persistence: LocationPersistenceService,
    private readonly validator: LocationValidator,
    private readonly trackingAuthorization: TrackingAuthorizationService,
    private readonly metrics: OperationalMetricsService,
    @Optional() private readonly rateLimit?: RateLimitPolicyService,
  ) {}

  async ingest(userId: string, deviceSessionId: string | undefined, dto: LiveLocationUpdateDto): Promise<LocationIngestionResult> {
    if (!deviceSessionId) throw new ConflictException({ code: 'DEVICE_SESSION_REQUIRED' });
    await this.rateLimit?.enforce('LOCATION_UPDATE',userId);
    const context = await this.persistence.context(userId);
    let previous = null;
    try {
      previous = await this.geo.current(context.nurseId);
    } catch {
      previous = null;
    }
    previous ??= await this.persistence.current(context.nurseId);
    const sameSequence=previous?.sessionId===dto.sessionId && previous.sequenceNumber===dto.sequenceNumber;
    const capturedAt=this.validator.validate(dto,deviceSessionId,sameSequence?null:previous);
    const replay=(at:Date,checkpointStatus:LocationIngestionResult['checkpointStatus']):LocationIngestionResult=>({
      accepted:true,receivedAt:at.toISOString(),sequenceNumber:dto.sequenceNumber,checkpointStatus,replayed:true,tracking:null,
    });
    if (sameSequence && !this.geo.active) {
      if (previous?.payloadDigest===gpsDigest(dto,capturedAt) && previous.receivedAt) return replay(previous.receivedAt,'PERSISTED');
      throw new ConflictException({code:'LOCATION_OUT_OF_ORDER'});
    }

    const receivedAt=new Date();
    let result:Awaited<ReturnType<GeoIndexService['update']>>|undefined;
    if (this.geo.active) {
      try { result=await this.geo.update(context.nurseId,dto,capturedAt,receivedAt); }
      catch (error) {
        if (process.env.LOCATION_POSTGRES_FALLBACK_ENABLED!=='true') {
          throw new ServiceUnavailableException({code:'LIVE_LOCATION_UNAVAILABLE'});
        }
      }
      if (result?.code===2) return replay(result.receivedAt,'NOT_REQUIRED');
      if (result?.code===0) throw new ConflictException({code:'LOCATION_OUT_OF_ORDER'});
    }

    let checkpointStatus:LocationIngestionResult['checkpointStatus']='NOT_REQUIRED';
    let shouldPersist=!result;
    if (result) {
      try {
        shouldPersist=result.code===3 || await this.geo.claimPersistenceWindow(context.nurseId);
      } catch {
        checkpointStatus='DEFERRED';
        this.metrics.increment('location_checkpoint_claim_failed_total');
      }
    }
    if (shouldPersist) {
      try {
        const persisted=await this.persistence.persist(context.nurseId,dto,capturedAt,receivedAt);
        if (persisted) {
          checkpointStatus='PERSISTED';
          if (result?.code===1) await this.geo.acknowledgePersistence(context.nurseId,result.pending);
        } else if (!result) {
          const latest=await this.persistence.current(context.nurseId);
          if (latest?.payloadDigest===gpsDigest(dto,capturedAt) && latest.receivedAt) return replay(latest.receivedAt,'PERSISTED');
          throw new ConflictException({code:'LOCATION_OUT_OF_ORDER'});
        }
      } catch (error) {
        if (!result) throw error;
        if (checkpointStatus!=='PERSISTED') checkpointStatus='DEFERRED';
        this.metrics.increment('location_checkpoint_persist_failed_total');
      }
    }
    const tracking = context.hasPatientTracking || dto.assignmentId
      ? await this.trackingAuthorization.recipient(context.nurseId,{...dto,capturedAt,recordedAt:receivedAt},dto.assignmentId)
        .catch(()=>{this.metrics.increment('private_event_delivery_failures_total');return null;})
      : null;
    this.metrics.increment('location_updates_total');
    return {
      accepted: true,
      receivedAt: receivedAt.toISOString(),
      sequenceNumber: dto.sequenceNumber,
      checkpointStatus,replayed:false,tracking,
    };
  }
}

