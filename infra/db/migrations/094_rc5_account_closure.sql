ALTER TABLE users
  ADD COLUMN closure_requested_at timestamptz,
  ADD COLUMN closure_requested_by uuid REFERENCES users(id),
  ADD CONSTRAINT users_closure_request_audited
    CHECK ((closure_requested_at IS NULL)=(closure_requested_by IS NULL));

-- An escalated request needs recorded resolution before it can leave the queue.
CREATE FUNCTION request_has_unresolved_escalation(p_request_id uuid)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM care_requests r WHERE r.id=p_request_id AND r.status='ESCALATED'
    AND (
      NOT EXISTS (
        SELECT 1 FROM request_assignments a JOIN safety_aborts sa ON sa.assignment_id=a.id
        JOIN safety_cases sc ON sc.emergency_event_id=sa.emergency_event_id
        WHERE a.request_id=r.id AND sc.state='RESOLVED'
      )
      OR EXISTS (SELECT 1 FROM incidents i WHERE i.request_id=r.id AND i.status<>'RESOLVED')
      OR EXISTS (
        SELECT 1 FROM request_assignments a JOIN safety_aborts sa ON sa.assignment_id=a.id
        JOIN safety_cases sc ON sc.emergency_event_id=sa.emergency_event_id
        WHERE a.request_id=r.id AND sc.state<>'RESOLVED'
      )
    )
  )
$$;

CREATE OR REPLACE FUNCTION nurse_eligibility_reasons_with_mean(
 p_nurse_id uuid,p_request_id uuid,p_context text,p_start timestamptz,
 p_end timestamptz,p_live jsonb,p_radius double precision,p_guardian boolean,p_global_mean numeric
) RETURNS text[] LANGUAGE sql STABLE AS $$
 SELECT CASE WHEN p_context NOT IN ('START','DEPART') AND EXISTS(
   SELECT 1 FROM users u
   WHERE u.closure_requested_at IS NOT NULL AND u.id IN (
     (SELECT n.user_id FROM nurses n WHERE n.id=p_nurse_id),
     (SELECT r.requester_user_id FROM care_requests r WHERE r.id=p_request_id)
   )
 ) THEN ARRAY['ACCOUNT_CLOSURE_PENDING'] ELSE nurse_eligibility_reasons_with_mean(
   p_nurse_id,p_request_id,p_context,p_start,p_end,p_live,p_radius,p_guardian,p_global_mean,NULL::numeric)
 END
$$;
