import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { conflict } from '../common/errors.js';
import type { ClinicalExecutionContext } from './clinical-execution-authorization.service.js';

interface ExecutionReceipt {
  kind: ClinicalExecutionContext['operation'];
  payload_digest: string;
  target_ids: string[];
  note_version: number|null;
}

/** All writers hold the request and its exact assignment locks before using an operation receipt. */
export async function clinicalExecutionOperation(
  client: PoolClient, context: ClinicalExecutionContext, operationId: string, payload: unknown,
) {
  const digest=createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const previous=(await client.query<ExecutionReceipt>(`
    SELECT kind,payload_digest,target_ids,note_version FROM clinical_execution_operations
    WHERE assignment_id=$1 AND operation_id=$2
  `,[context.assignmentId,operationId])).rows[0];
  if (previous && (previous.kind!==context.operation || previous.payload_digest!==digest)) {
    conflict('IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD');
  }
  return {
    previous,
    async complete(targetIds: string[], noteVersion?: number) {
      await client.query(`INSERT INTO clinical_execution_operations
        (assignment_id,operation_id,kind,payload_digest,target_ids,note_version)
        VALUES($1,$2,$3,$4,$5::uuid[],$6)
      `,[context.assignmentId,operationId,context.operation,digest,targetIds,noteVersion??null]);
    },
  };
}
