import type { Q } from '../pricing/fees.service.js';

export async function loadCurrencyPositions(q: Q, nurseId: string) {
  return (await q.query(`WITH ledger AS (
    SELECT e.currency,
      coalesce(sum(e.debit_amount-e.credit_amount) FILTER (WHERE e.account_id='CASH_HELD_BY_NURSE:'||$1::text),0) AS cash_held,
      coalesce(sum(e.credit_amount-e.debit_amount) FILTER (WHERE e.account_id='NURSE_PAYABLE:'||$1::text),0) AS nurse_payable,
      coalesce(sum(e.credit_amount-e.debit_amount) FILTER (WHERE e.account_id='CASH_HELD_BY_NURSE:'||$1::text
        AND coalesce(original.transaction_type,t.transaction_type)='NURSE_SETTLEMENT_FROM_NURSE'),0) AS settled_from_nurse,
      coalesce(sum(e.debit_amount-e.credit_amount) FILTER (WHERE e.account_id='NURSE_PAYABLE:'||$1::text
        AND coalesce(original.transaction_type,t.transaction_type)='NURSE_SETTLEMENT_TO_NURSE'),0) AS paid_to_nurse
    FROM financial_ledger_entries e JOIN financial_transactions t ON t.id=e.transaction_id
    LEFT JOIN financial_transactions original ON original.id=t.reversal_of_transaction_id
    WHERE e.account_id IN ('CASH_HELD_BY_NURSE:'||$1::text,'NURSE_PAYABLE:'||$1::text) GROUP BY e.currency
  ), accounts AS (SELECT * FROM nurse_financial_currency_accounts WHERE nurse_id=$1::uuid)
  SELECT a.*,coalesce(a.currency_code,l.currency) AS currency_code,
    coalesce(l.cash_held,0)::text AS cash_held,coalesce(l.nurse_payable,0)::text AS nurse_payable,
    coalesce(l.settled_from_nurse,0)::text AS settled_from_nurse,coalesce(l.paid_to_nurse,0)::text AS paid_to_nurse,
    (coalesce(l.cash_held,0)-coalesce(l.nurse_payable,0))::text AS balance,
    greatest(0,l.cash_held-l.nurse_payable)::text AS outstanding_dues,
    coalesce(h.prepaid,0)::text AS reserved_prepaid,coalesce(h.credit,0)::text AS reserved_credit,
    (coalesce(h.prepaid,0)+coalesce(h.credit,0))::text AS total_reserved,
    greatest(0,a.prepaid_balance-coalesce(h.prepaid,0))::text AS available_prepaid,
    (a.credit_limit>0 AND greatest(0,l.cash_held-l.nurse_payable)+coalesce(h.credit,0)>a.credit_limit
      OR coalesce(h.credit,0)>a.credit_limit) AS credit_limit_exceeded,
    CASE WHEN a.financial_model='PREPAID' THEN '0' ELSE
      greatest(0,a.credit_limit-greatest(0,l.cash_held-l.nurse_payable)-coalesce(h.credit,0))::text END AS available_credit,
    nurse_financial_account_reasons($1::uuid,coalesce(a.currency_code,l.currency)) AS reason_codes
  FROM accounts a FULL JOIN ledger l ON l.currency=a.currency_code
  LEFT JOIN LATERAL (
    SELECT sum(prepaid_amount) AS prepaid,sum(credit_amount) AS credit
    FROM financial_reservations WHERE currency_account_id=a.id AND status='HELD'
  ) h ON true ORDER BY coalesce(a.currency_code,l.currency)`,[nurseId])).rows;
}
