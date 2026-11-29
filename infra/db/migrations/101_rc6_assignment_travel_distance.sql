CREATE TABLE assignment_travel_distances (
  assignment_id uuid PRIMARY KEY REFERENCES request_assignments(id),
  distance_m integer NOT NULL CHECK (distance_m>=0),
  snapshot jsonb CHECK (snapshot IS NULL OR jsonb_typeof(snapshot)='object'),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp()
);

-- Preserve existing invoice evidence; only assign operational evidence when
-- the request's assignment can be established without guessing.
INSERT INTO assignment_travel_distances(assignment_id,distance_m,snapshot)
SELECT a.id,r.travel_distance_m,r.travel_distance_snapshot
FROM care_requests r JOIN request_assignments a ON a.request_id=r.id
WHERE r.travel_distance_m>=0 AND (
  EXISTS (SELECT 1 FROM invoices i JOIN visits v ON v.id=i.visit_id WHERE i.request_id=r.id AND v.assignment_id=a.id)
  OR (SELECT count(*) FROM request_assignments o WHERE o.request_id=r.id)=1
);
