export interface SharedLocation {
 latitude:number; longitude:number; accuracyMeters:number; capturedAt:Date; recordedAt:Date;
 sequenceNumber:number|null; sessionId:string|null; source:'redis'|'postgres'; locationSource?:string|null; payloadDigest?:string; ingestionVersion?:string;
}
export type LocationFix = Pick<SharedLocation,'latitude'|'longitude'|'accuracyMeters'|'capturedAt'|'recordedAt'>;
interface LocationPipeline {
  hgetall(key:string):unknown;
  exec():Promise<Array<[Error|null, any]> | null>;
}
export interface LocationRedis { hgetall(key:string):Promise<Record<string,string>>; pipeline():LocationPipeline }
export interface LocationDb {query(sql:string,params?:unknown[]):Promise<{rows:any[]}>}
export function decodeRedisLocation(value:Record<string,string>):SharedLocation|null;
export function decodeAcceptedLocation(row:Record<string,unknown>|null|undefined):SharedLocation|null;
export function sameAcceptedLocation(candidate:SharedLocation|null,accepted:SharedLocation|null):boolean;
export function liveLocationTtlMs(env?:Record<string,string|undefined>):number;
export function validLocation(value:LocationFix|null,maxAgeSeconds?:number,maxAccuracyMeters?:number,now?:number):boolean;
export function locationRejection(value:LocationFix|null,maxAgeSeconds?:number,maxAccuracyMeters?:number,now?:number):
  'LOCATION_REQUIRED'|'LOCATION_STALE'|'LOCATION_INACCURATE'|null;
interface LocationReadOptions {redis:LocationRedis|null;db:LocationDb;redisEnabled:boolean;allowPostgresFallback:boolean;requireRedisConnection?:boolean}
export function readLiveLocations(input:LocationReadOptions&{nurseIds:string[]}):Promise<Map<string,SharedLocation>>;
export function readLiveLocation(input:LocationReadOptions&{nurseId:string}):Promise<SharedLocation|null>;
export function isNewerLocation(point:Pick<SharedLocation,'capturedAt'|'sessionId'|'sequenceNumber'>|null,
  other:Pick<SharedLocation,'capturedAt'|'sessionId'|'sequenceNumber'>|null):boolean;
type LocationIdentity=Pick<SharedLocation,'capturedAt'|'sessionId'|'sequenceNumber'|'payloadDigest'>;
export function sameLocationIdentity(point:LocationIdentity|null,other:LocationIdentity|null):boolean;
export function locationPolicyPayload(location:SharedLocation|null):Record<string,unknown>;
