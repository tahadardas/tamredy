CREATE OR REPLACE FUNCTION nurse_eligibility_reasons_with_mean(
 p_nurse_id uuid,p_request_id uuid,p_context text,p_start timestamptz,
 p_end timestamptz,p_live jsonb,p_radius double precision,p_guardian boolean,p_global_mean numeric,p_estimated numeric,p_locked_position jsonb
) RETURNS text[] LANGUAGE plpgsql STABLE AS $$
DECLARE n record; r record; a record; loc record; departure request_assignments%ROWTYPE; reasons text[] := '{}';
 live_required boolean; future_reservation boolean; estimated numeric;
BEGIN
 SELECT nn.*,u.status AS account_status INTO n FROM nurses nn JOIN users u ON u.id=nn.user_id WHERE nn.id=p_nurse_id;
 SELECT * INTO r FROM care_requests WHERE id=p_request_id;
 IF n.id IS NULL OR r.id IS NULL THEN RETURN ARRAY['NURSE_OR_REQUEST_NOT_FOUND']; END IF;
 IF p_context NOT IN ('START','DEPART') AND EXISTS (
   SELECT 1 FROM users u WHERE u.id IN (n.user_id,r.requester_user_id) AND u.closure_requested_at IS NOT NULL
 ) THEN RETURN ARRAY['ACCOUNT_CLOSURE_PENDING']; END IF;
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
   IF p_locked_position IS NULL THEN
     SELECT * INTO a FROM nurse_currency_financial_position(n.id,r.currency_code);
   ELSE
     SELECT * INTO a FROM jsonb_to_record(p_locked_position) AS locked(account_id uuid,financial_model text,
       available_prepaid numeric,available_credit numeric,reason_codes text[],blocked boolean);
   END IF;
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



CREATE OR REPLACE FUNCTION nurse_eligibility_reasons_with_mean(
 p_nurse_id uuid,p_request_id uuid,p_context text,p_start timestamptz,
 p_end timestamptz,p_live jsonb,p_radius double precision,p_guardian boolean,
 p_global_mean numeric,p_estimated numeric
) RETURNS text[] LANGUAGE sql STABLE AS $$
 SELECT nurse_eligibility_reasons_with_mean(p_nurse_id,p_request_id,p_context,p_start,p_end,p_live,
   p_radius,p_guardian,p_global_mean,p_estimated,NULL::jsonb)
$$;
