import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DbService } from '../db/db.service.js';
import { enqueueChatEvent, insertChatMessage } from './chat-message.persistence.js';
import { ConversationAuthorizationService } from './conversation-authorization.service.js';

@Injectable()
export class PatientSupportService {
  constructor(
    private readonly db: DbService,
    private readonly authorization: ConversationAuthorizationService=new ConversationAuthorizationService(db),
  ) {}

  async open(userId: string) {
    return this.db.transaction(async client => {
      const account = (await client.query(`SELECT role FROM users WHERE id=$1 AND role IN ('PATIENT','NURSE')
        AND status='ACTIVE' FOR UPDATE`, [userId])).rows[0];
      if (!account) throw new NotFoundException({code:'SUPPORT_ACCOUNT_NOT_FOUND'});
      const found = await client.query(`SELECT c.id,c.type FROM support_conversation_owners s
        JOIN conversations c ON c.id=s.conversation_id WHERE s.user_id=$1 AND s.owner_role=$2`, [userId,account.role]);
      if (found.rowCount) return found.rows[0];
      const conversation = (await client.query(`INSERT INTO conversations(type) VALUES('SUPPORT') RETURNING id,type`)).rows[0];
      const ownerInsert = account.role === 'PATIENT'
        ? 'INSERT INTO patient_support_conversations(patient_user_id,conversation_id) VALUES($1,$2)'
        : 'INSERT INTO nurse_support_conversations(nurse_user_id,conversation_id) VALUES($1,$2)';
      await client.query(ownerInsert, [userId,conversation.id]);
      await client.query('INSERT INTO conversation_members(conversation_id,user_id,role) VALUES($1,$2,$3)',
        [conversation.id,userId,account.role]);
      return conversation;
    });
  }

  async inbox(search: string, page: number) {
    const term = search.trim().slice(0,100);
    const rows = (await this.db.query(`SELECT s.conversation_id AS id,u.display_name,u.phone_e164,s.owner_role,
        latest.created_at AS last_message_at,latest.sender_user_id=s.user_id AS awaiting_reply
      FROM support_conversation_owners s JOIN users u ON u.id=s.user_id
      JOIN LATERAL (SELECT created_at,sender_user_id FROM chat_messages
        WHERE conversation_id=s.conversation_id ORDER BY created_at DESC,id DESC LIMIT 1) latest ON true
      WHERE u.role=s.owner_role AND ($1='' OR strpos(lower(coalesce(u.display_name,'')),lower($1))>0 OR strpos(u.phone_e164,$1)>0)
      ORDER BY awaiting_reply DESC,last_message_at DESC,s.conversation_id LIMIT 26 OFFSET $2`, [term,(page-1)*25])).rows;
    return {items:rows.slice(0,25),hasMore:rows.length>25};
  }

  async messages(actorId: string, id: string, before?: string) {
    return this.db.transaction(async client => {
      const exists = await client.query('SELECT 1 FROM support_conversation_owners WHERE conversation_id=$1', [id]);
      if (!exists.rowCount) throw new NotFoundException({code:'SUPPORT_CONVERSATION_NOT_FOUND'});
      const access=await this.authorization.assertAllowed(actorId,id,'READ',client,true);
      if (access.type!=='SUPPORT' || access.account_role!=='ADMIN') {
        throw new NotFoundException({code:'SUPPORT_CONVERSATION_NOT_FOUND'});
      }
      await client.query(`INSERT INTO audit_log(actor_user_id,action,target_type,target_id)
        VALUES($1,'support.conversation.viewed','conversation',$2)`, [actorId,id]);
      const rows = (await client.query(`SELECT m.id,m.content,m.created_at,m.sender_user_id=s.user_id AS from_user,
        (s.owner_role='PATIENT' AND m.sender_user_id=s.user_id) AS from_patient
        FROM chat_messages m JOIN support_conversation_owners s ON s.conversation_id=m.conversation_id
        WHERE m.conversation_id=$1 AND ($2::uuid IS NULL OR (m.created_at,m.id)<(
          SELECT b.created_at,b.id FROM chat_messages b WHERE b.id=$2 AND b.conversation_id=$1))
        ORDER BY m.created_at DESC,m.id DESC LIMIT 51`, [id,before??null])).rows;
      return {items:rows.slice(0,50).reverse(),nextCursor:rows.length>50 ? rows[49].id : null};
    });
  }

  async reply(actorId: string, id: string, input: string, clientId: string) {
    const content = input.trim();
    if (!content) throw new BadRequestException({code:'EMPTY_MESSAGE'});
    return this.db.transaction(async client => {
      const thread = (await client.query<{user_id:string;owner_role:'PATIENT'|'NURSE'}>(`SELECT s.user_id,s.owner_role FROM support_conversation_owners s
        JOIN conversations c ON c.id=s.conversation_id AND c.status='ACTIVE'
        WHERE s.conversation_id=$1 FOR UPDATE OF c`,[id])).rows[0];
      if (!thread) throw new NotFoundException({code:'SUPPORT_CONVERSATION_NOT_FOUND'});
      const access=await this.authorization.assertAllowed(actorId,id,'SEND',client,true);
      if (access.type!=='SUPPORT' || access.account_role!=='ADMIN') {
        throw new NotFoundException({code:'SUPPORT_CONVERSATION_NOT_FOUND'});
      }
      const {message,replayed}=await insertChatMessage(client,{
        conversationId:id,senderUserId:actorId,clientMessageId:`support:${actorId}:${clientId}`,content,
      });
      if (replayed) return {id:message.id,replayed};
      await client.query(`INSERT INTO audit_log(actor_user_id,action,target_type,target_id,detail)
        VALUES($1,'support.message.sent','conversation',$2,jsonb_build_object('messageId',$3::uuid))`,[actorId,id,message.id]);
      await enqueueChatEvent(client,{eventType:'chat.message',recipientUserId:thread.user_id,
        recipientRole:thread.owner_role,conversationId:id,messageId:message.id});
      return {id:message.id,replayed:false};
    });
  }
}
