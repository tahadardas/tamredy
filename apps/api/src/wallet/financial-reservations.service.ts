import { conflict } from '../common/errors.js';
import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { fromMinor, toMinor, type LedgerService } from './ledger.service.js';

export type ReservationResolutionReason =
  | 'INVOICE_COMMITTED'
  | 'PATIENT_CANCELLED'
  | 'NO_SERVICE_DELIVERED'
  | 'SAFE_ABORT'
  | 'ADMIN_RESOLUTION';

interface FinancialHoldInput {
  requestId:string;
  assignmentId:string;
  nurseId:string;
  currencyAccountId:string;
  currencyCode:string;
  amount:bigint;
  prepaidAmount:bigint;
  creditAmount:bigint;
}

export async function lockAndLoadFinancialPosition(
  client:PoolClient,nurseId:string,currencyCode:string,excludedReservation?:string,
) {
  return (await client.query('SELECT * FROM lock_and_load_financial_position($1,$2,$3)',
    [nurseId,currencyCode,excludedReservation??null])).rows[0];
}

/** Ensures an active acceptance replay still represents the hold recorded by assignment. */
export async function assertAssignmentReservation(client: PoolClient, input: {
  assignmentId:string; requestId:string; nurseId:string; currencyCode:string;
  snapshot:{currencyCode?:unknown;reservationAmount?:unknown}|null;
}) {
  type Hold = {nurse_id:string; reference_id:string; status:string; amount:string;
    currency_code:string; prepaid_amount:string; credit_amount:string};
  let holds=(await client.query<Hold>(`SELECT nurse_id,reference_id,status,amount,currency_code,prepaid_amount,credit_amount
    FROM financial_reservations WHERE assignment_id=$1 FOR SHARE`,[input.assignmentId])).rows;
  if (!holds.length) {
    // A legacy hold is usable only when its request/nurse identify exactly one historical assignment.
    holds=(await client.query<Hold>(`SELECT nurse_id,reference_id,status,amount,currency_code,prepaid_amount,credit_amount
      FROM financial_reservations WHERE assignment_id IS NULL AND nurse_id=$1 AND reference_id=$2::uuid::text
      AND (SELECT count(*) FROM request_assignments WHERE nurse_id=$1 AND request_id=$2)=1 FOR SHARE`,
    [input.nurseId,input.requestId])).rows;
  }
  const hold=holds[0];
  const expected=input.snapshot?.reservationAmount;
  if (holds.length!==1 || !hold || hold.status!=='HELD' || hold.nurse_id!==input.nurseId ||
      hold.reference_id!==input.requestId || hold.currency_code!==input.currencyCode ||
      input.snapshot?.currencyCode!==input.currencyCode || (typeof expected!=='string' && typeof expected!=='number')) {
    conflict('FINANCIAL_RESERVATION_INTEGRITY_ERROR');
  }
  let matches=false;
  try {
    const amount=toMinor(hold.amount);
    matches=amount===toMinor(expected) && amount===toMinor(hold.prepaid_amount)+toMinor(hold.credit_amount);
  } catch {
    // Corrupt amounts are conflicts in an existing assignment rather than invalid client input.
  }
  if (!matches) conflict('FINANCIAL_RESERVATION_INTEGRITY_ERROR');
}

/**
 * BUG-014: Centralized financial reservation lifecycle handler ensuring HELD
 * reservations are deterministically settled across completion, cancellation,
 * no-service visits, Safe Abort, and admin intervention without dangling balances.
 */
@Injectable()
export class FinancialReservationsService {
  async holdForAssignment(client:PoolClient,input:FinancialHoldInput) {
    const {amount,prepaidAmount,creditAmount}=input;
    if (amount<0n || prepaidAmount<0n || creditAmount<0n || prepaidAmount+creditAmount!==amount) {
      conflict('INVALID_FINANCIAL_RESERVATION');
    }
    try {
      const held=await client.query(`WITH inserted AS (
        INSERT INTO financial_reservations(account_id,reference_id,status,nurse_id,currency_code,currency_account_id,
          assignment_id,amount,prepaid_amount,credit_amount)
        SELECT $1,$2,'HELD',$3,$4,a.id,$5,$6,$7,$8 FROM nurse_financial_currency_accounts a
        JOIN request_assignments ra ON ra.id=$5 AND ra.request_id::text=$2 AND ra.nurse_id=a.nurse_id
          AND ra.status IN ('ACTIVE','RESERVED')
        WHERE a.id=$9 AND a.nurse_id=$3 AND a.currency_code=$4 AND NOT a.administratively_restricted
        RETURNING id,currency_account_id,amount
      ), updated AS (
        UPDATE nurse_financial_currency_accounts a SET reserved_balance=a.reserved_balance+inserted.amount,
          version=a.version+1,updated_at=statement_timestamp()
        FROM inserted WHERE a.id=inserted.currency_account_id RETURNING a.id
      ) SELECT inserted.id FROM inserted JOIN updated ON updated.id=inserted.currency_account_id`,[
        `NURSE_FINANCIAL:${input.nurseId}:${input.currencyCode}`,input.requestId,input.nurseId,input.currencyCode,
        input.assignmentId,fromMinor(amount),fromMinor(prepaidAmount),fromMinor(creditAmount),input.currencyAccountId,
      ]);
      if (held.rowCount!==1) conflict('FINANCIAL_RESERVATION_REQUIRED');
      return held.rows[0].id as string;
    } catch(error) {
      if ((error as {code?:string}).code==='23505') conflict('FINANCIAL_RESERVATION_CONFLICT');
      throw error;
    }
  }

  async releaseForRequest(
    client: PoolClient,
    requestId: string,
    reason: ReservationResolutionReason,
    actorUserId?: string,
    assignmentId?: string,
  ) {
    const released = await client.query<{
      id: string;
      nurse_id: string | null;
      amount: string | number;
      currency_code: string;
      currency_account_id: string | null;
    }>(
      `UPDATE financial_reservations
       SET status = 'RELEASED',
           resolved_at = statement_timestamp(),
           resolution_reason = $2
       WHERE reference_id = $1 AND status = 'HELD' AND (
         assignment_id=$3 OR (assignment_id IS NULL AND ($3::uuid IS NULL OR nurse_id IS NULL OR
           nurse_id=(SELECT nurse_id FROM request_assignments WHERE id=$3)))
       )
       RETURNING id, nurse_id, amount, currency_code, currency_account_id`,
      [requestId,reason,assignmentId??null],
    );

    if (!released.rowCount) {
      return { releasedCount: 0, releasedAmount: 0 };
    }

    // Resolve only the matching currency account. Legacy unscoped balances remain
    // untouched until their currency is administratively reconciled.
    let totalMinor = 0n;
    const releasedByCurrency: Record<string, string> = {};
    for (const row of released.rows.sort((a,b)=>(a.currency_account_id ?? '').localeCompare(b.currency_account_id ?? ''))) {
      const amtMinor = toMinor(row.amount);
      totalMinor += amtMinor;
      releasedByCurrency[row.currency_code] = fromMinor(
        toMinor(releasedByCurrency[row.currency_code] ?? '0') + amtMinor,
      );
      await client.query(`UPDATE nurse_financial_currency_accounts
        SET reserved_balance=greatest(0,reserved_balance-$2::numeric),
          version=version+1,updated_at=statement_timestamp()
        WHERE id=$1 AND currency_code=$3`,
      [row.currency_account_id,fromMinor(amtMinor),row.currency_code]);
    }

    const accounts=new Map(released.rows.filter(row=>row.currency_account_id && row.nurse_id)
      .map(row=>[row.currency_account_id,row]));
    for (const row of accounts.values()) {
      await client.query('SELECT recompute_nurse_financial_eligibility($1,$2)',[row.nurse_id,row.currency_code]);
    }

    if (actorUserId) {
      await client.query(
        `INSERT INTO audit_log(actor_user_id, action, target_type, target_id, detail)
         VALUES($1, 'financial.reservation_released', 'care_request', $2, $3::jsonb)`,
        [
          actorUserId,
          requestId,
          JSON.stringify({
            reason,
            releasedCount: released.rowCount,
            releasedByCurrency,
          }),
        ],
      );
    }

    return {
      releasedCount: released.rowCount,
      releasedAmount: released.rows.every(row => row.currency_code===released.rows[0]?.currency_code) ? Number(fromMinor(totalMinor)) : 0,
      releasedByCurrency,
    };
  }

  async commitForInvoice(
    client: PoolClient,
    ledger: LedgerService,
    requestId: string,
    invoiceId: string,
    finalCommission: number,
    currencyCode: string,
  ) {
    const reservations=await client.query(`SELECT f.* FROM financial_reservations f
      JOIN invoices i ON i.id=$3 JOIN visits v ON v.id=i.visit_id
      JOIN request_assignments a ON a.id=v.assignment_id AND a.request_id=i.request_id
      WHERE f.reference_id=$1 AND f.status='HELD' AND f.currency_code=$2 AND
        (f.assignment_id=a.id OR (f.assignment_id IS NULL AND (f.nurse_id IS NULL OR f.nurse_id=a.nurse_id)))`,
      [requestId,currencyCode,invoiceId]);
    for (const reservation of reservations.rows) {
      const account=reservation.currency_account_id && reservation.nurse_id
        ? await lockAndLoadFinancialPosition(client,reservation.nurse_id,currencyCode,reservation.id) : null;
      const current=await client.query("SELECT id FROM financial_reservations WHERE id=$1 AND status='HELD' FOR UPDATE",[reservation.id]);
      if (!current.rowCount) continue;
      const allocation = reconcileCommission({
        finalCommission: toMinor(finalCommission),
        reservedPrepaid: toMinor(reservation.prepaid_amount),
        reservedCredit: toMinor(reservation.credit_amount),
        prepaidBalance: account ? toMinor(account.available_prepaid) : 0n,
        financialModel: account?.financial_model ?? 'PREPAID',
        // A legacy balance with no proven currency cannot fund this invoice.
        creditAvailable: account ? toMinor(account.available_credit) : 0n,
      });
      if (allocation.prepaidApplied > 0n && reservation.nurse_id) {
        await ledger.postTransaction(client, {
          transactionType: 'PREPAID_COMMISSION_APPLIED', referenceType: 'INVOICE',
          referenceId: invoiceId,idempotencyKey: `invoice-prepaid:${invoiceId}:${reservation.id}`,
          currencyCode,
          legs: [
            { accountId:`PREPAID_LIABILITY:${reservation.nurse_id}`,
              debitAmount:fromMinor(allocation.prepaidApplied),creditAmount:0 },
            { accountId:`NURSE_PAYABLE:${reservation.nurse_id}`,
              debitAmount:0,creditAmount:fromMinor(allocation.prepaidApplied) },
          ],
        });
      }
      await client.query(`INSERT INTO commission_reconciliations(
        reservation_id,invoice_id,currency_code,estimated_commission,final_commission,
        reserved_prepaid,reserved_credit,prepaid_applied,credit_applied,released_amount,uncovered_commission
      ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [reservation.id,invoiceId,currencyCode,reservation.amount,fromMinor(allocation.finalCommission),
        reservation.prepaid_amount,reservation.credit_amount,fromMinor(allocation.prepaidApplied),
        fromMinor(allocation.creditApplied),fromMinor(allocation.releasedAmount),fromMinor(allocation.uncoveredCommission)]);
      if (account) {
        await client.query(`UPDATE nurse_financial_currency_accounts
          SET reserved_balance=greatest(0,reserved_balance-$2::numeric),
            prepaid_balance=prepaid_balance-$3::numeric,
            version=version+1,updated_at=statement_timestamp() WHERE id=$1 AND currency_code=$4`,
        [account.account_id,reservation.amount,fromMinor(allocation.prepaidApplied),currencyCode]);
      }
      // The invoice journal already recognizes the full commission. An uncovered
      // portion is a collectible position, never a second revenue posting.
      await client.query(`UPDATE financial_reservations SET status='COMMITTED',
        resolved_at=statement_timestamp(),resolution_reason='INVOICE_COMMITTED'
        WHERE id=$1 AND status='HELD'`, [reservation.id]);
      if (account && reservation.nurse_id) {
        await client.query('SELECT recompute_nurse_financial_eligibility($1,$2)',[reservation.nurse_id,currencyCode]);
      }
    }
  }
}

export interface CommissionReconciliationInput {
  finalCommission: bigint;
  reservedPrepaid: bigint;
  reservedCredit: bigint;
  prepaidBalance: bigint;
  creditAvailable: bigint;
  financialModel: 'PREPAID' | 'RECEIVABLES' | 'HYBRID';
}

export function reconcileCommission(input: CommissionReconciliationInput) {
  const min = (a: bigint,b: bigint) => a<b ? a : b;
  const max = (a: bigint,b: bigint) => a>b ? a : b;
  const prepaidApplied = input.financialModel==='RECEIVABLES' ? 0n
    : min(input.finalCommission,input.prepaidBalance);
  const remainder=input.finalCommission-prepaidApplied;
  const creditApplied=input.financialModel==='PREPAID' ? 0n : min(remainder,input.creditAvailable);
  return {
    ...input,prepaidApplied,creditApplied,
    releasedAmount:max(0n,input.reservedPrepaid+input.reservedCredit-input.finalCommission),
    uncoveredCommission:remainder-creditApplied,
  };
}
