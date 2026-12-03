CREATE TABLE nurse_support_conversations (
  nurse_user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL UNIQUE REFERENCES conversations(id) ON DELETE CASCADE
);

CREATE VIEW support_conversation_owners AS
  SELECT patient_user_id AS user_id, conversation_id, 'PATIENT'::text AS owner_role
  FROM patient_support_conversations
  UNION ALL
  SELECT nurse_user_id, conversation_id, 'NURSE'::text
  FROM nurse_support_conversations;

ALTER TABLE user_reports ADD COLUMN client_submission_id uuid;
ALTER TABLE user_reports ADD CONSTRAINT user_reports_reporter_submission_unique
  UNIQUE (reporter_user_id, client_submission_id);
CREATE INDEX user_reports_created_cursor_idx ON user_reports(created_at DESC,id DESC);
