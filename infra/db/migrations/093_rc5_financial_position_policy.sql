-- Credit exposure is distinct from collected cash and the nurse's payable position.
CREATE FUNCTION nurse_financial_position_policy(
  p_model text,p_balance numeric,p_reserved_prepaid numeric,p_reserved_credit numeric,
  p_limit numeric,p_ledger numeric,p_uncovered numeric,p_restricted boolean,p_legacy boolean
) RETURNS TABLE(available_prepaid numeric,available_credit numeric,outstanding_dues numeric,
  credit_limit_exceeded boolean,reason_codes text[],blocked boolean)
LANGUAGE sql IMMUTABLE AS $$
  WITH position AS (
    SELECT greatest(0,p_ledger) AS dues,
      greatest(0,p_reserved_credit) AS reserved_credit,
      CASE WHEN p_model IN ('RECEIVABLES','HYBRID') THEN greatest(0,p_limit) ELSE 0 END AS credit_limit
  ), exposure AS (
    SELECT *,CASE WHEN p_model IN ('RECEIVABLES','HYBRID') THEN dues ELSE 0 END+reserved_credit AS credit_used
    FROM position
  ), decision AS (
    SELECT *,array_remove(ARRAY[
      CASE WHEN p_model IS NULL THEN 'FINANCIAL_SETUP_REQUIRED' END,
      CASE WHEN p_restricted THEN 'ADMINISTRATIVE_RESTRICTION' END,
      CASE WHEN p_reserved_prepaid>p_balance THEN 'PREPAID_RESERVATIONS_EXCEED_BALANCE' END,
      CASE WHEN credit_used>credit_limit THEN 'CREDIT_LIMIT_EXCEEDED' END,
      CASE WHEN p_uncovered>0 THEN 'UNCOVERED_COMMISSION' END,
      CASE WHEN p_legacy THEN 'LEGACY_RECONCILIATION_REQUIRED' END
    ],NULL::text) AS reasons FROM exposure
  )
  SELECT CASE WHEN p_model IN ('PREPAID','HYBRID') THEN greatest(0,p_balance-p_reserved_prepaid) ELSE 0 END,
    greatest(0,credit_limit-credit_used),dues,credit_used>credit_limit,
    CASE WHEN p_model IS NOT NULL AND cardinality(reasons)>0 THEN ARRAY['SETTLEMENT_REQUIRED']||reasons ELSE reasons END,
    cardinality(reasons)>0
  FROM decision
$$;

CREATE FUNCTION nurse_currency_financial_position(p_nurse_id uuid,p_currency_code text)
RETURNS TABLE(account_id uuid,financial_model text,available_prepaid numeric,available_credit numeric,
  outstanding_dues numeric,credit_limit_exceeded boolean,reason_codes text[],blocked boolean)
LANGUAGE sql STABLE AS $$
  SELECT a.id,a.financial_model::text,p.*
  FROM (VALUES (p_nurse_id)) n(id)
  LEFT JOIN nurse_financial_currency_accounts a ON a.nurse_id=n.id AND a.currency_code=p_currency_code
  LEFT JOIN nurse_financial_accounts l ON l.nurse_id=n.id
  CROSS JOIN LATERAL (
    SELECT coalesce(sum(f.prepaid_amount),0) AS prepaid,coalesce(sum(f.credit_amount),0) AS credit
    FROM financial_reservations f WHERE f.currency_account_id=a.id AND f.status='HELD'
  ) h
  CROSS JOIN LATERAL nurse_financial_position_policy(a.financial_model,a.prepaid_balance,h.prepaid,h.credit,a.credit_limit,
    (SELECT coalesce(sum(e.debit_amount-e.credit_amount),0) FROM financial_ledger_entries e
      WHERE e.currency=p_currency_code AND e.account_id IN
        ('CASH_HELD_BY_NURSE:'||n.id::text,'NURSE_PAYABLE:'||n.id::text)),
    (SELECT coalesce(sum(x.outstanding),0) FROM nurse_uncovered_commission(a.id) x),a.administratively_restricted,
    l.reconciliation_required) p
$$;

CREATE OR REPLACE FUNCTION nurse_financial_account_reasons(p_nurse_id uuid,p_currency_code text)
RETURNS text[] LANGUAGE sql STABLE AS $$
  SELECT reason_codes FROM nurse_currency_financial_position(p_nurse_id,p_currency_code)
$$;

CREATE OR REPLACE FUNCTION recompute_nurse_financial_eligibility(p_nurse_id uuid,p_currency_code text)
RETURNS text[] LANGUAGE plpgsql AS $$
DECLARE a_id uuid; decision record;
BEGIN
  SELECT a.id INTO a_id FROM nurse_financial_currency_accounts a
    WHERE a.nurse_id=p_nurse_id AND a.currency_code=p_currency_code FOR UPDATE;
  SELECT * INTO decision FROM nurse_currency_financial_position(p_nurse_id,p_currency_code);
  UPDATE nurse_financial_currency_accounts SET settlement_required=decision.blocked,
    updated_at=statement_timestamp(),version=version+1
    WHERE id=a_id AND settlement_required IS DISTINCT FROM decision.blocked;
  RETURN array_remove(decision.reason_codes,'SETTLEMENT_REQUIRED');
END $$;

UPDATE nurse_financial_currency_accounts a
SET settlement_required=p.blocked,updated_at=statement_timestamp(),version=version+1
FROM (
  SELECT x.id,decision.blocked FROM nurse_financial_currency_accounts x
  CROSS JOIN LATERAL nurse_currency_financial_position(x.nurse_id,x.currency_code) decision
) p
WHERE a.id=p.id AND a.settlement_required IS DISTINCT FROM p.blocked;

CREATE OR REPLACE FUNCTION nurse_eligibility_reasons_with_mean(
 p_nurse_id uuid,p_request_id uuid,p_context text,p_start timestamptz,
 p_end timestamptz,p_live jsonb,p_radius double precision,p_guardian boolean,p_global_mean numeric,p_estimated numeric
) RETURNS text[] LANGUAGE plpgsql STABLE AS $$
DECLARE n record; r record; a record; loc record; departure request_assignments%ROWTYPE; reasons text[] := '{}';
 live_required boolean; future_reservation boolean; estimated numeric;
BEGIN
 SELECT nn.*,u.status AS account_status INTO n FROM nurses nn JOIN users u ON u.id=nn.user_id WHERE nn.id=p_nurse_id;
 SELECT * INTO r FROM care_requests WHERE id=p_request_id;
 IF n.id IS NULL OR r.id IS NULL THEN RETURN ARRAY['NURSE_OR_REQUEST_NOT_FOUND']; END IF;
 IF p_context='DEPART' THEN
   SELECT * INTO departure FROM request_assignments
     WHERE request_id=r.id AND nurse_id=n.id AND status IN ('RESERVED','ACTIVE')
     ORDER BY accepted_at DESC,id LIMIT 1;
   IF r.status<>'ASSIGNED' OR NOT FOUND THEN RETURN ARRAY['ASSIGNMENT_INACTIVE']; END IF;
   IF departure.planned_start_at-departure.travel_buffer_before_minutes*interval '1 minute'>statement_timestamp()
     THEN reasons:=array_append(reasons,'SCHEDULED_DEPARTURE_TOO_EARLY'); END IF;
   p_start:=departure.planned_start_at;
   p_end:=departure.planned_end_at;
 END IF;
 IF n.account_status<>'ACTIVE' THEN reasons:=array_append(reasons,'NURSE_ACCOUNT_INACTIVE'); END IF;
 IF NOT n.verified THEN reasons:=array_append(reasons,'NURSE_NOT_VERIFIED'); END IF;
 IF NOT EXISTS(SELECT 1 FROM nurse_credentials WHERE nurse_id=n.id AND approved AND expires_at>statement_timestamp())
 THEN reasons:=array_append(reasons,'LICENSE_MISSING_OR_EXPIRED'); END IF;
 IF NOT EXISTS(SELECT 1 FROM nurse_skills WHERE nurse_id=n.id AND service_id=r.service_id AND approved)
 OR EXISTS(SELECT 1 FROM care_request_items i WHERE i.request_id=r.id AND NOT EXISTS(
 SELECT 1 FROM nurse_skills sk WHERE sk.nurse_id=n.id AND sk.service_id=i.service_id AND sk.approved))
 THEN reasons:=array_append(reasons,'MISSING_REQUIRED_SKILLS'); END IF;
 IF EXISTS(SELECT 1 FROM user_blocks b WHERE b.revoked_at IS NULL AND
 ((b.blocker_user_id=n.user_id AND b.blocked_user_id=r.requester_user_id) OR
 (b.blocker_user_id=r.requester_user_id AND b.blocked_user_id=n.user_id)))
 THEN reasons:=array_append(reasons,'USER_BLOCKED'); END IF;
 IF r.clinical_approval_status NOT IN ('NOT_REQUIRED','APPROVED') THEN reasons:=array_append(reasons,'CLINICAL_APPROVAL_REQUIRED'); END IF;
 future_reservation:=p_context NOT IN ('START','DEPART') AND p_start IS NOT NULL AND p_end>p_start AND p_start>statement_timestamp();
 live_required:=p_context IN ('OFFER','START') OR (r.booking_mode='INSTANT' AND p_context IN ('ACCEPT','ASSIGN'));
 IF EXISTS(SELECT 1 FROM request_assignments aa JOIN care_requests ar ON ar.id=aa.request_id
 WHERE aa.nurse_id=n.id AND aa.status='ACTIVE' AND aa.request_id<>r.id
 AND ar.status IN ('ASSIGNED','EN_ROUTE','ARRIVED','IN_SERVICE')
 AND (NOT future_reservation OR aa.planned_end_at IS NULL OR aa.planned_end_at<=statement_timestamp() OR
 aa.planned_end_at+aa.travel_buffer_after_minutes*interval '1 minute'>p_start-interval '30 minutes'))
 THEN reasons:=array_append(reasons,'NURSE_HAS_ACTIVE_EXECUTION'); END IF;
 IF live_required THEN
   IF n.availability_intent<>'AVAILABLE' OR
    (p_context='START' AND n.work_status NOT IN ('EN_ROUTE','IN_SERVICE')) OR
    (p_context<>'START' AND n.work_status<>'AVAILABLE') THEN reasons:=array_append(reasons,'NURSE_NOT_AVAILABLE'); END IF;
   IF n.last_heartbeat_at IS NULL OR n.last_heartbeat_at<statement_timestamp()-coalesce(r.search_max_heartbeat_seconds,120)*interval '1 second'
   THEN reasons:=array_append(reasons,'HEARTBEAT_STALE'); END IF;
   IF p_live IS NULL THEN
     SELECT location,coalesce(captured_at,recorded_at) AS captured_at,coalesce(received_at,recorded_at) AS received_at,accuracy_m,session_id
       INTO loc FROM nurse_locations WHERE nurse_id=n.id;
   ELSE
     SELECT CASE WHEN p_live->>'latitude' IS NOT NULL THEN ST_SetSRID(ST_MakePoint((p_live->>'longitude')::float8,(p_live->>'latitude')::float8),4326)::geography END AS location,
       (p_live->>'capturedAt')::timestamptz AS captured_at,(p_live->>'receivedAt')::timestamptz AS received_at,
       (p_live->>'accuracyMeters')::numeric AS accuracy_m,(p_live->>'sessionId')::uuid AS session_id INTO loc;
   END IF;
   IF loc.location IS NULL OR loc.session_id IS NULL OR NOT EXISTS(SELECT 1 FROM device_sessions ds WHERE ds.id=loc.session_id AND ds.user_id=n.user_id AND ds.revoked_at IS NULL) THEN reasons:=array_append(reasons,'LOCATION_REQUIRED');
   ELSE
     IF loc.captured_at IS NULL OR loc.received_at IS NULL OR
       least(loc.captured_at,loc.received_at)<statement_timestamp()-coalesce(r.search_max_location_seconds,120)*interval '1 second'
       OR greatest(loc.captured_at,loc.received_at)>statement_timestamp()+interval '30 seconds'
       THEN reasons:=array_append(reasons,'LOCATION_STALE'); END IF;
     IF loc.accuracy_m IS NULL OR loc.accuracy_m<0 OR loc.accuracy_m>coalesce(r.search_max_accuracy_meters,100)
       THEN reasons:=array_append(reasons,'LOCATION_INACCURATE'); END IF;
     IF NOT ST_DWithin(loc.location,r.location,coalesce(p_radius,r.search_radius_meters,10000))
       THEN reasons:=array_append(reasons,'OUTSIDE_SERVICE_RADIUS'); END IF;
   END IF;
 END IF;
 IF p_start IS NOT NULL AND p_end IS NOT NULL AND p_end>p_start AND
 nurse_has_schedule_conflict(n.id,
   p_start-(CASE WHEN p_context='DEPART' THEN departure.travel_buffer_before_minutes ELSE 30 END)*interval '1 minute',
   p_end+(CASE WHEN p_context='DEPART' THEN departure.travel_buffer_after_minutes ELSE 30 END)*interval '1 minute',r.id)
 THEN reasons:=array_append(reasons,'NURSE_SCHEDULE_CONFLICT'); END IF;
 IF p_context NOT IN ('START','DEPART') AND r.currency_code IS DISTINCT FROM 'SYP_NEW' THEN
   -- The cash pricing/assignment contract only supports SYP_NEW.
   reasons:=array_append(reasons,'UNSUPPORTED_OPERATIONAL_CURRENCY');
 ELSIF p_context NOT IN ('START','DEPART') THEN
   SELECT * INTO a FROM nurse_currency_financial_position(n.id,r.currency_code);
   reasons:=reasons||a.reason_codes;
   IF a.account_id IS NOT NULL AND NOT a.blocked THEN
     estimated:=p_estimated;
     IF estimated IS NULL THEN
       SELECT reservation_amount INTO estimated FROM resolve_nurse_commission_with_mean(n.id,r.commission_bps,
         r.price_amount,coalesce(p_global_mean,commission_global_mean()));
     END IF;
     IF estimated>a.available_prepaid+a.available_credit THEN reasons:=array_append(reasons,
       CASE WHEN a.financial_model='PREPAID' THEN 'INSUFFICIENT_PREPAID_BALANCE' ELSE 'FINANCIAL_LIMIT_REACHED' END); END IF;
   END IF;
 END IF;
 IF p_guardian AND p_context<>'BROWSE' THEN
   IF guardian_dispatch_denial(n.id,r.id,CASE WHEN p_context='DEPART' THEN statement_timestamp() ELSE coalesce(p_start,statement_timestamp()) END) IS NOT NULL
   THEN reasons:=array_append(reasons,'SAFETY_POLICY_RESTRICTED'); END IF;
 END IF;
 RETURN reasons;
END $$;


-- Preserve worker and API callers that resolve their own candidate commission.
CREATE OR REPLACE FUNCTION nurse_eligibility_reasons_with_mean(
 p_nurse_id uuid,p_request_id uuid,p_context text,p_start timestamptz,
 p_end timestamptz,p_live jsonb,p_radius double precision,p_guardian boolean,p_global_mean numeric
) RETURNS text[] LANGUAGE sql STABLE AS $$
 SELECT nurse_eligibility_reasons_with_mean(p_nurse_id,p_request_id,p_context,p_start,p_end,p_live,
   p_radius,p_guardian,p_global_mean,NULL::numeric)
$$;
