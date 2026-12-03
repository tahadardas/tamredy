import type { PoolClient } from 'pg';
import { conflict } from '../common/errors.js';

export const REQUEST_STATUSES = [
  'SCHEDULED',
  'OFFERING',
  'AWAITING_RECOVERY_CHOICE',
  'OPEN_FOR_PROPOSALS',
  'ASSIGNED',
  'EN_ROUTE',
  'ARRIVED',
  'IN_SERVICE',
  'COMPLETED',
  'CANCELLED',
  'UNFULFILLED',
  'EXPIRED',
  'ESCALATED',
] as const;

export type RequestStatus = (typeof REQUEST_STATUSES)[number];
export type RequestTransitionActor = 'PATIENT' | 'NURSE' | 'ADMIN' | 'WORKER' | 'SYSTEM';

const TERMINAL_STATUSES = new Set<RequestStatus>(['COMPLETED', 'CANCELLED', 'EXPIRED']);

const TRANSITIONS: Readonly<Record<RequestStatus, ReadonlySet<RequestStatus>>> = {
  SCHEDULED: new Set(['OFFERING', 'OPEN_FOR_PROPOSALS', 'UNFULFILLED', 'CANCELLED', 'EXPIRED']),
  OFFERING: new Set(['OPEN_FOR_PROPOSALS', 'SCHEDULED', 'ASSIGNED', 'UNFULFILLED', 'CANCELLED', 'EXPIRED']),
  AWAITING_RECOVERY_CHOICE: new Set(['OFFERING', 'OPEN_FOR_PROPOSALS', 'SCHEDULED', 'CANCELLED', 'EXPIRED']),
  OPEN_FOR_PROPOSALS: new Set(['OFFERING', 'SCHEDULED', 'ASSIGNED', 'UNFULFILLED', 'CANCELLED', 'EXPIRED']),
  ASSIGNED: new Set(['EN_ROUTE', 'CANCELLED', 'ESCALATED']),
  EN_ROUTE: new Set(['ARRIVED', 'CANCELLED', 'ESCALATED']),
  ARRIVED: new Set(['IN_SERVICE', 'ESCALATED']),
  IN_SERVICE: new Set(['COMPLETED', 'ESCALATED']),
  COMPLETED: new Set(),
  CANCELLED: new Set(),
  UNFULFILLED: new Set(['OFFERING', 'OPEN_FOR_PROPOSALS', 'SCHEDULED', 'CANCELLED', 'EXPIRED']),
  EXPIRED: new Set(),
  ESCALATED: new Set(['IN_SERVICE', 'COMPLETED', 'CANCELLED']),
};

const ACTOR_RULES: Readonly<Partial<Record<RequestStatus, ReadonlySet<RequestTransitionActor>>>> = {
  CANCELLED: new Set(['PATIENT', 'ADMIN', 'SYSTEM']),
  ASSIGNED: new Set(['NURSE', 'PATIENT', 'ADMIN', 'WORKER', 'SYSTEM']),
  EN_ROUTE: new Set(['NURSE']),
  ARRIVED: new Set(['NURSE']),
  IN_SERVICE: new Set(['NURSE', 'ADMIN']),
  COMPLETED: new Set(['NURSE', 'ADMIN', 'SYSTEM']),
  ESCALATED: new Set(['NURSE', 'ADMIN', 'WORKER', 'SYSTEM']),
};

export function isRequestStatus(value: string): value is RequestStatus {
  return (REQUEST_STATUSES as readonly string[]).includes(value);
}

export function assertRequestTransition(
  from: string,
  to: RequestStatus,
  actor: RequestTransitionActor,
  reason?: string,
): void {
  if ((from === 'ARRIVED' || from === 'IN_SERVICE') && to === 'CANCELLED'
    && actor === 'ADMIN' && reason === 'ADMIN_STALLED_REQUEST_CLOSED') return;
  if (!isRequestStatus(from) || !TRANSITIONS[from].has(to)) {
    conflict(TERMINAL_STATUSES.has(from as RequestStatus)
      ? 'REQUEST_TERMINAL_STATE'
      : 'REQUEST_STATUS_TRANSITION_NOT_ALLOWED');
  }
  const actors = ACTOR_RULES[to];
  if (actors && !actors.has(actor)) conflict('REQUEST_STATUS_ACTOR_NOT_ALLOWED');
}

export interface TransitionRequestInput {
  requestId: string;
  fromStatus: string;
  toStatus: RequestStatus;
  currentVersion: number;
  actor: RequestTransitionActor;
  actorUserId?: string | null;
  reason: string;
  metadata?: Record<string, unknown>;
  assignmentWindow?: { start?: Date; end?: Date };
}

/**
 * Performs the canonical optimistic state transition. The database trigger is a
 * second line of defence for callers (workers and administrative jobs) that do
 * not execute through the API service layer.
 */
export async function transitionRequest(
  client: PoolClient,
  input: TransitionRequestInput,
): Promise<number> {
  assertRequestTransition(input.fromStatus, input.toStatus, input.actor, input.reason);

  const assigned=input.toStatus==='ASSIGNED' && input.assignmentWindow!==undefined;
  const updated = await client.query<{ version: number }>(
    `WITH prepared AS MATERIALIZED (
       SELECT set_config('app.request_actor_kind',$5,true) AS actor_kind,
              set_config('app.request_actor_user_id',$6,true),
              set_config('app.request_transition_reason',$7,true),
              set_config('app.request_transition_metadata',$8,true)
     )
     UPDATE care_requests
     SET status=$2, version=version+1, updated_at=statement_timestamp()
       ${assigned ? `,marketplace_status='ASSIGNED',scheduled_start_at=coalesce($9,scheduled_start_at),
         scheduled_end_at=coalesce($10,scheduled_end_at),closed_at=coalesce(closed_at,statement_timestamp()),
         close_reason=coalesce(close_reason,'ASSIGNED')` : ''}
     FROM prepared
     WHERE id=$1 AND status=$3 AND version=$4 AND prepared.actor_kind=$5
     RETURNING version`,
    [input.requestId,input.toStatus,input.fromStatus,input.currentVersion,input.actor,input.actorUserId??'',
      input.reason,JSON.stringify(input.metadata??{}),...(assigned
        ? [input.assignmentWindow?.start?.toISOString()??null,input.assignmentWindow?.end?.toISOString()??null] : [])],
  );
  const result=updated.rows[0];
  if (!result) conflict('REQUEST_VERSION_CONFLICT');
  return result.version;
}
