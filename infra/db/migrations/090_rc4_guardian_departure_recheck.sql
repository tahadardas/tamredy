-- Apply live Guardian review decisions to already assigned visits before departure.
CREATE OR REPLACE FUNCTION guardian_dispatch_denial(target_nurse uuid,target_request uuid,at_time timestamptz)
RETURNS text LANGUAGE sql STABLE AS $$
  WITH request AS (SELECT service_id,status FROM care_requests WHERE id=target_request),
  review AS (
    SELECT decision,effective_until FROM safety_visit_reviews WHERE request_id=target_request
    ORDER BY created_at DESC,id DESC LIMIT 1
  )
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM safety_companion_reservations x WHERE x.companion_id=target_nurse AND x.released_at IS NULL)
      THEN 'VISIT_COMPANION_BUSY'
    WHEN r.status IN ('OFFERING','ASSIGNED') AND v.effective_until>at_time AND v.decision='HOLD'
      THEN 'VISIT_SAFETY_REVIEW_REQUIRED'
    WHEN r.status IN ('OFFERING','ASSIGNED') AND v.effective_until>at_time AND v.decision='REQUIRE_COMPANION'
      AND NOT EXISTS (
        SELECT 1 FROM safety_visit_companions vc JOIN nurses n ON n.id=vc.companion_id
        JOIN users u ON u.id=n.user_id WHERE vc.request_id=target_request AND vc.nurse_id=target_nurse
        AND vc.confirmed_at IS NOT NULL AND n.verified AND u.status='ACTIVE'
        AND n.work_status='AVAILABLE' AND n.availability_intent='AVAILABLE'
        AND n.last_heartbeat_at>at_time-interval '120 seconds'
        AND EXISTS (SELECT 1 FROM nurse_credentials k WHERE k.nurse_id=n.id AND k.approved AND k.expires_at>at_time)
        AND NOT EXISTS (SELECT 1 FROM request_assignments a WHERE a.nurse_id=n.id AND a.status='ACTIVE')
        AND (r.status='OFFERING' OR EXISTS (
          SELECT 1 FROM safety_companion_reservations x JOIN request_assignments a ON a.id=x.assignment_id
          WHERE x.companion_id=n.id AND x.released_at IS NULL AND a.request_id=target_request
            AND a.nurse_id=target_nurse AND a.status IN ('RESERVED','ACTIVE')
        ))
        AND NOT EXISTS (
          SELECT 1 FROM safety_companion_reservations x JOIN request_assignments a ON a.id=x.assignment_id
          WHERE x.companion_id=n.id AND x.released_at IS NULL AND a.request_id<>target_request
        )
      ) THEN 'VISIT_COMPANION_REQUIRED'
    ELSE guardian_night_denial(target_nurse,r.service_id,at_time)
  END FROM request r LEFT JOIN review v ON true;
$$;
