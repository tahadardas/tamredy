ALTER TABLE financial_reservations ADD COLUMN assignment_id uuid REFERENCES request_assignments(id);
CREATE UNIQUE INDEX uq_financial_reservation_assignment ON financial_reservations(assignment_id)
  WHERE assignment_id IS NOT NULL;

-- Only backfill unambiguous held reservations for the current assignment.
WITH candidates AS (
  SELECT f.id,a.id AS assignment_id,count(*) OVER (PARTITION BY f.id) AS assignments,
    count(*) OVER (PARTITION BY a.id) AS reservations
  FROM financial_reservations f JOIN request_assignments a ON f.reference_id=a.request_id::text
    AND a.nurse_id=f.nurse_id AND a.status IN ('ACTIVE','RESERVED')
  JOIN care_requests r ON r.id=a.request_id AND r.currency_code=f.currency_code
  WHERE f.status='HELD' AND f.currency_account_id IS NOT NULL
)
UPDATE financial_reservations f SET assignment_id=c.assignment_id FROM candidates c
WHERE c.id=f.id AND c.assignments=1 AND c.reservations=1;

DROP INDEX uq_financial_reservation_reference;
CREATE UNIQUE INDEX uq_financial_legacy_reservation_reference ON financial_reservations(account_id,reference_id)
  WHERE assignment_id IS NULL;
CREATE UNIQUE INDEX uq_financial_active_request_hold ON financial_reservations(account_id,reference_id)
  WHERE status='HELD';

CREATE FUNCTION nurse_currency_financial_position(p_nurse_id uuid,p_currency_code text,p_excluded_reservation uuid)
RETURNS TABLE(account_id uuid,financial_model text,available_prepaid numeric,available_credit numeric,
  outstanding_dues numeric,credit_limit_exceeded boolean,reason_codes text[],blocked boolean)
LANGUAGE sql STABLE AS $$
  SELECT a.id,a.financial_model::text,p.*
  FROM (VALUES (p_nurse_id)) n(id)
  LEFT JOIN nurse_financial_currency_accounts a ON a.nurse_id=n.id AND a.currency_code=p_currency_code
  LEFT JOIN nurse_financial_accounts l ON l.nurse_id=n.id
  CROSS JOIN LATERAL (
    SELECT coalesce(sum(f.prepaid_amount),0) AS prepaid,coalesce(sum(f.credit_amount),0) AS credit
    FROM financial_reservations f WHERE f.currency_account_id=a.id AND f.status='HELD' AND f.id IS DISTINCT FROM p_excluded_reservation
  ) h
  CROSS JOIN LATERAL nurse_financial_position_policy(a.financial_model,a.prepaid_balance,h.prepaid,h.credit,a.credit_limit,
    (SELECT coalesce(sum(e.debit_amount-e.credit_amount),0) FROM financial_ledger_entries e
      WHERE e.currency=p_currency_code AND e.account_id IN
        ('CASH_HELD_BY_NURSE:'||n.id::text,'NURSE_PAYABLE:'||n.id::text)),
    (SELECT coalesce(sum(x.outstanding),0) FROM nurse_uncovered_commission(a.id) x),a.administratively_restricted,
    l.reconciliation_required) p
$$;

CREATE OR REPLACE FUNCTION nurse_currency_financial_position(p_nurse_id uuid,p_currency_code text)
RETURNS TABLE(account_id uuid,financial_model text,available_prepaid numeric,available_credit numeric,
  outstanding_dues numeric,credit_limit_exceeded boolean,reason_codes text[],blocked boolean)
LANGUAGE sql STABLE AS $$
  SELECT * FROM nurse_currency_financial_position(p_nurse_id,p_currency_code,NULL::uuid)
$$;

-- VOLATILE PL/pgSQL executes and observes the lock before evaluating the position.
CREATE FUNCTION lock_and_load_financial_position(p_nurse_id uuid,p_currency_code text,p_excluded_reservation uuid)
RETURNS TABLE(account_id uuid,financial_model text,available_prepaid numeric,available_credit numeric,
  outstanding_dues numeric,credit_limit_exceeded boolean,reason_codes text[],blocked boolean)
LANGUAGE plpgsql VOLATILE AS $$
BEGIN
  PERFORM a.id FROM nurse_financial_currency_accounts a
    WHERE a.nurse_id=p_nurse_id AND a.currency_code=p_currency_code FOR UPDATE;
  RETURN QUERY SELECT * FROM nurse_currency_financial_position(p_nurse_id,p_currency_code,p_excluded_reservation);
END
$$;
