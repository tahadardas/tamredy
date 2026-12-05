const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Match the event to its current live audience. Historical reads have their own policy. */
export const chatEventAccess = `EXISTS (
  SELECT 1
  FROM conversations c
  JOIN users u ON u.id=candidate.user_id AND u.status='ACTIVE' AND u.role=candidate.recipient_role
  JOIN conversation_members cm ON cm.conversation_id=c.id AND cm.user_id=u.id AND cm.role=u.role
  WHERE c.id=candidate.conversation_id AND c.status='ACTIVE'
    AND candidate.target_app=CASE u.role WHEN 'PATIENT' THEN 'PATIENT_APP' WHEN 'NURSE' THEN 'NURSE_APP' END
    AND EXISTS (SELECT 1 FROM chat_messages m WHERE m.id=candidate.message_id AND m.conversation_id=c.id)
    AND (
      (c.type='SUPPORT' AND candidate.assignment_id IS NULL AND EXISTS (
        SELECT 1 FROM support_conversation_owners s
        WHERE s.conversation_id=c.id AND s.user_id=u.id AND s.owner_role=u.role
      ))
      OR (c.type='VISIT' AND c.assignment_id=candidate.assignment_id AND EXISTS (
        SELECT 1 FROM request_assignments a JOIN care_requests r ON r.id=a.request_id
        JOIN nurses n ON n.id=a.nurse_id
        WHERE a.id=c.assignment_id AND a.request_id=c.request_id AND a.status IN ('ACTIVE','RESERVED')
          AND r.status IN ('SCHEDULED','ASSIGNED','EN_ROUTE','ARRIVED','IN_SERVICE','ESCALATED')
          AND ((u.role='PATIENT' AND r.requester_user_id=u.id) OR (u.role='NURSE' AND n.user_id=u.id))
      ))
    )
)`;

export function chatEventCandidate(payload) {
  const {recipientUserId,recipientRole,targetApp,conversationId,assignmentId,messageId}=payload;
  if ([recipientUserId,conversationId,messageId].some(value=>typeof value!=='string' || !uuid.test(value))) return null;
  const app = recipientRole==='PATIENT'?'PATIENT_APP':recipientRole==='NURSE'?'NURSE_APP':null;
  if (!app || app!==targetApp || (assignmentId && (typeof assignmentId!=='string' || !uuid.test(assignmentId)))) return null;
  return {user_id:recipientUserId,recipient_role:recipientRole,target_app:targetApp,
    conversation_id:conversationId,assignment_id:assignmentId||null,message_id:messageId};
}

export async function allowedChatEventIndexes(db,payloads) {
  const candidates = payloads.flatMap((payload,index)=>{
    const candidate=chatEventCandidate(payload);
    return candidate?[{...candidate,ordinal:index}]:[];
  });
  if (!candidates.length) return new Set();
  const {rows}=await db.query(`SELECT ordinal FROM jsonb_to_recordset($1::jsonb) AS candidate(
      ordinal integer,user_id uuid,recipient_role text,target_app text,conversation_id uuid,assignment_id uuid,message_id uuid)
    WHERE ${chatEventAccess}`,[JSON.stringify(candidates)]);
  return new Set(rows.map(row=>Number(row.ordinal)));
}
