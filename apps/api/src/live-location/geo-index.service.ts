import { acknowledgeCheckpoint, checkpointKey, checkpointQueue, checkpointMissingCounter, gpsDigest } from '../../../../packages/backend-policy/location-checkpoint.mjs';
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Redis } from 'ioredis';
import type { LiveLocationUpdateDto } from './location-update.dto.js';
import { decodeRedisLocation, liveLocationTtlMs } from '../../../../packages/backend-policy/live-location.mjs';
import type { PreviousLocation } from './location-validator.js';

export interface RedisDetailedLocation {
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  recordedAt: Date;
  capturedAt: Date;
  sequenceNumber: number;
  source: 'redis';
  sessionId: string | null;
}

const UPDATE_SCRIPT = `
local hash = KEYS[1]
local geo = KEYS[2]
local expiry = KEYS[3]
local previousSession = redis.call('HGET', hash, 'sessionId')
local previousSequence = tonumber(redis.call('HGET', hash, 'sequenceNumber') or '-1')
local previousCaptured = tonumber(redis.call('HGET', hash, 'capturedAtEpochMs') or '-1')
if ARGV[17]~='' and redis.call('HGET',hash,'ingestionVersion')=='2'
   and redis.call('HGET',hash,'payloadDigest')==ARGV[17] then
  previousSession=nil
  previousSequence=-1
  previousCaptured=-1
end
local incomingSequence = tonumber(ARGV[4])
local incomingCaptured = tonumber(ARGV[3])
if previousSession==ARGV[5] and previousSequence==incomingSequence then
  if redis.call('HGET',hash,'payloadDigest')==ARGV[15] then
    local pending = redis.call('EXISTS', KEYS[4])
    if pending == 1 then redis.call('PERSIST', KEYS[4]) end
    return {2,redis.call('HGET',hash,'receivedAtEpochMs'),pending}
  end
  return {0,0}
end
if (previousSession == ARGV[5] and previousSequence > incomingSequence) or previousCaptured >= incomingCaptured then return {0,0} end
local alreadyQueued = redis.call('ZSCORE',KEYS[5],ARGV[13])
if not alreadyQueued and redis.call('ZCARD',KEYS[5])>=10000 then return {3,0} end
local expired = redis.call('ZRANGEBYSCORE', expiry, '-inf', ARGV[7], 'LIMIT', 0, 100)
for _, member in ipairs(expired) do
  redis.call('ZREM', expiry, member)
  redis.call('ZREM', geo, member)
end
if math.abs(tonumber(ARGV[2]))<=85.05112878 then
  redis.call('GEOADD', geo, ARGV[2], ARGV[1], ARGV[13])
else
  redis.call('ZREM', geo, ARGV[13])
end
redis.call('HSET', hash,
  'latitude', ARGV[1], 'longitude', ARGV[2], 'capturedAtEpochMs', ARGV[3],
  'sequenceNumber', ARGV[4], 'sessionId', ARGV[5], 'accuracyMeters', ARGV[6],
  'receivedAtEpochMs', ARGV[7], 'locationSource', ARGV[8],
  'speedMetersPerSecond', ARGV[9], 'heading', ARGV[10], 'assignmentId', ARGV[11],
  'payloadDigest', ARGV[15], 'ingestionVersion', '2')
redis.call('PEXPIRE', hash, ARGV[12])
redis.call('ZADD', expiry, ARGV[14], ARGV[13])
redis.call('SET',KEYS[4],ARGV[16])
redis.call('ZADD',KEYS[5],'NX',tonumber(ARGV[7])+30000,ARGV[13])
return {1,ARGV[7],1}`;

@Injectable()
export class GeoIndexService implements OnModuleDestroy {
  private readonly redis: Redis | null;
  private readonly enabled = process.env.LIVE_LOCATION_REDIS_ENABLED === 'true';
  private readonly ttlMs = liveLocationTtlMs();

  constructor() {
    this.redis = this.enabled && process.env.REDIS_URL
      ? new Redis(process.env.REDIS_URL, {
          enableOfflineQueue: false,
          maxRetriesPerRequest: 1,
          commandTimeout: 250,
        })
      : null;
  }

  get active(): boolean { return this.enabled; }
  get connection(): Redis | null { return this.redis; }

  async assertReady(): Promise<void> {
    if (!this.redis) return;
    try {
      await this.redis.ping();
    } catch (error) {
      if (process.env.LOCATION_POSTGRES_FALLBACK_ENABLED === 'false') throw error;
    }
  }

  async healthStatus(): Promise<{ enabled: boolean; connected: boolean }> {
    if (!this.redis) return { enabled: this.enabled, connected: false };
    try {
      await this.redis.ping();
      return { enabled: true, connected: true };
    } catch {
      return { enabled: true, connected: false };
    }
  }

  async current(nurseId: string): Promise<PreviousLocation | null> {
    if (!this.redis) return null;
    const value = await this.redis.hgetall(`live:location:${nurseId}`);
    if (!value.capturedAtEpochMs || !value.latitude || !value.longitude ||
        !value.sequenceNumber || !value.sessionId) return null;
    return {
      latitude: Number(value.latitude),
      longitude: Number(value.longitude),
      capturedAt: new Date(Number(value.capturedAtEpochMs)),
      sequenceNumber: Number(value.sequenceNumber),
      sessionId: value.sessionId,
      receivedAt: new Date(Number(value.receivedAtEpochMs)),
      payloadDigest: value.payloadDigest,
      ingestionVersion: value.ingestionVersion,
    };
  }

  async currentDetailed(nurseId: string): Promise<RedisDetailedLocation | null> {
    if (!this.redis) return null;
    const value = await this.redis.hgetall(`live:location:${nurseId}`);
    return decodeRedisLocation(value) as RedisDetailedLocation | null;
  }

  async update(nurseId: string, dto: LiveLocationUpdateDto, capturedAt: Date, receivedAt: Date,discardUncommittedDigest=''): Promise<{
    code:number;receivedAt:Date;pending:string;checkpointQueued:boolean;
  }> {
    if (!this.redis) {
      if (this.enabled) throw new Error('LIVE_LOCATION_REDIS_NOT_CONFIGURED');
      return {code:0,receivedAt,pending:'',checkpointQueued:false};
    }
    const expiresAt=receivedAt.getTime()+this.ttlMs;
    const remainingTtl=expiresAt-Date.now();
    if (remainingTtl<=0) throw new Error('LIVE_LOCATION_CACHE_WINDOW_EXPIRED');
    const pending=JSON.stringify({dto,capturedAt,receivedAt,requiresCommittedIdentity:true});
    const result = await this.redis.eval(
      UPDATE_SCRIPT,
      5,
      `live:location:${nurseId}`,
      'live:geo:nurses',
      'live:geo:expiry',checkpointKey(nurseId),checkpointQueue,
      dto.latitude,
      dto.longitude,
      capturedAt.getTime(),
      dto.sequenceNumber,
      dto.sessionId,
      dto.accuracyMeters,
      receivedAt.getTime(),
      dto.locationSource,
      dto.speedMetersPerSecond ?? '',
      dto.heading ?? '',
      dto.assignmentId ?? '',
      remainingTtl,
      nurseId,
      expiresAt,
      gpsDigest(dto,capturedAt),pending,discardUncommittedDigest,
    );
    const [code,at,queued]=result as [number,string|number,number|undefined];
    return {code,receivedAt:new Date(Number(at)),pending,checkpointQueued:queued===1};
  }

  async acknowledgePersistence(nurseId:string,payload:string):Promise<void> {
    await this.redis?.eval(acknowledgeCheckpoint,2,checkpointKey(nurseId),checkpointQueue,payload,nurseId);
  }

  async claimPersistenceWindow(nurseId: string): Promise<boolean> {
    if (!this.redis) return true;
    const seconds = Number(process.env.LOCATION_POSTGRES_CHECKPOINT_SECONDS ?? 30);
    return (await this.redis.set(`live:persist:${nurseId}`, '1', 'EX', seconds, 'NX')) === 'OK';
  }

  async checkpointMetrics(): Promise<Record<string,number>> {
    if (!this.redis) return {};
    const [depth,oldest,missing]=await Promise.all([
      this.redis.zcard(checkpointQueue),
      this.redis.zrange(checkpointQueue,0,0,'WITHSCORES'),
      this.redis.get(checkpointMissingCounter),
    ]);
    return {
      location_checkpoint_queue_depth:depth,
      location_checkpoint_oldest_age:oldest.length===2 ? Math.max(0,(Date.now()-Number(oldest[1])+30000)/1000) : 0,
      location_checkpoint_missing_total:Number(missing??0),
    };
  }

  async onModuleDestroy(): Promise<void> { await this.redis?.quit(); }
}

