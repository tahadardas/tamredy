import type { PoolClient } from 'pg';

interface ClosureCounts {
  requests:number; assignments:number; safety:number; invoices:number; holds:number; legacy:number; positions:number;
}

export class AccountClosureEligibilityService {
  async inspect(client: PoolClient, userId: string, nurseId?: string) {
    const {rows:[counts]} = await client.query<ClosureCounts>(`
      WITH related_requests AS (
        SELECT r.id,r.status FROM care_requests r WHERE r.requester_user_id=$1
          OR EXISTS (SELECT 1 FROM request_assignments a WHERE a.request_id=r.id AND a.nurse_id=$2)
      ), active_assignments AS (
        SELECT a.id FROM request_assignments a
        JOIN related_requests r ON r.id=a.request_id
        JOIN care_requests cr ON cr.id=r.id
        WHERE (a.nurse_id=$2 OR cr.requester_user_id=$1) AND a.status IN ('ACTIVE','RESERVED')
      ), open_cases AS (
        SELECT c.id FROM safety_cases c
        LEFT JOIN emergency_events e ON e.id=c.emergency_event_id
        LEFT JOIN safety_alerts alert ON alert.id=c.alert_id
        LEFT JOIN safety_sessions s ON s.id=coalesce(e.session_id,alert.session_id)
        LEFT JOIN request_assignments a ON a.id=s.assignment_id
        LEFT JOIN care_requests r ON r.id=a.request_id
        WHERE c.state<>'RESOLVED' AND (c.assigned_user_id=$1 OR e.reporter_user_id=$1
          OR a.nurse_id=$2 OR r.requester_user_id=$1)
      )
      SELECT (SELECT count(*)::integer FROM related_requests r WHERE
          (r.status NOT IN ('COMPLETED','CANCELLED','UNFULFILLED','EXPIRED','ESCALATED') AND
            (EXISTS (SELECT 1 FROM care_requests cr WHERE cr.id=r.id AND cr.requester_user_id=$1)
             OR EXISTS (SELECT 1 FROM request_assignments a WHERE a.request_id=r.id AND a.nurse_id=$2
               AND a.status IN ('ACTIVE','RESERVED'))))
          OR request_has_unresolved_escalation(r.id)) AS requests,
        (SELECT count(*)::integer FROM active_assignments) AS assignments,
        (SELECT count(*)::integer FROM open_cases) AS safety,
        (SELECT count(*)::integer FROM invoices i JOIN related_requests r ON r.id=i.request_id
          WHERE i.status IN ('ISSUED','PARTIALLY_PAID') AND i.paid_amount<i.total_amount+i.tip_amount) AS invoices,
        (SELECT count(*)::integer FROM financial_reservations WHERE nurse_id=$2 AND status='HELD') AS holds,
        (SELECT count(*)::integer FROM nurse_financial_accounts WHERE nurse_id=$2 AND reconciliation_required) AS legacy,
        (SELECT count(*)::integer FROM (
          SELECT currency_code FROM nurse_financial_currency_accounts WHERE nurse_id=$2 AND prepaid_balance>0
          UNION
          SELECT currency FROM financial_ledger_entries
            WHERE account_id IN ('CASH_HELD_BY_NURSE:'||$2::text,'NURSE_PAYABLE:'||$2::text)
            GROUP BY currency HAVING sum(debit_amount-credit_amount)<>0
          UNION
          SELECT a.currency_code FROM nurse_financial_currency_accounts a
            CROSS JOIN LATERAL nurse_uncovered_commission(a.id) x WHERE a.nurse_id=$2 AND x.outstanding>0
        ) positions) AS positions`,[userId,nurseId??null]);
    if (!counts) throw new Error('Account closure decision unavailable');
    const reasons = [
      counts.requests && 'PENDING_REQUESTS',
      counts.assignments && 'PENDING_ASSIGNMENTS',
      counts.safety && 'UNRESOLVED_SAFETY_CASES',
      counts.invoices && 'UNPAID_INVOICES',
      counts.holds && 'HELD_FINANCIAL_RESERVATIONS',
      counts.legacy && 'LEGACY_RECONCILIATION_REQUIRED',
      counts.positions && 'OUTSTANDING_FINANCIAL_OBLIGATIONS',
    ].filter((reason): reason is string => typeof reason==='string');
    return {
      canClose: reasons.length===0, reasons,
      pendingRequests: counts.requests, pendingAssignments: counts.assignments,
      pendingFinancialOperations: counts.invoices+counts.holds+counts.legacy+counts.positions,
      unresolvedSafetyCases: counts.safety,
    };
  }
}
