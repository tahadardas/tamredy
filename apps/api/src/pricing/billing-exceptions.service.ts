import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { conflict, invalid, missing } from '../common/errors.js';
import { DbService } from '../db/db.service.js';
import { makePage, type PageArgs } from '../common/pagination.js';
import { LedgerService, type LedgerLegInput } from '../wallet/ledger.service.js';
import { distanceFeeFor, ruleFromRow, type FeeSettings } from './pricing.js';
import { buildNotificationPayload } from '../notifications/notification-routing.js';
import { DuesService } from './fees.service.js';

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
export interface ResolveBillingException {
  action: Resolution;
  reason: string;
  idempotencyKey: string;
  expectedExceptionVersion: number;
  expectedInvoiceVersion: number;
  expectedEvidenceDigest?: string;
}
interface TravelEvidence {
  source: 'ASSIGNMENT_SNAPSHOT'|'TRUSTED_DEPARTURE';
  reference: string;
  distanceMeters: number;
  method: 'GEODESIC_ROAD_FACTOR';
  roadFactor: number;
  digest: string;
}
interface EvidenceRow {
  evidence_source: TravelEvidence['source'];
  evidence_reference: string;
  distance_m: number;
  road_factor: number;
}
interface BillingExceptionRow {
  id:string; request_id:string; assignment_id:string; invoice_id:string; currency_code:string;
  nurse_id:string; nurse_user_id:string; requester_user_id:string;
  status:'OPEN'|'WAIVED'|'RESOLVED'; version:number; invoice_version:number; invoice_status:string;
  idempotency_key:string|null; resolution_digest:string|null; pricing_snapshot:Record<string,unknown>;
  subtotal:string; discount_amount:string; tax_amount:string; total_amount:string; distance_fee:string;
}
const digest = (fields:unknown[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');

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
  constructor(private readonly db: DbService, private readonly ledger: LedgerService,
    private readonly dues: DuesService = new DuesService()) {}

  async list(actor: string, page: PageArgs) {
    return this.db.transaction(async client=>{
      const result = await client.query(`SELECT e.id,e.request_id,e.invoice_id,i.invoice_number,
          e.exception_type,e.currency_code,e.status,e.created_at,e.resolution_reason,
          to_char(e.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at,
          u.display_name AS nurse_name
        FROM billing_exceptions e JOIN invoices i ON i.id=e.invoice_id
        JOIN request_assignments a ON a.id=e.assignment_id JOIN nurses n ON n.id=a.nurse_id
        JOIN users u ON u.id=n.user_id
        WHERE $1::timestamptz IS NULL OR (e.created_at,e.id)<($1::timestamptz,$2::uuid)
        ORDER BY e.created_at DESC,e.id DESC LIMIT $3`,[page.cursor?.at??null,page.cursor?.id??null,page.limit+1]);
      if (result.rows.length) {
        await client.query(`INSERT INTO audit_log(actor_user_id,action,target_type,target_id)
          VALUES($1,'billing.exceptions_viewed','billing_exception',$2)`,[actor,result.rows[0].id]);
      }
      return makePage(result.rows,page.limit,BILLING_EXCEPTIONS_SCOPE);
    });
  }

  private async evidence(client: PoolClient, assignmentId: string): Promise<TravelEvidence | null> {
    const row=(await client.query<EvidenceRow>(`WITH evidence AS (
      SELECT 'ASSIGNMENT_SNAPSHOT' AS evidence_source,d.assignment_id::text AS evidence_reference,
        d.distance_m,(d.snapshot->>'roadFactor')::float8 AS road_factor,1 AS priority
      FROM assignment_travel_distances d
      WHERE d.assignment_id=$1 AND d.snapshot->>'assignmentId'=$1::text
        AND d.snapshot->>'calculationMethod'='GEODESIC_ROAD_FACTOR'
        AND d.snapshot->>'distanceMeters'=d.distance_m::text
        AND jsonb_typeof(d.snapshot->'roadFactor')='number'
      UNION ALL
      SELECT 'TRUSTED_DEPARTURE',t.id::text,
        CASE WHEN (t.payload->>'distanceMeters') ~ '^[0-9]{1,8}$' THEN (t.payload->>'distanceMeters')::integer END,
        (t.payload->>'roadFactor')::float8,2
      FROM request_assignments a JOIN nurses n ON n.id=a.nurse_id
      JOIN request_events t ON t.request_id=a.request_id AND t.actor_user_id=n.user_id
      WHERE a.id=$1 AND a.departed_at IS NOT NULL AND t.event_type='billing.travel_departure_evidence_recorded'
        AND t.payload->>'assignmentId'=$1::text AND t.payload->>'calculationMethod'='GEODESIC_ROAD_FACTOR'
        AND jsonb_typeof(t.payload->'roadFactor')='number'
    )
    SELECT evidence_source,evidence_reference,distance_m,road_factor FROM evidence
    WHERE distance_m IS NOT NULL AND road_factor>0 ORDER BY priority,evidence_reference LIMIT 1`,[assignmentId])).rows[0];
    return row ? {
      source:row.evidence_source,reference:row.evidence_reference,distanceMeters:row.distance_m,
      method:'GEODESIC_ROAD_FACTOR',roadFactor:row.road_factor,
      digest:digest([assignmentId,row.evidence_source,row.evidence_reference,row.distance_m,row.road_factor]),
    } : null;
  }

  private async readException(client:PoolClient,id:string,lock=false) {
    return (await client.query<BillingExceptionRow>(`SELECT e.*,a.nurse_id,n.user_id AS nurse_user_id,r.requester_user_id,
      i.version AS invoice_version,i.status AS invoice_status,i.subtotal,i.discount_amount,i.tax_amount,i.total_amount,i.distance_fee
      FROM billing_exceptions e JOIN request_assignments a ON a.id=e.assignment_id JOIN nurses n ON n.id=a.nurse_id
      JOIN invoices i ON i.id=e.invoice_id JOIN care_requests r ON r.id=e.request_id
      WHERE e.id=$1 ${lock?'FOR UPDATE OF e,i':''}`,[id])).rows[0];
  }

  async review(actor: string, id: string) {
    return this.db.transaction(async client=>{
      const row=await this.readException(client,id);
      if (!row) missing();
      const fees=(row.pricing_snapshot.fees??{}) as Partial<FeeSettings>;
      const evidence=row.status==='OPEN' ? await this.evidence(client,row.assignment_id) : null;
      const preview=evidence ? travelCorrection({...row,distanceMeters:evidence.distanceMeters}) : null;
      const reviewedEvidence=(await client.query(`SELECT evidence_source,distance_m,reviewed_at,reason
        FROM billing_travel_evidence WHERE billing_exception_id=$1`,[id])).rows[0]??null;
      await client.query(`INSERT INTO audit_log(actor_user_id,action,target_type,target_id)
        VALUES($1,'billing.exception_evidence_viewed','billing_exception',$2)`,[actor,id]);
      return {id,status:row.status,currencyCode:row.currency_code,exceptionVersion:row.version,
        invoiceVersion:row.invoice_version,evidence,preview,reviewedEvidence,
        pricingPolicy:{distanceEnabled:fees.distanceEnabled??false,freeKm:fees.freeKm??null,perKm:fees.perKm??null,
          maxDistanceFee:fees.maxDistanceFee??null,taxEnabled:fees.taxEnabled??false,taxPercent:fees.taxPercent??null,
          roundingStep:ruleFromRow(row.pricing_snapshot).roundingStep}};
    });
  }

  resolve(actor: string, id: string, input: ResolveBillingException) {
    const {action,idempotencyKey:key,expectedExceptionVersion,expectedInvoiceVersion,expectedEvidenceDigest}=input;
    const note=input.reason.trim();
    if (!note || note.length>500) invalid('BILLING_RESOLUTION_REASON_REQUIRED');
    const resolutionDigest=digest([actor,action,note,expectedExceptionVersion,expectedInvoiceVersion,expectedEvidenceDigest??null]);
    return this.db.transaction(async client=>{
      const target = (await client.query('SELECT request_id FROM billing_exceptions WHERE id=$1',[id])).rows[0];
      if (!target) missing();
      await client.query('SELECT id FROM care_requests WHERE id=$1 FOR UPDATE',[target.request_id]);
      const row = await this.readException(client,id,true);
      if (!row) missing();
      const status = action==='WAIVE' ? 'WAIVED' : 'RESOLVED';
      if (row.status!=='OPEN') {
        if (row.idempotency_key===key && row.resolution_digest===resolutionDigest) return {id,status,replayed:true};
        if (row.idempotency_key===key) conflict('IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD');
        conflict('BILLING_EXCEPTION_ALREADY_RESOLVED');
      }
      if (row.version!==expectedExceptionVersion || row.invoice_version!==expectedInvoiceVersion) conflict('BILLING_VERSION_CONFLICT');
      if (row.invoice_status==='VOID') conflict('INVOICE_NOT_COLLECTIBLE');
      const evidence=await this.evidence(client,row.assignment_id);
      let ledgerTransactionId: string|null=null;
      if (action==='VERIFIED_DISTANCE') {
        if (!evidence) conflict('BILLING_DISTANCE_EVIDENCE_REQUIRED');
        if (evidence.digest!==expectedEvidenceDigest) conflict('BILLING_VERSION_CONFLICT');
        await client.query(`INSERT INTO billing_travel_evidence(billing_exception_id,assignment_id,evidence_source,distance_m,
          evidence_reference,evidence_digest,reviewed_by,reason) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id,row.assignment_id,evidence.source,evidence.distanceMeters,evidence.reference,evidence.digest,actor,note]);
        ledgerTransactionId = await this.applyCorrection(client,actor,row,travelCorrection({
          ...row,distanceMeters:evidence.distanceMeters,
        }));
      } else if (evidence) {
        conflict('BILLING_TRAVEL_WAIVER_NOT_ALLOWED');
      }
      await client.query(`UPDATE billing_exceptions SET status=$2,resolved_at=statement_timestamp(),
        resolved_by_user_id=$3,resolution_reason=$4,idempotency_key=$5,resolved_distance_m=$6,ledger_transaction_id=$7,
        resolution_digest=$8,version=version+1 WHERE id=$1`,
      [id,status,actor,note,key,action==='VERIFIED_DISTANCE'?evidence!.distanceMeters:null,ledgerTransactionId,resolutionDigest]);
      await client.query(`INSERT INTO audit_log(actor_user_id,action,target_type,target_id,detail)
        VALUES($1,'billing.exception_resolved','billing_exception',$2,$3::jsonb)`,
      [actor,id,JSON.stringify({status,reason:note,invoiceId:row.invoice_id,ledgerTransactionId,currencyCode:row.currency_code,
        evidenceDigest:evidence?.digest})]);
      return {id,status,replayed:false};
    });
  }

  private async applyCorrection(
    client: PoolClient, actor: string, row:{
      id:string; invoice_id:string; request_id:string; assignment_id:string; nurse_id:string;
      nurse_user_id:string; requester_user_id:string; currency_code:string;
    },
    change: Correction,
  ) {
    if (!change.distance) return null;
    const previousPosition=(await client.query<{settlement_required:boolean}>(`SELECT settlement_required
      FROM nurse_financial_currency_accounts WHERE nurse_id=$1 AND currency_code=$2 FOR UPDATE`,
    [row.nurse_id,row.currency_code])).rows[0];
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
    const invoice = (await client.query<{status:string;version:number}>(`UPDATE invoices SET distance_fee=distance_fee+$2::numeric,
      tax_amount=tax_amount+$3::numeric,total_amount=total_amount+$4::numeric,version=version+1,
      status=CASE WHEN paid_amount=total_amount+tip_amount+$4::numeric THEN 'PAID'
        WHEN paid_amount>0 THEN 'PARTIALLY_PAID' ELSE 'ISSUED' END,
      paid_at=CASE WHEN paid_amount=total_amount+tip_amount+$4::numeric THEN paid_at ELSE NULL END
      WHERE id=$1 RETURNING status,version`,[row.invoice_id,change.distance,change.tax,change.due])).rows[0]!;
    const paymentStatus=invoice.status==='PAID'?'PAID':invoice.status==='PARTIALLY_PAID'?'PARTIAL':'DUE';
    const request=(await client.query<{version:number}>(`UPDATE care_requests
      SET distance_fee=distance_fee+$2::numeric,tax_amount=tax_amount+$3::numeric,
        amount_due=amount_due+$4::numeric,nurse_earning=nurse_earning+$2::numeric,
        owed_to_company=owed_to_company+$4::numeric-$2::numeric,payment_status=$5,
        paid_at=CASE WHEN $5='PAID' THEN paid_at ELSE NULL END,
        version=version+1,updated_at=statement_timestamp()
      WHERE id=$1 RETURNING version`,[row.request_id,change.distance,change.tax,change.due,paymentStatus])).rows[0]!;
    const financiallyBlocked=await this.dues.enforce(client,row.nurse_id,row.currency_code);
    if (previousPosition && financiallyBlocked!==previousPosition.settlement_required) {
      const eventType='financial.eligibility_changed';
      await client.query(`INSERT INTO outbox_events(event_type,aggregate_id,payload) VALUES ($1,$2,$3::jsonb)`,
      [eventType,row.nurse_id,JSON.stringify(buildNotificationPayload({
        eventType,recipientUserId:row.nurse_user_id,recipientRole:'NURSE',skipPush:true,
        extra:{currencyCode:row.currency_code,blocked:financiallyBlocked},
      }))]);
    }
    const eventType='payment.invoice_adjusted';
    const payloads=[
      {userId:row.requester_user_id,role:'PATIENT',app:'PATIENT_APP'},
      {userId:row.nurse_user_id,role:'NURSE',app:'NURSE_APP'},
    ] as const;
    for (const recipient of payloads) {
      await client.query(`INSERT INTO outbox_events(event_type,aggregate_id,payload) VALUES($1,$2,$3::jsonb)`,
      [eventType,row.request_id,JSON.stringify(buildNotificationPayload({
        eventType,recipientUserId:recipient.userId,recipientRole:recipient.role,targetApp:recipient.app,
        requestId:row.request_id,assignmentId:row.assignment_id,entityVersion:request.version,skipPush:true,
        extra:{invoiceId:row.invoice_id,invoiceVersion:invoice.version,requestVersion:request.version,paymentStatus},
      }))]);
    }
    return transaction.transactionId;
  }
}
