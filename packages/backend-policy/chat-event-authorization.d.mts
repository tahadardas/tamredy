interface ChatEventInput {
  recipientUserId?: unknown;
  recipientRole?: unknown;
  targetApp?: unknown;
  conversationId?: unknown;
  assignmentId?: unknown;
  messageId?: unknown;
}
interface ChatEventCandidate {
  user_id: string;
  recipient_role: 'PATIENT'|'NURSE';
  target_app: 'PATIENT_APP'|'NURSE_APP';
  conversation_id: string;
  assignment_id: string|null;
  message_id: string;
}
interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{rows:Array<{ordinal: number}>}>;
}
export const chatEventAccess: string;
export function chatEventCandidate(payload: ChatEventInput): ChatEventCandidate|null;
export function allowedChatEventIndexes(db: Queryable,payloads: ChatEventInput[]): Promise<Set<number>>;
