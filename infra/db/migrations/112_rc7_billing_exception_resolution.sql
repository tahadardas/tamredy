ALTER TABLE invoices ADD CONSTRAINT billing_exception_invoice_identity UNIQUE (id,request_id,visit_id,currency_code);
ALTER TABLE visits ADD CONSTRAINT billing_exception_visit_identity UNIQUE (id,assignment_id);

CREATE TABLE billing_exceptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL,
  assignment_id uuid NOT NULL,
  visit_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  exception_type text NOT NULL CHECK(exception_type='TRAVEL_DISTANCE_UNRESOLVED'),
  currency_code text NOT NULL,
  status text NOT NULL DEFAULT 'OPEN' CHECK(status IN ('OPEN','RESOLVED','WAIVED')),
  pricing_snapshot jsonb NOT NULL CHECK(jsonb_typeof(pricing_snapshot)='object'),
  original_invoice_version integer NOT NULL CHECK(original_invoice_version>0),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  resolved_at timestamptz,
  resolved_by_user_id uuid REFERENCES users(id),
  resolution_reason text,
  idempotency_key uuid,
  resolved_distance_m integer CHECK(resolved_distance_m>=0),
  ledger_transaction_id uuid UNIQUE REFERENCES financial_transactions(id),
  UNIQUE (invoice_id,assignment_id,exception_type),
  FOREIGN KEY (invoice_id,request_id,visit_id,currency_code) REFERENCES invoices(id,request_id,visit_id,currency_code),
  FOREIGN KEY (request_id,assignment_id) REFERENCES request_assignments(request_id,id),
  FOREIGN KEY (visit_id,assignment_id) REFERENCES visits(id,assignment_id),
  CHECK ((status='OPEN' AND resolved_at IS NULL AND resolved_by_user_id IS NULL AND resolution_reason IS NULL
          AND idempotency_key IS NULL AND resolved_distance_m IS NULL AND ledger_transaction_id IS NULL)
    OR (status IN ('RESOLVED','WAIVED') AND resolved_at IS NOT NULL AND resolved_by_user_id IS NOT NULL
          AND length(btrim(coalesce(resolution_reason,''))) BETWEEN 1 AND 500 AND idempotency_key IS NOT NULL
          AND ((status='RESOLVED' AND resolved_distance_m IS NOT NULL) OR
            (status='WAIVED' AND resolved_distance_m IS NULL AND ledger_transaction_id IS NULL))))
);
CREATE INDEX billing_exceptions_open_order ON billing_exceptions(created_at DESC,id DESC) WHERE status='OPEN';
CREATE INDEX billing_exceptions_assignment ON billing_exceptions(assignment_id,currency_code) WHERE status='OPEN';

INSERT INTO billing_exceptions(request_id,assignment_id,visit_id,invoice_id,exception_type,currency_code,
  pricing_snapshot,original_invoice_version,created_at)
SELECT i.request_id,v.assignment_id,i.visit_id,i.id,'TRAVEL_DISTANCE_UNRESOLVED',i.currency_code,
  i.pricing_snapshot,i.version,i.issued_at
FROM invoices i JOIN visits v ON v.id=i.visit_id
WHERE i.status<>'VOID' AND i.distance_fee=0 AND i.pricing_snapshot->>'travelDistanceStatus'='UNRESOLVED'
  AND i.pricing_snapshot #> '{fees,distanceEnabled}'='true'::jsonb
  AND CASE WHEN jsonb_typeof(i.pricing_snapshot #> '{fees,perKm}')='number'
    THEN (i.pricing_snapshot #>> '{fees,perKm}')::numeric>0 ELSE false END;
