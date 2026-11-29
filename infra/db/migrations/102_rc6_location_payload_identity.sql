ALTER TABLE nurse_locations ADD COLUMN payload_digest text
  CHECK (payload_digest IS NULL OR payload_digest ~ '^[0-9a-f]{64}$');
