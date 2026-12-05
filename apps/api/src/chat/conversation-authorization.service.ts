import { ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { allowedChatEventIndexes } from '../../../../packages/backend-policy/chat-event-authorization.mjs';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import { DbService } from '../db/db.service.js';
import type { RecipientRole } from '../notifications/notification-routing.js';

export type ConversationOperation = 'READ'|'SEND'|'MARK_READ'|'UPLOAD'|'DOWNLOAD'|'REALTIME_DELIVERY';

interface ConversationAccess {
  id: string;
  status: 'ACTIVE'|'CLOSED'|'ARCHIVED';
  can_send: boolean;
  type: 'VISIT'|'SUPPORT'|'CARE_PLAN';
  request_id: string|null;
  assignment_id: string|null;
  role: 'PATIENT'|'NURSE'|'SUPPORT'|'SUPERVISOR';
  account_role: RecipientRole;
}

interface AccessScope {
  conversationId?: string;
  assignmentId?: string|null;
  supportStaff?: boolean;
}

interface ChatQuery {
  query<T extends QueryResultRow>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
}

@Injectable()
export class ConversationAuthorizationService {
  constructor(private readonly db: DbService) {}

  /** Locks the parent request before the conversation so lifecycle writes serialize with chat. */
  async lockForWrite(client: PoolClient, conversationId: string): Promise<void> {
    await client.query(`SELECT r.id FROM care_requests r JOIN conversations c ON c.request_id=r.id
      WHERE c.id=$1 AND c.type='VISIT' FOR UPDATE OF r`, [conversationId]);
    await client.query('SELECT id FROM conversations WHERE id=$1 FOR UPDATE', [conversationId]);
  }

  async allowedConversations(
    userId: string, operation: ConversationOperation, scope: AccessScope = {}, query: ChatQuery = this.db,
  ): Promise<ConversationAccess[]> {
    const activeOnly = operation==='SEND' || operation==='UPLOAD' || operation==='REALTIME_DELIVERY';
    const delivery = operation==='REALTIME_DELIVERY';
    return (await query.query<ConversationAccess>(`
      SELECT c.id,c.type,c.status,c.request_id,c.assignment_id,coalesce(cm.role,'SUPPORT') AS role,u.role AS account_role,
        c.status='ACTIVE' AND (c.type<>'VISIT' OR coalesce(
          a.status IN ('ACTIVE','RESERVED') AND r.status IN ('SCHEDULED','ASSIGNED','EN_ROUTE','ARRIVED','IN_SERVICE','ESCALATED'),
          false)) AS can_send
      FROM conversations c
      JOIN users u ON u.id=$1 AND u.status='ACTIVE'
      LEFT JOIN conversation_members cm ON cm.conversation_id=c.id AND cm.user_id=u.id
      LEFT JOIN care_requests r ON r.id=c.request_id
      LEFT JOIN request_assignments a ON a.request_id=c.request_id AND a.id=c.assignment_id
      LEFT JOIN nurses n ON n.id=a.nurse_id
      WHERE ($2::uuid IS NULL OR c.id=$2) AND (NOT $3::boolean OR c.status='ACTIVE')
        AND CASE c.type
          WHEN 'VISIT' THEN
            ((cm.role='PATIENT' AND u.role='PATIENT' AND (r.requester_user_id=u.id OR c.request_id IS NULL))
              OR (cm.role='NURSE' AND u.role='NURSE' AND (n.user_id=u.id OR c.assignment_id IS NULL)))
            AND (NOT $3::boolean OR (
              a.status IN ('ACTIVE','RESERVED') AND r.status IN ('SCHEDULED','ASSIGNED','EN_ROUTE','ARRIVED','IN_SERVICE','ESCALATED')
            ))
            AND (NOT $4::boolean OR (c.assignment_id IS NOT NULL AND c.assignment_id=$5))
          WHEN 'SUPPORT' THEN
            EXISTS(SELECT 1 FROM support_conversation_owners s WHERE s.conversation_id=c.id
               AND ((s.user_id=u.id AND s.owner_role=u.role AND cm.role=s.owner_role)
                    OR ($6::boolean AND u.role='ADMIN')))
          ELSE cm.user_id IS NOT NULL
        END
      `, [userId,scope.conversationId??null,activeOnly,delivery,scope.assignmentId??null,scope.supportStaff??false])).rows;
  }

  async assertAllowed(userId: string, conversationId: string, operation: ConversationOperation,
    query: ChatQuery = this.db, supportStaff = false): Promise<ConversationAccess> {
    const [access] = await this.allowedConversations(userId,operation,{conversationId,supportStaff},query);
    if (!access && (operation==='SEND' || operation==='UPLOAD') &&
        (await this.allowedConversations(userId,'READ',{conversationId,supportStaff},query)).length) {
      throw new ConflictException({code:'CONVERSATION_CLOSED'});
    }
    if (!access) throw new ForbiddenException({code:'NOT_CONVERSATION_MEMBER'});
    return access;
  }

  async canDeliver(userId: string, conversationId: string, assignmentId: string|null): Promise<boolean> {
    const [access] = await this.allowedConversations(userId,'REALTIME_DELIVERY',{conversationId,assignmentId});
    return !!access;
  }

  async canDeliverEvent(payload: Parameters<typeof allowedChatEventIndexes>[1][number]): Promise<boolean> {
    return (await allowedChatEventIndexes(this.db,[payload])).has(0);
  }
}
