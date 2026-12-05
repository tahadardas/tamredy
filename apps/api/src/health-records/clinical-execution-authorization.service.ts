import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { conflict } from '../common/errors.js';

export interface ClinicalExecutionContext {
  requestId: string;
  assignmentId: string;
  nurseUserId: string;
  operation: 'OBSERVATION' | 'VISIT_NOTE' | 'ITEM_OUTCOME';
}

@Injectable()
export class ClinicalExecutionAuthorizationService {
  async lock(client: PoolClient, context: ClinicalExecutionContext) {
    const {requestId,assignmentId,nurseUserId,operation}=context;
    const request=(await client.query<{beneficiary_id:string;status:string}>(
      'SELECT beneficiary_id,status FROM care_requests WHERE id=$1 FOR UPDATE',[requestId],
    )).rows[0];
    if (!request) throw new NotFoundException({code:'REQUEST_NOT_FOUND'});

    const assignment=(await client.query<{status:string}>(`
      SELECT a.status FROM request_assignments a JOIN nurses n ON n.id=a.nurse_id
      JOIN users u ON u.id=n.user_id AND u.role='NURSE' AND u.status='ACTIVE'
      WHERE a.id=$1 AND a.request_id=$2 AND n.user_id=$3 FOR UPDATE OF a
    `,[assignmentId,requestId,nurseUserId])).rows[0];
    if (!assignment) conflict('ASSIGNMENT_CONTEXT_CHANGED');

    const consent=(await client.query<{consent_status:string}>(`
      SELECT consent_status FROM beneficiaries WHERE id=$1 FOR SHARE
    `,[request.beneficiary_id])).rows[0];
    if (consent?.consent_status!=='GRANTED') {
      throw new ForbiddenException({code:'BENEFICIARY_CONSENT_REQUIRED'});
    }

    return {
      beneficiaryId:request.beneficiary_id,
      writable:assignment.status==='ACTIVE' &&
        (request.status==='IN_SERVICE' || (request.status==='ARRIVED' && operation!=='ITEM_OUTCOME')),
    };
  }
}
