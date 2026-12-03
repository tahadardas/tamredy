import { createHash } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { buildNotificationPayload, type RecipientRole } from '../notifications/notification-routing.js';

type MessageType = 'TEXT'|'IMAGE'|'PDF'|'DOCUMENT'|'LOCATION'|'SYSTEM_MESSAGE'|'VOICE_NOTE';

export interface ChatMessageContent {
  content: string;
  messageType?: MessageType;
  attachmentUrl?: string|null;
  attachmentMeta?: Record<string,unknown>|null;
  replyToMessageId?: string|null;
}

interface StoredMessage {
  id: string;
  sender_user_id: string|null;
  payload_digest: string|null;
  content: string;
  message_type: MessageType;
  attachment_url: string|null;
  attachment_meta: Record<string,unknown>|null;
  reply_to_message_id: string|null;
  created_at: Date;
}

function stableJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableJson);
  if (!value || typeof value!=='object') return value;
  const record=value as Record<string,unknown>;
  return Object.fromEntries(Object.keys(record).sort().map(key=>[key,stableJson(record[key])]));
}

function digest(message: ChatMessageContent): string {
  return createHash('sha256').update(JSON.stringify([
    message.content, message.messageType??'TEXT', message.attachmentUrl??null,
    stableJson(message.attachmentMeta??{}), message.replyToMessageId??null,
  ])).digest('hex');
}

const publicFields = `
  id,conversation_id,sender_user_id,client_message_id,message_type,content,attachment_url,attachment_meta,
  reply_to_message_id,status,has_contact_advisory,created_at`;

export async function insertChatMessage(client: PoolClient, input: ChatMessageContent & {
  conversationId: string; senderUserId: string|null; clientMessageId?: string; hasContactAdvisory?: boolean;
}) {
  const payloadDigest=digest(input);
  const args=[input.conversationId,input.senderUserId,input.clientMessageId??null,input.messageType??'TEXT',input.content,
    input.attachmentUrl??null,JSON.stringify(input.attachmentMeta??{}),input.replyToMessageId??null,
    input.hasContactAdvisory??false,payloadDigest];
  const inserted = (await client.query<StoredMessage>(`
    INSERT INTO chat_messages(conversation_id,sender_user_id,client_message_id,message_type,content,
      attachment_url,attachment_meta,reply_to_message_id,has_contact_advisory,payload_digest)
    VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10)
    ON CONFLICT ON CONSTRAINT uq_chat_sender_client_message DO NOTHING
    RETURNING ${publicFields}
  `,args)).rows[0];
  if (inserted) return {message:inserted,replayed:false};

  const existing = (await client.query<StoredMessage>(`
    SELECT ${publicFields},payload_digest FROM chat_messages
    WHERE conversation_id=$1 AND sender_user_id=$2 AND client_message_id=$3
  `,args.slice(0,3))).rows[0];
  if (!existing) throw new ConflictException({code:'CHAT_REPLAY_STATE_CHANGED'});
  const storedDigest = existing.payload_digest??digest({
    content:existing.content, messageType:existing.message_type, attachmentUrl:existing.attachment_url,
    attachmentMeta:existing.attachment_meta, replyToMessageId:existing.reply_to_message_id,
  });
  if (storedDigest!==payloadDigest) {
    throw new ConflictException({code:'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD'});
  }
  const {payload_digest:_,...message}=existing;
  return {message,replayed:true};
}

export async function enqueueChatEvent(client: PoolClient, input: {
  eventType: 'chat.message'|'chat.read';
  conversationId: string;
  requestId?: string|null;
  assignmentId?: string|null;
  recipientUserId: string;
  recipientRole: RecipientRole;
  messageId: string;
  extra?: Record<string,unknown>;
}): Promise<void> {
  const payload=buildNotificationPayload({
    ...input,
    skipPush:input.eventType==='chat.read',
    extra:{messageId:input.messageId,...input.extra},
  });
  await client.query(`INSERT INTO outbox_events(event_type,aggregate_id,payload) VALUES($1,$2,$3::jsonb)`,
    [input.eventType,input.conversationId,JSON.stringify(payload)]);
}
