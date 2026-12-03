ALTER TABLE conversations
  ADD COLUMN assignment_id uuid,
  ADD CONSTRAINT fk_chat_assignment_request
    FOREIGN KEY (request_id, assignment_id) REFERENCES request_assignments(request_id, id),
  ADD CONSTRAINT chk_chat_assignment_reference
    CHECK (assignment_id IS NULL OR (type='VISIT' AND request_id IS NOT NULL));

CREATE UNIQUE INDEX uq_visit_conversation_assignment
  ON conversations(assignment_id) WHERE type='VISIT' AND assignment_id IS NOT NULL;
CREATE INDEX idx_conversations_assignment_reference
  ON conversations(request_id,assignment_id) WHERE assignment_id IS NOT NULL;

-- Only bind history when both original participants and the assignment time window
-- agree, and there is exactly one conversation for that assignment.
WITH candidates AS (
  SELECT c.id AS conversation_id,a.id AS assignment_id,
    count(*) OVER (PARTITION BY c.id) AS matching_assignments,
    count(*) OVER (PARTITION BY a.id) AS matching_conversations
  FROM conversations c
  JOIN care_requests r ON r.id=c.request_id
  JOIN request_assignments a ON a.request_id=r.id
  JOIN nurses n ON n.id=a.nurse_id
  WHERE c.type='VISIT' AND c.created_at>=a.accepted_at
    AND (a.released_at IS NULL OR c.created_at<a.released_at)
    AND (SELECT count(*) FROM conversation_members cm WHERE cm.conversation_id=c.id)=2
    AND EXISTS(SELECT 1 FROM conversation_members cm WHERE cm.conversation_id=c.id
      AND cm.role='PATIENT' AND cm.user_id=r.requester_user_id)
    AND EXISTS(SELECT 1 FROM conversation_members cm WHERE cm.conversation_id=c.id
      AND cm.role='NURSE' AND cm.user_id=n.user_id)
)
UPDATE conversations c SET assignment_id=m.assignment_id
FROM candidates m WHERE c.id=m.conversation_id AND m.matching_assignments=1 AND m.matching_conversations=1;

UPDATE conversations
SET status='ARCHIVED',closed_at=coalesce(closed_at,statement_timestamp())
WHERE type='VISIT' AND assignment_id IS NULL;

UPDATE conversations c SET status='CLOSED',closed_at=coalesce(c.closed_at,a.released_at,statement_timestamp())
FROM request_assignments a
WHERE c.assignment_id=a.id AND c.status='ACTIVE' AND a.status='RELEASED';

CREATE FUNCTION close_released_visit_chat() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE conversations SET status='CLOSED',closed_at=coalesce(NEW.released_at,statement_timestamp())
  WHERE assignment_id=NEW.id AND type='VISIT' AND status='ACTIVE';
  RETURN NEW;
END;
$$;
CREATE TRIGGER close_released_visit_chat
AFTER UPDATE OF status ON request_assignments
FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status='RELEASED')
EXECUTE FUNCTION close_released_visit_chat();

ALTER TABLE chat_messages
  ADD COLUMN payload_digest text,
  ADD CONSTRAINT chk_chat_payload_digest CHECK (payload_digest IS NULL OR payload_digest ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT uq_chat_sender_client_message UNIQUE (conversation_id,sender_user_id,client_message_id),
  DROP CONSTRAINT chat_messages_conversation_id_client_message_id_key;
