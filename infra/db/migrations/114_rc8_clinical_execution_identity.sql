ALTER TABLE clinical_observations
  ADD COLUMN assignment_id uuid,
  ADD CONSTRAINT fk_observation_assignment_request
    FOREIGN KEY (request_id,assignment_id) REFERENCES request_assignments(request_id,id);

WITH matches AS (
  SELECT o.id AS observation_id,a.id AS assignment_id,
    count(*) OVER (PARTITION BY o.id) AS match_count
  FROM clinical_observations o
  JOIN request_assignments a ON a.request_id=o.request_id
  JOIN nurses n ON n.id=a.nurse_id AND n.user_id=o.recorded_by_user_id
  WHERE o.source='NURSE_VISIT' AND o.measured_at>=a.accepted_at AND o.recorded_at>=a.accepted_at
    AND (a.released_at IS NULL OR (o.measured_at<a.released_at AND o.recorded_at<a.released_at))
)
UPDATE clinical_observations o SET assignment_id=m.assignment_id
FROM matches m WHERE m.observation_id=o.id AND m.match_count=1;

ALTER TABLE clinical_observations ADD CONSTRAINT chk_observation_assignment_context CHECK (
  (assignment_id IS NULL OR (request_id IS NOT NULL AND source='NURSE_VISIT'))
  AND (source<>'NURSE_VISIT' OR request_id IS NULL OR assignment_id IS NOT NULL)
) NOT VALID;
CREATE INDEX idx_observations_assignment_measured
  ON clinical_observations(assignment_id,measured_at DESC) WHERE assignment_id IS NOT NULL;

ALTER TABLE care_request_items ADD COLUMN outcome_assignment_id uuid,
  ADD CONSTRAINT fk_item_outcome_assignment_request
    FOREIGN KEY (request_id,outcome_assignment_id) REFERENCES request_assignments(request_id,id),
  ADD CONSTRAINT chk_item_outcome_assignment CHECK (outcome_assignment_id IS NULL OR item_status<>'PENDING');
CREATE INDEX idx_item_outcome_assignment
  ON care_request_items(request_id,outcome_assignment_id) WHERE outcome_assignment_id IS NOT NULL;

CREATE TABLE clinical_execution_operations (
  assignment_id uuid NOT NULL REFERENCES request_assignments(id),
  operation_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('OBSERVATION','VISIT_NOTE','ITEM_OUTCOME')),
  payload_digest text NOT NULL CHECK (payload_digest ~ '^[0-9a-f]{64}$'),
  target_ids uuid[] NOT NULL CHECK (cardinality(target_ids) BETWEEN 1 AND 20),
  note_version integer CHECK (note_version>=1),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (assignment_id,operation_id),
  CHECK ((kind='VISIT_NOTE')=(note_version IS NOT NULL)),
  CHECK (kind='OBSERVATION' OR cardinality(target_ids)=1)
);
