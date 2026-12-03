ALTER TABLE clinical_visit_notes
  ADD COLUMN assignment_id uuid,
  ADD CONSTRAINT fk_clinical_note_assignment_request
    FOREIGN KEY (request_id,assignment_id) REFERENCES request_assignments(request_id,id),
  ADD CONSTRAINT uq_clinical_note_assignment UNIQUE (assignment_id);

-- An ambiguous note remains readable in the historical record but cannot
-- supply the documentation for an active assignment.
WITH matches AS (
  SELECT cn.id AS note_id,a.id AS assignment_id,
    count(*) OVER (PARTITION BY cn.id) AS match_count
  FROM clinical_visit_notes cn
  JOIN request_assignments a ON a.request_id=cn.request_id
  JOIN nurses n ON n.id=a.nurse_id AND n.user_id=cn.nurse_user_id
  WHERE cn.created_at>=a.accepted_at AND (a.released_at IS NULL OR cn.created_at<a.released_at)
)
UPDATE clinical_visit_notes cn SET assignment_id=m.assignment_id
FROM matches m WHERE m.note_id=cn.id AND m.match_count=1;

CREATE INDEX idx_clinical_visit_notes_request
  ON clinical_visit_notes(request_id,created_at DESC,id DESC);
CREATE UNIQUE INDEX uq_clinical_note_unbound_request
  ON clinical_visit_notes(request_id) WHERE assignment_id IS NULL;
ALTER TABLE clinical_visit_notes DROP CONSTRAINT clinical_visit_notes_request_id_key;
