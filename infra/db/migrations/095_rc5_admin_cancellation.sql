ALTER TABLE request_cancellations
  ADD COLUMN cancelled_by_kind text NOT NULL DEFAULT 'PATIENT',
  ADD CONSTRAINT cancellation_actor_policy_check CHECK (
    cancelled_by_kind='PATIENT' OR
    (cancelled_by_kind='ADMIN' AND NOT commitment_impact AND length(btrim(coalesce(reason_note,'')))>0)
  );
