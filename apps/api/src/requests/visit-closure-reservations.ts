import type { PoolClient } from 'pg';
import { conflict } from '../common/errors.js';

/** A legacy hold is safe to discharge only when it has one possible assignment. */
export async function assertVisitClosureReservations(client: PoolClient, requestId: string, assignmentId?: string|null) {
  const heldElsewhere=await client.query(`
    SELECT 1 FROM financial_reservations f
    WHERE f.reference_id=$1::text AND f.status='HELD'
      AND (
        (f.assignment_id IS NOT NULL AND f.assignment_id IS DISTINCT FROM $2::uuid)
        OR (f.assignment_id IS NULL AND (
          NOT EXISTS(SELECT 1 FROM request_assignments a WHERE a.request_id=$1::uuid AND a.id=$2
            AND (f.nurse_id IS NULL OR a.nurse_id=f.nurse_id))
          OR EXISTS(SELECT 1 FROM request_assignments a WHERE a.request_id=$1::uuid
            AND a.id<>$2 AND (f.nurse_id IS NULL OR a.nurse_id=f.nurse_id))
        ))
      )
    LIMIT 1
  `,[requestId,assignmentId??null]);
  if (heldElsewhere.rowCount) conflict('VISIT_FINANCIAL_RESERVATION_REVIEW_REQUIRED');
}
