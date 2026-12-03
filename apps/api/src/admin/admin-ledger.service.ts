import type { DbService } from '../db/db.service.js';
import { makePage, type PageArgs } from '../common/pagination.js';

export const ADMIN_LEDGER_SCOPE = 'admin:ledger';

interface LedgerEntryRow {
  id: string;
  created_at: Date;
  cursor_created_at: string;
  transaction_type: string;
  reference_type: string;
  reference_id: string | null;
  reversal_of_transaction_id: string | null;
  currency_code: string;
  balanced: boolean;
  currency_totals: Array<{
    currency: string;
    debit: string;
    credit: string;
    legs: Array<{id: string; account: string; name: string | null; debit: string; credit: string}>;
  }>;
}

export function loadAdminLedger(db: DbService, actor: string, page: PageArgs) {
  return db.transaction(async client => {
    const result = await client.query<LedgerEntryRow>(`
      WITH page AS (
        SELECT id, posted_at, transaction_type, reference_type, reference_id,
          reversal_of_transaction_id, currency_code
        FROM financial_transactions
        WHERE $1::timestamptz IS NULL OR (posted_at,id)<($1::timestamptz,$2::uuid)
        ORDER BY posted_at DESC,id DESC LIMIT $3
      )
      SELECT p.id, p.posted_at AS created_at, p.transaction_type, p.reference_type, p.reference_id,
        p.reversal_of_transaction_id, p.currency_code,
        to_char(p.posted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at,
        coalesce(audit.balanced, false) AS balanced,
        coalesce(audit.currency_totals, '[]'::jsonb) AS currency_totals
      FROM page p
      LEFT JOIN LATERAL (
        SELECT bool_and(totals.debit = totals.credit AND totals.debit > 0) AS balanced,
          jsonb_agg(jsonb_build_object('currency',totals.currency,'debit',totals.debit::text,
            'credit',totals.credit::text,'legs',totals.legs) ORDER BY totals.currency) AS currency_totals
        FROM (
          SELECT e.currency, sum(e.debit_amount) AS debit, sum(e.credit_amount) AS credit,
            jsonb_agg(jsonb_build_object('id',e.id,'account',e.account_id,'name',a.name_ar,
              'debit',e.debit_amount::text,'credit',e.credit_amount::text) ORDER BY e.created_at,e.id) AS legs
          FROM financial_ledger_entries e LEFT JOIN financial_accounts a ON a.code=e.account_id
          WHERE e.transaction_id=p.id
          GROUP BY e.currency
        ) totals
      ) audit ON true
      ORDER BY p.posted_at DESC,p.id DESC`, [page.cursor?.at ?? null, page.cursor?.id ?? null, page.limit + 1]);
    const { items, ...pagination } = makePage(result.rows, page.limit, ADMIN_LEDGER_SCOPE);
    if (items.length) {
      await client.query(`INSERT INTO audit_log(actor_user_id,action,target_type,target_id,detail)
        VALUES($1,'financial.ledger_viewed','financial_transaction',$2,$3::jsonb)`,
      [actor, items[0]!.id, JSON.stringify({ transactionIds: items.map(item => item.id) })]);
    }
    return {
      ...pagination,
      items: items.map(({cursor_created_at: _cursorTime, ...item}) => item),
    };
  });
}
