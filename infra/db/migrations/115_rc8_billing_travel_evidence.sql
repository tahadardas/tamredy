ALTER TABLE billing_exceptions
  ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  ADD COLUMN resolution_digest text CHECK (resolution_digest ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT billing_exception_evidence_identity UNIQUE (id, assignment_id);

CREATE TABLE billing_travel_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  billing_exception_id uuid NOT NULL UNIQUE,
  assignment_id uuid NOT NULL,
  evidence_source text NOT NULL CHECK (evidence_source IN ('ASSIGNMENT_SNAPSHOT','TRUSTED_DEPARTURE')),
  distance_m integer NOT NULL CHECK (distance_m >= 0),
  evidence_reference text NOT NULL CHECK (btrim(evidence_reference) <> ''),
  evidence_digest text NOT NULL CHECK (evidence_digest ~ '^[0-9a-f]{64}$'),
  reviewed_by uuid NOT NULL REFERENCES users(id),
  reviewed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  status text NOT NULL DEFAULT 'VERIFIED' CHECK (status = 'VERIFIED'),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  FOREIGN KEY (billing_exception_id, assignment_id) REFERENCES billing_exceptions(id, assignment_id)
);
CREATE INDEX billing_travel_evidence_assignment_idx ON billing_travel_evidence(assignment_id);
CREATE INDEX billing_travel_evidence_reviewer_idx ON billing_travel_evidence(reviewed_by);
CREATE INDEX billing_travel_departure_event_idx ON request_events(request_id, actor_user_id, id DESC)
  WHERE event_type='billing.travel_departure_evidence_recorded';
