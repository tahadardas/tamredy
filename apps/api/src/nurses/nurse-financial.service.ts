import { Injectable, NotFoundException } from '@nestjs/common';
import { DbService } from '../db/db.service.js';
import { NurseFinancialAccountService } from './nurse-financial-account.service.js';
import { loadCurrencyPositions } from './nurse-financial-positions.js';
import { currencyDues } from '../pricing/fees.service.js';

@Injectable()
export class NurseFinancialService {
  constructor(private readonly db: DbService, private readonly finance: NurseFinancialAccountService) {}

  private async getNurseId(userId: string): Promise<string> {
    const res = await this.db.query(`SELECT id FROM nurses WHERE user_id = $1`, [userId]);
    if (!res.rowCount) throw new NotFoundException({ code: 'NURSE_RECORD_NOT_FOUND' });
    return res.rows[0].id;
  }

  /** Exact balances and ledger earnings grouped by currency. */
  async getFinancialSummary(nurseUserId: string) {
    const nurseId = await this.getNurseId(nurseUserId);

    const [financialAccount,currencyPositions,statsRes] = await Promise.all([
      this.finance.accountStatus(this.db,nurseId),
      loadCurrencyPositions(this.db,nurseId),
      this.db.query(`WITH period AS (
        SELECT date_trunc('day',now() AT TIME ZONE 'Asia/Damascus') AT TIME ZONE 'Asia/Damascus' AS day_start,
          date_trunc('week',now() AT TIME ZONE 'Asia/Damascus') AT TIME ZONE 'Asia/Damascus' AS week_start,
          date_trunc('month',now() AT TIME ZONE 'Asia/Damascus') AT TIME ZONE 'Asia/Damascus' AS month_start
      ), earned AS (
        SELECT e.currency,i.status,i.paid_at,t.posted_at,t.reversal_of_transaction_id,
          e.credit_amount-e.debit_amount AS earnings,
          CASE WHEN t.reversal_of_transaction_id IS NULL THEN i.total_amount ELSE -i.total_amount END AS gross
        FROM financial_ledger_entries e JOIN financial_transactions t ON t.id=e.transaction_id
        LEFT JOIN financial_transactions original ON original.id=t.reversal_of_transaction_id
        JOIN invoices i ON i.id::text=coalesce(original.reference_id,t.reference_id) AND i.currency_code=e.currency
        WHERE e.account_id='NURSE_PAYABLE:'||$1::text
          AND coalesce(original.transaction_type,t.transaction_type)='INVOICE_ISSUED'
          AND coalesce(original.reference_type,t.reference_type)='INVOICE'
      )
      SELECT currency AS currency_code,sum(earnings)::numeric(18,2) AS lifetime_net_earnings,
        sum(gross)::numeric(18,2) AS lifetime_gross,
        coalesce(sum(earnings) FILTER (WHERE posted_at>=day_start),0)::numeric(18,2) AS today_net_earnings,
        coalesce(sum(earnings) FILTER (WHERE posted_at>=week_start),0)::numeric(18,2) AS this_week_net_earnings,
        coalesce(sum(earnings) FILTER (WHERE posted_at>=month_start),0)::numeric(18,2) AS this_month_net_earnings,
        coalesce(sum(earnings) FILTER (WHERE status='PAID' AND paid_at IS NOT NULL),0)::numeric(18,2) AS collected_earnings,
        count(*) FILTER (WHERE reversal_of_transaction_id IS NULL AND posted_at>=month_start)::int AS completed_visits_count
      FROM earned CROSS JOIN period GROUP BY currency`,[nurseId]),
    ]);
    const primaryCurrency = financialAccount.currencyCode;
    const accounts = currencyPositions.filter(row => row.id !== null);
    const account = accounts.find(row => row.currency_code===primaryCurrency);
    const balancesByCurrency = currencyPositions.map(row => currencyDues(row,row.currency_code));
    const primaryDues = currencyDues(currencyPositions.find(row => row.currency_code===primaryCurrency),primaryCurrency);
    const earningsFor = (row?: typeof statsRes.rows[number]) => ({
      today: row?.today_net_earnings ?? '0.00',
      thisWeek: row?.this_week_net_earnings ?? '0.00',
      thisMonth: row?.this_month_net_earnings ?? '0.00',
      lifetimeNet: row?.lifetime_net_earnings ?? '0.00',
      lifetimeGross: row?.lifetime_gross ?? '0.00',
      collectedFromFullyPaidInvoices: row?.collected_earnings ?? '0.00',
      completedVisitsCount: row?.completed_visits_count ?? 0,
    });
    const earnings = earningsFor(statsRes.rows.find(row => row.currency_code === primaryCurrency));

    // 4. Recent visits breakdown
    const recentVisits = await this.db.query(`
      SELECT cr.id AS request_id, v.completed_at, cr.address_text, s.title_ar AS service_title,
             cr.gross_amount, cr.commission_amount,
             cr.nurse_earning AS net_amount,
             cr.currency_code
      FROM request_assignments ra
      JOIN visits v ON v.assignment_id = ra.id AND v.completed_at IS NOT NULL
      JOIN care_requests cr ON cr.id = ra.request_id
      JOIN services s ON s.id = cr.service_id
      WHERE ra.nurse_id = $1
      ORDER BY v.completed_at DESC
      LIMIT 10
    `, [nurseId]);

    return {
      hasFinancialAccount: financialAccount.configured,
      financialStatus:financialAccount.configured?'FINANCIAL_CONFIGURED':'FINANCIAL_SETUP_REQUIRED',
      isFinanciallyBlocked:financialAccount.blocked,
      financialAccount,
      legacyReconciliationRequired: financialAccount.reasonCodes.includes('LEGACY_RECONCILIATION_REQUIRED'),
      financialAccountsByCurrency: accounts.map(row => ({
        currencyCode:row.currency_code, financialModel:row.financial_model,
        creditLimit:row.credit_limit,prepaidBalance:row.prepaid_balance,
        reservedBalance:row.reserved_balance,
        reservedPrepaid:row.reserved_prepaid,reservedCredit:row.reserved_credit,totalReserved:row.total_reserved,
        availablePrepaid:row.available_prepaid,availableBalance:row.available_prepaid,
        outstandingDues:row.outstanding_dues,availableCredit:row.available_credit,
        settlementRequired:row.settlement_required,
      })),
      currencyCode: primaryCurrency,
      financialModel: financialAccount.financialModel,
      balancesByCurrency,
      earningsByCurrency:statsRes.rows.map(row => ({currencyCode:row.currency_code,...earningsFor(row)})),
      earnings,
      receivables:primaryDues,
      prepaid: {
        availableBalance: account?.available_prepaid ?? '0.00',
        totalBalance: account?.prepaid_balance ?? '0.00',
        reservedBalance: account?.reserved_prepaid ?? '0.00',
      },
      recentVisits: recentVisits.rows,
    };
  }

  /** Nurse ledger entries history */
  async getLedgerHistory(nurseUserId: string, limit = 50) {
    const nurseId = await this.getNurseId(nurseUserId);
    const clampedLimit = Math.min(Math.max(1, limit), 100);

    const res = await this.db.query(`
      SELECT le.id, le.transaction_id, le.reference_type, le.reference_id,
             le.debit_amount, le.credit_amount, le.currency, le.created_at
      FROM financial_ledger_entries le
      WHERE le.account_id IN ($1,$2)
      ORDER BY le.created_at DESC
      LIMIT $3
    `, [`NURSE_PAYABLE:${nurseId}`,`CASH_HELD_BY_NURSE:${nurseId}`,clampedLimit]);

    return res.rows;
  }
}
