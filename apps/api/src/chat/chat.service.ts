import { BadRequestException, ForbiddenException, Injectable, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { DbService } from '../db/db.service.js';
import type { RecipientRole } from '../notifications/notification-routing.js';
import { LiveGateway } from '../realtime/live.gateway.js';
import { enqueueChatEvent, insertChatMessage, type ChatMessageContent } from './chat-message.persistence.js';
import { ConversationAuthorizationService, type ConversationOperation } from './conversation-authorization.service.js';
import { inspectMessageForContactInfo } from './phone-shield.js';

export interface SendChatMessageDto extends ChatMessageContent {
  clientMessageId?: string;
}

@Injectable()
export class ChatService {
  constructor(
    private readonly db: DbService,
    // Preserve existing DI and callers while publication is handled by the outbox.
    @Optional() _live?: LiveGateway,
    @Optional() private readonly authorization: ConversationAuthorizationService=new ConversationAuthorizationService(db),
  ) {}

  assertMembership(userId: string, conversationId: string, operation: ConversationOperation='READ') {
    return this.authorization.assertAllowed(userId,conversationId,operation);
  }

  async getOrCreateVisitConversation(requestId: string, requestingUserId: string) {
    return this.db.transaction(async client=>{
      const request = (await client.query<{requester_user_id:string;status:string}>(
        'SELECT requester_user_id,status FROM care_requests WHERE id=$1 FOR UPDATE',[requestId],
      )).rows[0];
      if (!request) throw new NotFoundException({code:'REQUEST_NOT_FOUND'});

      const assignment = (await client.query<{id:string;nurse_user_id:string;historical:boolean}>(`
        SELECT a.id,n.user_id AS nurse_user_id,a.status='RELEASED' AS historical
        FROM request_assignments a JOIN nurses n ON n.id=a.nurse_id
        WHERE a.request_id=$1 AND (
          (a.status IN ('ACTIVE','RESERVED') AND $2 IN ('SCHEDULED','ASSIGNED','EN_ROUTE','ARRIVED','IN_SERVICE','ESCALATED'))
          OR ($2='COMPLETED' AND a.status='RELEASED' AND a.reason='COMPLETED')
        )
        ORDER BY a.accepted_at DESC,a.id DESC LIMIT 1
      `,[requestId,request.status])).rows[0];
      if (requestingUserId!==request.requester_user_id && requestingUserId!==assignment?.nurse_user_id) {
        throw new ForbiddenException({code:'UNAUTHORIZED_FOR_VISIT_CHAT'});
      }
      if (!assignment) throw new BadRequestException({code:'NO_ASSIGNED_NURSE_YET'});

      let conversation = (await client.query(`
        SELECT id,request_id,assignment_id,type,status,created_at FROM conversations
        WHERE assignment_id=$1 AND type='VISIT'
      `,[assignment.id])).rows[0];
      if (!conversation) {
        conversation = (await client.query(`
          INSERT INTO conversations(request_id,assignment_id,type,status,closed_at)
          VALUES($1,$2,'VISIT',CASE WHEN $3 THEN 'CLOSED' ELSE 'ACTIVE' END,
            CASE WHEN $3 THEN statement_timestamp() ELSE NULL END)
          RETURNING id,request_id,assignment_id,type,status,created_at
        `,[requestId,assignment.id,assignment.historical])).rows[0];
        await client.query(`
          INSERT INTO conversation_members(conversation_id,user_id,role)
          VALUES($1,$2,'PATIENT'),($1,$3,'NURSE')
        `,[conversation.id,request.requester_user_id,assignment.nurse_user_id]);
      }
      await this.authorization.assertAllowed(requestingUserId,conversation.id,'READ',client);
      return conversation;
    });
  }

  async listUserConversations(userId: string) {
    const access = await this.authorization.allowedConversations(userId,'READ');
    if (!access.length) return [];
    const result = await this.db.query(`
      SELECT c.id,c.request_id,c.assignment_id,c.type,c.status,c.created_at,
        cm.role AS my_role,cm.last_read_at,
        (SELECT count(*)::int FROM chat_messages m
          WHERE m.conversation_id=c.id AND (cm.last_read_at IS NULL OR m.created_at>cm.last_read_at
              OR (m.created_at=cm.last_read_at AND m.id>cm.last_read_message_id))
          AND (m.sender_user_id IS NULL OR m.sender_user_id<>$1)) AS unread_count,
        (SELECT jsonb_build_object('id',m.id,'content',m.content,'messageType',m.message_type,
          'createdAt',m.created_at,'senderUserId',m.sender_user_id)
          FROM chat_messages m WHERE m.conversation_id=c.id ORDER BY m.created_at DESC,m.id DESC LIMIT 1) AS last_message,
        (SELECT jsonb_agg(jsonb_build_object('userId',u.id,'role',m.role,'displayName',u.display_name))
          FROM conversation_members m JOIN users u ON u.id=m.user_id
          WHERE m.conversation_id=c.id AND m.user_id<>$1) AS participants
      FROM conversation_members cm JOIN conversations c ON c.id=cm.conversation_id
      WHERE cm.user_id=$1 AND c.id=ANY($2::uuid[])
      ORDER BY c.created_at DESC,c.id DESC
    `,[userId,access.map(conversation=>conversation.id)]);
    return result.rows;
  }

  async getMessages(userId: string, conversationId: string, limit = 50, beforeId?: string) {
    await this.authorization.assertAllowed(userId,conversationId,'READ');
    const pageSize = Number.isSafeInteger(limit)?Math.min(Math.max(1,limit),100):50;
    const result = await this.db.query(`
      SELECT m.id,m.conversation_id,m.sender_user_id,m.client_message_id,
        m.message_type,m.content,m.attachment_url,m.attachment_meta,m.reply_to_message_id,
        m.status,m.has_contact_advisory,m.created_at,u.role AS sender_role
      FROM chat_messages m LEFT JOIN users u ON u.id=m.sender_user_id
      WHERE m.conversation_id=$1 AND ($2::uuid IS NULL OR (m.created_at,m.id)<(
        SELECT created_at,id FROM chat_messages WHERE id=$2 AND conversation_id=$1
      ))
      ORDER BY m.created_at DESC,m.id DESC LIMIT $3
    `,[conversationId,beforeId??null,pageSize]);
    return result.rows.reverse();
  }

  async sendMessage(userId: string, conversationId: string, dto: SendChatMessageDto) {
    const content = dto.content.trim();
    const advisory=inspectMessageForContactInfo(content);
    return this.db.transaction(async client=>{
      await this.authorization.lockForWrite(client,conversationId);
      const access=await this.authorization.assertAllowed(userId,conversationId,'SEND',client);
      if (dto.attachmentUrl != null || dto.attachmentMeta != null || (dto.messageType ?? 'TEXT') !== 'TEXT') {
        throw new ServiceUnavailableException({code:'CHAT_ATTACHMENTS_DISABLED'});
      }
      if (!content) throw new BadRequestException({code:'EMPTY_MESSAGE'});
      if (dto.replyToMessageId && !(await client.query(
        'SELECT 1 FROM chat_messages WHERE id=$1 AND conversation_id=$2',[dto.replyToMessageId,conversationId],
      )).rowCount) throw new BadRequestException({code:'INVALID_CHAT_REPLY_TARGET'});

      const {message,replayed}=await insertChatMessage(client,{
        ...dto,content,conversationId,senderUserId:userId,hasContactAdvisory:advisory.hasContactLeak,
      });
      if (!replayed) {
        for (const recipient of await this.recipients(client,conversationId,userId)) {
          await enqueueChatEvent(client,{
            eventType:'chat.message',conversationId,requestId:access.request_id,assignmentId:access.assignment_id,
            messageId:message.id,recipientUserId:recipient.user_id,recipientRole:recipient.role,
          });
        }
      }
      return {...message,replayed,hasContactAdvisory:advisory.hasContactLeak,advisoryMessage:advisory.advisoryMessage};
    });
  }

  async markRead(userId: string, conversationId: string, messageId: string) {
    return this.db.transaction(async client=>{
      await this.authorization.lockForWrite(client,conversationId);
      const access=await this.authorization.assertAllowed(userId,conversationId,'MARK_READ',client);
      const target=(await client.query<{created_at:Date}>(
        'SELECT created_at FROM chat_messages WHERE id=$1 AND conversation_id=$2',[messageId,conversationId],
      )).rows[0];
      if (!target) throw new NotFoundException({code:'CHAT_MESSAGE_NOT_FOUND'});
      const updated=await client.query(`
        UPDATE conversation_members SET last_read_message_id=$3,last_read_at=$4
        WHERE conversation_id=$1 AND user_id=$2
          AND (last_read_at IS NULL OR last_read_at<$4
            OR (last_read_at=$4 AND last_read_message_id<$3))
      `,[conversationId,userId,messageId,target.created_at]);
      if (updated.rowCount) {
        for (const recipient of await this.recipients(client,conversationId,userId)) {
          await enqueueChatEvent(client,{
            eventType:'chat.read',conversationId,requestId:access.request_id,assignmentId:access.assignment_id,
            recipientUserId:recipient.user_id,recipientRole:recipient.role,messageId,
            extra:{readByUserId:userId,lastReadMessageId:messageId,readAt:target.created_at.toISOString()},
          });
        }
      }
      return {ok:true};
    });
  }

  private async recipients(client: PoolClient, conversationId: string, senderId: string) {
    return (await client.query<{user_id:string;role:RecipientRole}>(`
      SELECT cm.user_id,u.role FROM conversation_members cm JOIN users u ON u.id=cm.user_id
      WHERE cm.conversation_id=$1 AND cm.user_id<>$2 AND u.status='ACTIVE' AND u.role=cm.role
    `,[conversationId,senderId])).rows;
  }
}
