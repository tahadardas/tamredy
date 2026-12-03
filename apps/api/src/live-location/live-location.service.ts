import { isNewerLocation, sameLocationIdentity } from '../../../../packages/backend-policy/live-location.mjs';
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
  checkpointStatus:'NOT_REQUIRED'|'PERSISTED'|'DEFERRED'|'DEGRADED';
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
    const fallbackEnabled=process.env.LOCATION_POSTGRES_FALLBACK_ENABLED==='true';
    const accepted=await this.persistence.withAuthority(context.nurseId,deviceSessionId,async client=>{
      let cached=null;
      let cacheAvailable=this.geo.active;
      try {
        if (cacheAvailable) cached=await this.geo.current(context.nurseId);
      } catch {
        if (!fallbackEnabled) throw new ServiceUnavailableException({code:'LIVE_LOCATION_UNAVAILABLE'});
        cacheAvailable=false;
      }
      const durable=await this.persistence.current(context.nurseId,client);
      const acceptedPoint=durable?.lastAccepted??null;
      const uncommittedDigest=cached?.ingestionVersion==='2' && !sameLocationIdentity(cached,acceptedPoint)
        ? cached.payloadDigest : undefined;
      if (uncommittedDigest) cached=null;
      if (durable?.reconciliationRequired && this.geo.active) {
        if (!fallbackEnabled) throw new ServiceUnavailableException({code:'LIVE_LOCATION_UNAVAILABLE'});
        cacheAvailable=false;
      }
      const known=!cacheAvailable || isNewerLocation(durable,cached) ? durable : cached;
      const previous=isNewerLocation(acceptedPoint,known) ? acceptedPoint : known;
      const sameSequence=previous?.sessionId===dto.sessionId && previous.sequenceNumber===dto.sequenceNumber;
      const capturedAt=this.validator.validate(dto,deviceSessionId,sameSequence?null:previous);
      const replay=(receivedAt:Date,checkpointStatus:LocationIngestionResult['checkpointStatus'])=>
        ({receivedAt,capturedAt,checkpointStatus,replayed:true});
      let originalReceivedAt:Date|undefined;
      if (sameSequence) {
        if (previous?.payloadDigest!==gpsDigest(dto,capturedAt) || !previous.receivedAt) {
          throw new ConflictException({code:'LOCATION_OUT_OF_ORDER'});
        }
        if (previous===durable) return replay(previous.receivedAt,'PERSISTED');
        originalReceivedAt=previous.receivedAt;
        // A replay of an accepted identity can restore its exact, validated payload if Redis lost it.
      }

      const receivedAt=originalReceivedAt??new Date();
      let cacheResult:Awaited<ReturnType<GeoIndexService['update']>>|undefined;
      if (cacheAvailable) {
        try {
          cacheResult=await this.geo.update(context.nurseId,dto,capturedAt,receivedAt,uncommittedDigest);
        } catch {
          if (!fallbackEnabled) throw new ServiceUnavailableException({code:'LIVE_LOCATION_UNAVAILABLE'});
        }
      }
      if (cacheResult?.code===2) {
        return replay(cacheResult.receivedAt,cacheResult.checkpointQueued?'DEFERRED':'NOT_REQUIRED');
      }
      if (cacheResult?.code===0) throw new ConflictException({code:'LOCATION_OUT_OF_ORDER'});
      if (cacheResult?.code===3) {
        this.metrics.increment('location_checkpoint_queue_full_total');
        if (!fallbackEnabled) throw new ServiceUnavailableException({code:'LOCATION_CHECKPOINT_CAPACITY_EXCEEDED'});
      }
      if (!cacheResult || cacheResult.code===3) {
        // A healthy Redis write is never possible while a durable fallback awaits reconciliation.
        if (this.geo.active && !fallbackEnabled) throw new ServiceUnavailableException({code:'LIVE_LOCATION_UNAVAILABLE'});
        const persisted=await this.persistence.persist(context.nurseId,dto,capturedAt,receivedAt,client,true)
          .catch(()=>{throw new ServiceUnavailableException({code:'LIVE_LOCATION_UNAVAILABLE'});});
        if (!persisted) throw new ConflictException({code:'LOCATION_OUT_OF_ORDER'});
        await this.persistence.recordAccepted(context.nurseId,dto,capturedAt,receivedAt,client);
        return {receivedAt,capturedAt,checkpointStatus:'PERSISTED' as const,replayed:!!originalReceivedAt};
      }

      if (!durable) {
        const persisted=await this.persistence.persist(context.nurseId,dto,capturedAt,receivedAt,client,false);
        if (!persisted) throw new ServiceUnavailableException({code:'LIVE_LOCATION_UNAVAILABLE'});
        await this.persistence.recordAccepted(context.nurseId,dto,capturedAt,receivedAt,client);
        return {receivedAt,capturedAt,checkpointStatus:'PERSISTED' as const,replayed:!!originalReceivedAt,ack:cacheResult.pending};
      }
      await this.persistence.recordAccepted(context.nurseId,dto,capturedAt,receivedAt,client);
      let persistImmediately=false;
      try {
        persistImmediately=await this.geo.claimPersistenceWindow(context.nurseId);
      } catch {
        this.metrics.increment('location_checkpoint_claim_failed_total');
      }
      if (persistImmediately) {
        await client.query('SAVEPOINT location_checkpoint');
        try {
          const persisted=await this.persistence.persist(context.nurseId,dto,capturedAt,receivedAt,client,false);
          await client.query('RELEASE SAVEPOINT location_checkpoint');
          if (persisted) {
            return {receivedAt,capturedAt,checkpointStatus:'PERSISTED' as const,replayed:!!originalReceivedAt,ack:cacheResult.pending};
          }
        } catch {
          await client.query('ROLLBACK TO SAVEPOINT location_checkpoint');
          await client.query('RELEASE SAVEPOINT location_checkpoint');
          this.metrics.increment('location_checkpoint_persist_failed_total');
        }
      }
      return {receivedAt,capturedAt,checkpointStatus:'DEFERRED' as const,replayed:!!originalReceivedAt};
    });
    const {receivedAt,capturedAt,checkpointStatus,replayed}=accepted;
    if ('ack' in accepted && accepted.ack) {
      // Removing work from Redis before PostgreSQL commits can lose an accepted point.
      await this.geo.acknowledgePersistence(context.nurseId,accepted.ack)
        .catch(()=>this.metrics.increment('location_checkpoint_claim_failed_total'));
    }
    if (replayed) return {
      accepted:true,receivedAt:receivedAt.toISOString(),sequenceNumber:dto.sequenceNumber,checkpointStatus,replayed,tracking:null,
    };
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

