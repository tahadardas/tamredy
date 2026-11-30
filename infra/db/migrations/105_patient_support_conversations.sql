CREATE TABLE patient_support_conversations (
  patient_user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL UNIQUE REFERENCES conversations(id) ON DELETE CASCADE
);
