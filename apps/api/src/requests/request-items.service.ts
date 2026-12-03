import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { DbService } from '../db/db.service.js';
import { conflict, missing } from '../common/errors.js';

export interface RecordItemOutcomeInput {
  status: 'COMPLETED' | 'SKIPPED' | 'CANCELLED';
  performedQuantity?: number;
  actualMinutes?: number;
  note?: string;
  reason?: string;
}

@Injectable()
export class RequestItemsService {
  constructor(private readonly db: DbService) {}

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
    const request=(await client.query<{status:string}>(
      'SELECT status FROM care_requests WHERE id=$1 FOR UPDATE',[requestId],
    )).rows[0];
    if (!request) missing();
    const assignment=await client.query(`
      SELECT a.id FROM request_assignments a JOIN nurses n ON n.id=a.nurse_id
      WHERE a.request_id=$1 AND a.status='ACTIVE' AND n.user_id=$2 FOR UPDATE OF a
    `,[requestId,nurseUserId]);
    if (!assignment.rowCount) missing();
    if (request.status!=='IN_SERVICE') conflict('REQUEST_NOT_IN_SERVICE');
    const item=(await client.query(`
      SELECT id,quantity,item_status FROM care_request_items WHERE id=$1 AND request_id=$2 FOR UPDATE
    `,[itemId,requestId])).rows[0];
    if (!item) missing();
    if (item.item_status !== 'PENDING') conflict('REQUEST_ITEM_ALREADY_FINALIZED');

    const note = input.note?.trim() || null;
    const reason = input.reason?.trim() || null;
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
      completed_at=statement_timestamp() WHERE id=$1 RETURNING *`,
    [itemId,input.status,performedQuantity ?? 0,input.actualMinutes ?? null,note,reason])).rows[0];
    await client.query(`INSERT INTO request_events(request_id,actor_user_id,event_type,payload)
      VALUES($1,$2,'request.item.outcome',$3::jsonb)`, [requestId,nurseUserId,JSON.stringify({
      itemId,status:input.status,performedQuantity:performedQuantity ?? 0,actualMinutes:input.actualMinutes ?? null,reason,
    })]);
    return updated;
  }
}
