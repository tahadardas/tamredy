ALTER TABLE request_assignments
  ADD COLUMN source_type text,
  ADD COLUMN source_id uuid,
  ADD CONSTRAINT assignment_source_valid CHECK (
    (source_type IS NULL AND source_id IS NULL)
    OR (source_type IS NOT NULL AND source_type IN ('INSTANT_OFFER','MARKETPLACE_PROPOSAL','SCHEDULED','ADMIN')
        AND (source_id IS NOT NULL OR source_type IN ('SCHEDULED','ADMIN')))
  );

WITH candidates AS (
  SELECT DISTINCT a.id AS assignment_id, 'INSTANT_OFFER'::text AS source_type, o.id AS source_id
  FROM request_status_transitions t
  JOIN request_assignments a ON a.request_id=t.request_id AND a.id::text=t.metadata->>'assignmentId'
  JOIN request_offers o ON o.request_id=a.request_id AND o.nurse_id=a.nurse_id
    AND o.id::text=t.metadata->>'sourceId'
  WHERE t.to_status='ASSIGNED' AND t.reason='INSTANT_OFFER_ASSIGNED'
  UNION
  SELECT DISTINCT a.id, 'MARKETPLACE_PROPOSAL', p.id
  FROM request_status_transitions t
  JOIN request_assignments a ON a.request_id=t.request_id AND a.id::text=t.metadata->>'assignmentId'
  JOIN marketplace_proposals p ON p.request_id=a.request_id AND p.nurse_id=a.nurse_id
    AND p.id::text=t.metadata->>'sourceId'
  WHERE t.to_status='ASSIGNED' AND t.reason='MARKETPLACE_PROPOSAL_ASSIGNED'
), unambiguous AS (
  SELECT *, count(*) OVER (PARTITION BY assignment_id) AS matching_sources,
    count(*) OVER (PARTITION BY source_type,source_id) AS matching_assignments
  FROM candidates
)
UPDATE request_assignments a SET source_type=u.source_type,source_id=u.source_id
FROM unambiguous u WHERE a.id=u.assignment_id AND u.matching_sources=1 AND u.matching_assignments=1;

CREATE UNIQUE INDEX uq_assignment_source_identity ON request_assignments(source_type,source_id)
  WHERE source_id IS NOT NULL;

-- Keep one offer per nurse within a search, while retaining older offers for replay.
ALTER TABLE request_offers ADD COLUMN search_generation timestamptz NOT NULL DEFAULT '-infinity';
UPDATE request_offers o SET search_generation=r.search_started_at
FROM care_requests r WHERE r.id=o.request_id AND r.search_started_at IS NOT NULL
  AND (o.created_at>=r.search_started_at OR o.status='OPEN');
ALTER TABLE request_offers DROP CONSTRAINT request_offers_request_id_nurse_id_key;
ALTER TABLE request_offers ADD CONSTRAINT request_offers_search_identity
  UNIQUE(request_id,nurse_id,search_generation);
