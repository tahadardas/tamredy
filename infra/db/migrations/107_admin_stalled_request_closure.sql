CREATE OR REPLACE FUNCTION enforce_request_status_transition()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_actor_kind text;
  v_actor_user_id uuid;
  v_reason text;
  v_metadata jsonb;
BEGIN
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;

  v_actor_kind := coalesce(nullif(current_setting('app.request_actor_kind', true), ''), 'SYSTEM');
  v_actor_user_id := nullif(current_setting('app.request_actor_user_id', true), '')::uuid;
  v_reason := coalesce(nullif(current_setting('app.request_transition_reason', true), ''), 'LEGACY_CALLER');
  v_metadata := coalesce(nullif(current_setting('app.request_transition_metadata', true), '')::jsonb, '{}'::jsonb);

  IF v_reason = 'ADMIN_STALLED_REQUEST_CLOSED' AND (
    v_actor_kind <> 'ADMIN' OR NOT EXISTS (
      SELECT 1 FROM users WHERE id=v_actor_user_id AND role='ADMIN' AND status='ACTIVE'
    ) OR NEW.status <> 'CANCELLED'
    OR OLD.status NOT IN ('ASSIGNED','EN_ROUTE','ARRIVED','IN_SERVICE','ESCALATED')
  ) THEN
    RAISE EXCEPTION 'REQUEST_STATUS_ACTOR_NOT_ALLOWED' USING ERRCODE = '23514';
  END IF;

  IF NOT request_status_transition_allowed(OLD.status, NEW.status)
    AND NOT (v_reason = 'ADMIN_STALLED_REQUEST_CLOSED' AND v_actor_kind = 'ADMIN'
      AND OLD.status IN ('ARRIVED','IN_SERVICE') AND NEW.status = 'CANCELLED')
  THEN
    RAISE EXCEPTION 'REQUEST_STATUS_TRANSITION_NOT_ALLOWED: % -> %', OLD.status, NEW.status
      USING ERRCODE = '23514';
  END IF;

  IF NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'REQUEST_STATUS_VERSION_MUST_INCREMENT: % -> %', OLD.version, NEW.version
      USING ERRCODE = '23514';
  END IF;

  INSERT INTO request_status_transitions(
    request_id, from_status, to_status, from_version, to_version,
    actor_kind, actor_user_id, reason, metadata
  ) VALUES (
    OLD.id, OLD.status, NEW.status, OLD.version, NEW.version,
    v_actor_kind, v_actor_user_id, v_reason, v_metadata
  );
  RETURN NEW;
END;
$$;
ALTER TABLE request_cancellations DROP CONSTRAINT request_cancellations_status_at_cancellation_check;
ALTER TABLE request_cancellations ADD CONSTRAINT request_cancellations_status_at_cancellation_check
  CHECK (status_at_cancellation IN (
    'SCHEDULED','OFFERING','AWAITING_RECOVERY_CHOICE','OPEN_FOR_PROPOSALS',
    'ASSIGNED','EN_ROUTE','ARRIVED','UNFULFILLED'
  ) OR (cancelled_by_kind='ADMIN' AND status_at_cancellation IN ('IN_SERVICE','ESCALATED'))) NOT VALID;
ALTER TABLE request_cancellations VALIDATE CONSTRAINT request_cancellations_status_at_cancellation_check;
