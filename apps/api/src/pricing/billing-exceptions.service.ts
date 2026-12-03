import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { conflict, invalid, missing } from '../common/errors.js';
import { DbService } from '../db/db.service.js';
import { makePage, type PageArgs } from '../common/pagination.js';
import { LedgerService, type LedgerLegInput } from '../wallet/ledger.service.js';
import { distanceFeeFor, ruleFromRow, type FeeSettings } from './pricing.js';

export const BILLING_EXCEPTIONS_SCOPE = 'admin:billing-exceptions';

export function recordUnresolvedTravel(
  client: PoolClient, visitId: string, assignmentId: string, invoiceId: string,
) {
  return client.query(`INSERT INTO billing_exceptions(request_id,assignment_id,visit_id,invoice_id,
      exception_type,currency_code,pricing_snapshot,original_invoice_version)
    SELECT i.request_id,$2,i.visit_id,i.id,'TRAVEL_DISTANCE_UNRESOLVED',i.currency_code,i.pricing_snapshot,i.version
    FROM invoices i WHERE i.id=$3 AND i.visit_id=$1
    ON CONFLICT(invoice_id,assignment_id,exception_type) DO NOTHING`,[visitId,assignmentId,invoiceId]);
}

type Resolution = 'VERIFIED_DISTANCE' | 'WAIVE';
interface Correction {distance: number; tax: number; due: number; rounding: number}

export function travelCorrection(input: {
  subtotal: string; discount_amount: string; tax_amount: string; total_amount: string;
  distance_fee: string; pricing_snapshot: Record<string,unknown>; distanceMeters: number;
}): Correction {
  const snapshot = input.pricing_snapshot;
  const fees = snapshot.fees as FeeSettings | undefined;
  if (!fees?.distanceEnabled || !Number.isFinite(fees.perKm) || fees.perKm<=0 ||
      !Number.isFinite(fees.freeKm) || !Number.isFinite(fees.maxDistanceFee) ||
      !Number.isFinite(fees.taxPercent) || fees.taxPercent<0 || fees.taxPercent>100) {
    conflict('BILLING_PRICING_SNAPSHOT_UNVERIFIED');
  }
  const subtotal = Number(input.subtotal)-Number(input.discount_amount);
  const oldTax = Number(input.tax_amount);
  const oldDue = Number(input.total_amount);
  const roundingStep = ruleFromRow(snapshot).roundingStep;
  const round = (amount: number) => roundingStep<=1 ? amount : Math.ceil(amount/roundingStep)*roundingStep;
  const taxFor = (amount: number) => fees.taxEnabled ? Math.round(amount*fees.taxPercent/100) : 0;
  if (![subtotal,oldTax,oldDue,roundingStep,input.distanceMeters].every(Number.isSafeInteger) ||
      subtotal<0 || roundingStep<1 || input.distanceMeters<0 ||
      Number(input.distance_fee)!==0 || oldTax!==taxFor(subtotal) ||
      oldDue!==round(subtotal+oldTax)) {
    conflict('BILLING_PRICING_SNAPSHOT_UNVERIFIED');
  }
  const distance = distanceFeeFor(fees,input.distanceMeters);
  const tax = taxFor(subtotal+distance)-oldTax;
  const due = round(subtotal+distance+oldTax+tax)-oldDue;
  if (![distance,tax,due].every(Number.isSafeInteger) || distance<0 || tax<0 || due<0) {
    conflict('BILLING_PRICING_SNAPSHOT_UNVERIFIED');
  }
  return {distance,tax,due,rounding:due-distance-tax};
}

@Injectable()
export class BillingExceptionsService {
  constructor(private readonly db: DbService, private readonly ledger: LedgerService) {}

  async list(actor: string, page: PageArgs) {
    return this.db.transaction(async client=>{
      const result = await client.query(`SELECT e.id,e.request_id,e.invoice_id,i.invoice_number,
          e.exception_type,e.currency_code,e.status,e.created_at,e.resolution_reason,
          to_char(e.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at,
          u.display_name AS nurse_name,d.distance_m IS NOT NULL AS has_distance
        FROM billing_exceptions e JOIN invoices i ON i.id=e.invoice_id
        JOIN request_assignments a ON a.id=e.assignment_id JOIN nurses n ON n.id=a.nurse_id
        JOIN users u ON u.id=n.user_id LEFT JOIN assignment_travel_distances d ON d.assignment_id=a.id
        WHERE $1::timestamptz IS NULL OR (e.created_at,e.id)<($1::timestamptz,$2::uuid)
        ORDER BY e.created_at DESC,e.id DESC LIMIT $3`,[page.cursor?.at??null,page.cursor?.id??null,page.limit+1]);
      if (result.rows.length) {
        await client.query(`INSERT INTO audit_log(actor_user_id,action,target_type,target_id)
          VALUES($1,'billing.exceptions_viewed','billing_exception',$2)`,[actor,result.rows[0].id]);
      }
      return makePage(result.rows,page.limit,BILLING_EXCEPTIONS_SCOPE);
    });
  }

  resolve(actor: string, id: string, action: Resolution, reason: string, key: string) {
    const note = reason.trim();
    if (!note || note.length>500) invalid('BILLING_RESOLUTION_REASON_REQUIRED');
    return this.db.transaction(async client=>{
      const target = (await client.query('SELECT request_id FROM billing_exceptions WHERE id=$1',[id])).rows[0];
      if (!target) missing();
      await client.query('SELECT id FROM care_requests WHERE id=$1 FOR UPDATE',[target.request_id]);
      const row = (await client.query(`SELECT e.*,a.nurse_id,i.status AS invoice_status,
        i.subtotal,i.discount_amount,i.tax_amount,i.total_amount,i.distance_fee,
        d.distance_m FROM billing_exceptions e JOIN request_assignments a ON a.id=e.assignment_id
        JOIN invoices i ON i.id=e.invoice_id LEFT JOIN assignment_travel_distances d ON d.assignment_id=e.assignment_id
        WHERE e.id=$1 FOR UPDATE OF i,e`,[id])).rows[0];
      if (!row) missing();
      const status = action==='WAIVE' ? 'WAIVED' : 'RESOLVED';
      if (row.status!=='OPEN') {
        if (row.idempotency_key===key && row.status===status && row.resolution_reason===note) {
          return {id,status,replayed:true};
        }
        conflict('BILLING_EXCEPTION_ALREADY_RESOLVED');
      }
      if (row.invoice_status==='VOID') conflict('INVOICE_NOT_COLLECTIBLE');
      let ledgerTransactionId: string|null=null;
      if (action==='VERIFIED_DISTANCE') {
        if (row.distance_m==null) conflict('BILLING_DISTANCE_EVIDENCE_REQUIRED');
        ledgerTransactionId = await this.applyCorrection(client,actor,row,travelCorrection({
          ...row,distanceMeters:row.distance_m,
        }));
      } else if (row.distance_m!=null) {
        // The adopted pricing policy charges verified distance. This closure confirms there is
        // no documented basis for a travel charge and makes no ledger entry.
        conflict('BILLING_TRAVEL_WAIVER_NOT_ALLOWED');
      }
      await client.query(`UPDATE billing_exceptions SET status=$2,resolved_at=statement_timestamp(),
        resolved_by_user_id=$3,resolution_reason=$4,idempotency_key=$5,resolved_distance_m=$6,ledger_transaction_id=$7
        WHERE id=$1`,[id,status,actor,note,key,action==='VERIFIED_DISTANCE'?row.distance_m:null,ledgerTransactionId]);
      await client.query(`INSERT INTO audit_log(actor_user_id,action,target_type,target_id,detail)
        VALUES($1,'billing.exception_resolved','billing_exception',$2,$3::jsonb)`,
      [actor,id,JSON.stringify({status,reason:note,invoiceId:row.invoice_id,ledgerTransactionId,currencyCode:row.currency_code})]);
      return {id,status,replayed:false};
    });
  }

  private async applyCorrection(
    client: PoolClient, actor: string, row:{id:string;invoice_id:string;request_id:string;nurse_id:string;currency_code:string},
    change: Correction,
  ) {
    if (!change.distance) return null;
    await client.query(`SELECT id FROM nurse_financial_currency_accounts WHERE
      nurse_id=$1 AND currency_code=$2 FOR UPDATE`,[row.nurse_id,row.currency_code]);
    const legs: LedgerLegInput[] = [
      {accountId:`NURSE_PAYABLE:${row.nurse_id}`,debitAmount:0,creditAmount:change.distance},
    ];
    if (change.due>0) legs.push({accountId:'PATIENT_RECEIVABLE',debitAmount:change.due,creditAmount:0});
    if (change.tax>0) legs.push({accountId:'TAX_PAYABLE',debitAmount:0,creditAmount:change.tax});
    if (change.rounding!==0) legs.push({accountId:'ROUNDING_ADJUSTMENTS',
      debitAmount:Math.max(0,-change.rounding),creditAmount:Math.max(0,change.rounding)});
    const transaction = await this.ledger.postTransaction(client,{
      transactionType:'INVOICE_TRAVEL_ADJUSTMENT',referenceType:'INVOICE',referenceId:row.invoice_id,
      idempotencyKey:`billing-travel:${row.id}`,currencyCode:row.currency_code,actorUserId:actor,legs,
    });
    await client.query(`INSERT INTO invoice_lines(invoice_id,line_type,description_ar,unit_amount,line_amount)
      SELECT $1,item.kind,item.label,item.amount,item.amount
      FROM (VALUES ('DISTANCE','بدل مسافة مثبت بعد المراجعة',$2::numeric),('TAX','تعديل ضريبة بدل المسافة',$3::numeric),
        ('ADJUSTMENT','تعديل تقريب بدل المسافة',$4::numeric)) item(kind,label,amount) WHERE item.amount<>0`,
    [row.invoice_id,change.distance,change.tax,change.rounding]);
    const invoice = (await client.query(`UPDATE invoices SET distance_fee=distance_fee+$2::numeric,
      tax_amount=tax_amount+$3::numeric,total_amount=total_amount+$4::numeric,version=version+1,
      status=CASE WHEN paid_amount=total_amount+tip_amount+$4::numeric THEN 'PAID'
        WHEN paid_amount>0 THEN 'PARTIALLY_PAID' ELSE 'ISSUED' END,
      paid_at=CASE WHEN paid_amount=total_amount+tip_amount+$4::numeric THEN paid_at ELSE NULL END
      WHERE id=$1 RETURNING status`,[row.invoice_id,change.distance,change.tax,change.due])).rows[0];
    await client.query(`UPDATE care_requests SET distance_fee=distance_fee+$2::numeric,tax_amount=tax_amount+$3::numeric,
      amount_due=amount_due+$4::numeric,nurse_earning=nurse_earning+$2::numeric,
      owed_to_company=owed_to_company+$4::numeric-$2::numeric,payment_status=$5,
      paid_at=CASE WHEN $5='PAID' THEN paid_at ELSE NULL END WHERE id=$1`,
    [row.request_id,change.distance,change.tax,change.due,
      invoice.status==='PAID'?'PAID':invoice.status==='PARTIALLY_PAID'?'PARTIAL':'DUE']);
    await client.query('SELECT recompute_nurse_financial_eligibility($1,$2)',[row.nurse_id,row.currency_code]);
    return transaction.transactionId;
  }
}
