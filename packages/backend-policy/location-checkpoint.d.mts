export interface CheckpointPoint {
  latitude:number;longitude:number;accuracyMeters:number;sessionId:string;sequenceNumber:number;
  locationSource:string;speedMetersPerSecond?:number;heading?:number;assignmentId?:string;
}
export const checkpointQueue:string;
export const checkpointMissingCounter:string;
export function checkpointKey(id:string):string;
export function gpsDigest(dto:CheckpointPoint,capturedAt:Date):string;
export const acknowledgeCheckpoint:string;
export const discardMissingCheckpoint:string;
export function lockLocationAuthority(db:{query(sql:string,params:unknown[]):Promise<unknown>},nurseId:string):Promise<void>;
export function persistLocationCheckpoint(db:{query(sql:string,params:unknown[]):Promise<{rowCount:number|null}>},
  nurseId:string,dto:CheckpointPoint,capturedAt:Date,receivedAt:Date,reconciliationRequired?:boolean):Promise<boolean>;
