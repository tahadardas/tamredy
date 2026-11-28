CREATE OR REPLACE FUNCTION recompute_nurse_financial_eligibility(p_nurse_id uuid,p_currency_code text)
RETURNS text[] LANGUAGE plpgsql AS $$
DECLARE a nurse_financial_currency_accounts%ROWTYPE; ledger_position numeric;
  held_prepaid numeric; held_credit numeric; reasons text[] := '{}';
BEGIN
  SELECT * INTO a FROM nurse_financial_currency_accounts
    WHERE nurse_id=p_nurse_id AND currency_code=p_currency_code FOR UPDATE;
  IF NOT FOUND THEN RETURN nurse_financial_account_reasons(p_nurse_id,p_currency_code); END IF;
  SELECT greatest(0,coalesce(sum(debit_amount-credit_amount),0)) INTO ledger_position
    FROM financial_ledger_entries WHERE currency=a.currency_code AND account_id IN
    ('CASH_HELD_BY_NURSE:'||a.nurse_id::text,'NURSE_PAYABLE:'||a.nurse_id::text);
  SELECT coalesce(sum(prepaid_amount),0),coalesce(sum(credit_amount),0)
    INTO held_prepaid,held_credit FROM financial_reservations
    WHERE currency_account_id=a.id AND status='HELD';
  IF a.administratively_restricted THEN reasons:=array_append(reasons,'ADMINISTRATIVE_RESTRICTION'); END IF;
  IF held_prepaid>a.prepaid_balance THEN reasons:=array_append(reasons,'PREPAID_RESERVATIONS_EXCEED_BALANCE'); END IF;
  IF (a.credit_limit>0 AND ledger_position+held_credit>a.credit_limit) OR held_credit>a.credit_limit
    THEN reasons:=array_append(reasons,'CREDIT_LIMIT_EXCEEDED'); END IF;
  IF EXISTS (SELECT 1 FROM nurse_uncovered_commission(a.id) x WHERE x.outstanding>0)
    THEN reasons:=array_append(reasons,'UNCOVERED_COMMISSION'); END IF;
  IF EXISTS(SELECT 1 FROM nurse_financial_accounts l WHERE l.nurse_id=p_nurse_id AND l.reconciliation_required)
    THEN reasons:=array_append(reasons,'LEGACY_RECONCILIATION_REQUIRED'); END IF;
  UPDATE nurse_financial_currency_accounts
    SET settlement_required=(cardinality(reasons)>0),updated_at=statement_timestamp(),version=version+1
    WHERE id=a.id AND settlement_required IS DISTINCT FROM (cardinality(reasons)>0);
  RETURN reasons;
END $$;

-- Pending historical balances are unresolved even when an earlier recomputation cleared the flag.
UPDATE nurse_financial_currency_accounts a
SET settlement_required=true,updated_at=statement_timestamp(),version=version+1
WHERE NOT a.settlement_required AND EXISTS (
  SELECT 1 FROM nurse_financial_accounts l
  WHERE l.nurse_id=a.nurse_id AND l.reconciliation_required
);
