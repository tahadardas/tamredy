import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { DbService } from '../db/db.service.js';
import { conflict, missing } from '../common/errors.js';
import { ClinicalExecutionAuthorizationService, type ClinicalExecutionContext } from '../health-records/clinical-execution-authorization.service.js';
import { clinicalExecutionOperation } from '../health-records/clinical-execution-operation.js';

export interface RecordItemOutcomeInput {
  assignmentId: string;
  operationId: string;
  status: 'COMPLETED' | 'SKIPPED' | 'CANCELLED';
  performedQuantity?: number;
  actualMinutes?: number;
  note?: string;
  reason?: string;
}

@Injectable()
export class RequestItemsService {
  constructor(
    private readonly db: DbService,
    private readonly clinicalAuthorization: ClinicalExecutionAuthorizationService = new ClinicalExecutionAuthorizationService(),
  ) {}

  async recordOutcome(nurseUserId: string, requestId: string, itemId: string, input: RecordItemOutcomeInput) {
    return this.db.transaction(client => this.recordOutcomeLocked(client,nurseUserId,requestId,itemId,input));
  }

  private async recordOutcomeLocked(
    client: PoolClient,
    nurseUserId: string,
    requestId: string,
    itemId: string,
    input: RecordItemOutcomeInput,
  ) {
    if (!input.assignmentId || !input.operationId) conflict('ASSIGNMENT_CONTEXT_CHANGED');
    const context: ClinicalExecutionContext={
      requestId,assignmentId:input.assignmentId,nurseUserId,operation:'ITEM_OUTCOME',
    };
    const access=await this.clinicalAuthorization.lock(client,context);
    const note=input.note?.trim()||null;
    const reason=input.reason?.trim()||null;
    const operation=await clinicalExecutionOperation(client,context,input.operationId,
      [itemId,input.status,input.performedQuantity??null,input.actualMinutes??null,note,reason]);
    if (operation.previous) {
      return (await client.query('SELECT * FROM care_request_items WHERE id=$1 AND outcome_assignment_id=$2',
        [operation.previous.target_ids[0],input.assignmentId])).rows[0];
    }
    if (!access.writable) conflict('ASSIGNMENT_CONTEXT_CHANGED');
    const item=(await client.query(`
      SELECT id,quantity,item_status FROM care_request_items WHERE id=$1 AND request_id=$2 FOR UPDATE
    `,[itemId,requestId])).rows[0];
    if (!item) missing();
    if (item.item_status !== 'PENDING') conflict('REQUEST_ITEM_ALREADY_FINALIZED');

    const performedQuantity = input.status === 'COMPLETED' ? input.performedQuantity : 0;
    if (input.status === 'COMPLETED') {
      if (!Number.isInteger(performedQuantity) || performedQuantity! < 1 || performedQuantity! > item.quantity) {
        conflict('INVALID_PERFORMED_QUANTITY');
      }
      if (!Number.isInteger(input.actualMinutes) || input.actualMinutes! < 1 || input.actualMinutes! > 1440) {
        conflict('INVALID_ACTUAL_MINUTES');
      }
      if (!note) conflict('COMPLETION_NOTE_REQUIRED');
    } else if (!reason) {
      conflict('ITEM_OUTCOME_REASON_REQUIRED');
    }

    const updated = (await client.query(`UPDATE care_request_items SET item_status=$2,
      performed_quantity=$3,actual_minutes=$4,completion_note=$5,status_reason=$6,
      completed_at=statement_timestamp(),outcome_assignment_id=$7 WHERE id=$1 RETURNING *`,
    [itemId,input.status,performedQuantity ?? 0,input.actualMinutes ?? null,note,reason,input.assignmentId])).rows[0];
    await operation.complete([itemId]);
    await client.query(`INSERT INTO request_events(request_id,actor_user_id,event_type,payload)
      VALUES($1,$2,'request.item.outcome',$3::jsonb)`, [requestId,nurseUserId,JSON.stringify({
      itemId,assignmentId:input.assignmentId,operationId:input.operationId,status:input.status,
      performedQuantity:performedQuantity ?? 0,actualMinutes:input.actualMinutes ?? null,
    })]);
    return updated;
  }
}
