-- The newest durable point and its reconciliation marker are committed together.
ALTER TABLE nurse_locations
  ADD COLUMN reconciliation_required boolean NOT NULL DEFAULT false,
  ADD COLUMN reconciliation_updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN accepted_session_id uuid REFERENCES device_sessions(id),
  ADD COLUMN accepted_sequence_number integer,
  ADD COLUMN accepted_captured_at timestamptz,
  ADD COLUMN accepted_received_at timestamptz,
  ADD COLUMN accepted_payload_digest text,
  ADD COLUMN accepted_latitude double precision,
  ADD COLUMN accepted_longitude double precision,
  ADD COLUMN accepted_accuracy_m double precision,
  ADD COLUMN accepted_location_source text,
  ADD COLUMN accepted_speed_mps numeric(7,3),
  ADD COLUMN accepted_heading_degrees numeric(6,2),
  ADD CONSTRAINT nurse_location_accepted_identity CHECK (
    num_nonnulls(accepted_session_id, accepted_sequence_number, accepted_captured_at, accepted_received_at,
      accepted_payload_digest, accepted_latitude, accepted_longitude,accepted_accuracy_m,accepted_location_source) IN (0,9)
    AND (accepted_sequence_number IS NULL OR accepted_sequence_number>0)
  ),
  ADD CONSTRAINT nurse_location_reconciliation_identity CHECK (
    NOT reconciliation_required OR
    (session_id IS NOT NULL AND sequence_number IS NOT NULL AND captured_at IS NOT NULL
      AND received_at IS NOT NULL AND payload_digest IS NOT NULL)
  );

CREATE INDEX nurse_locations_reconciliation_gist
  ON nurse_locations USING gist(location) WHERE reconciliation_required;
CREATE INDEX nurse_locations_reconciliation_due
  ON nurse_locations(reconciliation_updated_at,nurse_id) WHERE reconciliation_required;
CREATE INDEX nurse_locations_accepted_session ON nurse_locations(accepted_session_id)
  WHERE accepted_session_id IS NOT NULL;
