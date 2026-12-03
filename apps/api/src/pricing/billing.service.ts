import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { LedgerService, fromMinor, toMinor, type LedgerLegInput } from '../wallet/ledger.service.js';
import { assertCashCurrency } from './cash-currency.js';
import { FinancialReservationsService } from '../wallet/financial-reservations.service.js';
import { DuesService, type Q } from './fees.service.js';
import { ReferralService } from './referral.service.js';
import { buildNotificationPayload } from '../notifications/notification-routing.js';

export interface FinalBill {
  timeGross: number;
  gross: number;
  discount: number;
  surcharge: number;
  distanceFee: number;
  tax: number;
  due: number;
  commission: number;
  nurseEarning: number;
  minutes: number;
}

const positiveLeg = (accountId: string, debit: number, credit: number): LedgerLegInput | null =>
  debit > 0 || credit > 0 ? { accountId, debitAmount: debit, creditAmount: credit } : null;

@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name);
  constructor(
    private readonly ledger: LedgerService,
    private readonly dues: DuesService,
    private readonly referrals: ReferralService,
    private readonly reservations: FinancialReservationsService = new FinancialReservationsService(),
  ) {}

  async issueInvoice(
    client: PoolClient,
    requestId: string,
    visitId: string,
    nurseId: string,
    currencyCode: string,
    bill: FinalBill,
    pricingSnapshot: Record<string, unknown>,
  ) {
    const items = await client.query(`SELECT cri.id,cri.quantity,cri.performed_quantity,cri.unit_price,
      cri.item_status,cri.status_reason,s.title_ar
      FROM care_request_items cri JOIN services s ON s.id=cri.service_id
      WHERE cri.request_id=$1 ORDER BY cri.created_at,cri.id FOR UPDATE OF cri`, [requestId]);
    if (!items.rowCount || items.rows.some(item => item.item_status === 'PENDING')) {
      throw new ConflictException({ code: 'REQUEST_ITEMS_REQUIRE_OUTCOME' });
    }
    if (!items.rows.some(item => item.item_status === 'COMPLETED')) {
      throw new ConflictException({ code: 'NO_SERVICE_ITEM_COMPLETED' });
    }

    const existing = await client.query('SELECT * FROM invoices WHERE request_id=$1', [requestId]);
    if (existing.rowCount) return { invoice: existing.rows[0], replayed: true };

    const invoice = (await client.query(`INSERT INTO invoices(
      request_id,visit_id,status,currency_code,subtotal,discount_amount,surcharge_amount,
      distance_fee,tax_amount,total_amount,pricing_snapshot
    ) VALUES($1,$2,CASE WHEN $9::numeric=0 THEN 'PAID' ELSE 'ISSUED' END,$3,$4,$5,$6,$7,$8,$9,$10::jsonb) RETURNING *`,
    [requestId,visitId,currencyCode,bill.gross,bill.discount,bill.surcharge,bill.distanceFee,
      bill.tax,bill.due,JSON.stringify(pricingSnapshot)])).rows[0];

    let itemBaseTotal = 0;
    for (const item of items.rows.filter(row => row.item_status === 'COMPLETED')) {
      const lineAmount = Number(item.unit_price) * Number(item.performed_quantity);
      itemBaseTotal += lineAmount;
      await client.query(`INSERT INTO invoice_lines(
        invoice_id,request_item_id,line_type,description_ar,quantity,unit_amount,line_amount
      ) VALUES($1,$2,'SERVICE',$3,$4,$5,$6)`,
      [invoice.id,item.id,item.title_ar,item.performed_quantity,item.unit_price,lineAmount]);
    }
    if (bill.timeGross !== itemBaseTotal) {
      await client.query(`INSERT INTO invoice_lines(invoice_id,line_type,description_ar,unit_amount,line_amount)
        VALUES($1,'ADJUSTMENT','تسوية مدة الخدمة',$2,$2)`, [invoice.id,bill.timeGross-itemBaseTotal]);
    }
    const extraLines: Array<[string,string,number]> = [
      ['SURCHARGE','رسوم إضافية',bill.surcharge], ['DISTANCE','بدل المسافة',bill.distanceFee],
      ['DISCOUNT','الخصم',-bill.discount], ['TAX','الضريبة',bill.tax],
    ];
    for (const [type,description,amount] of extraLines) {
      if (amount === 0) continue;
      await client.query(`INSERT INTO invoice_lines(invoice_id,line_type,description_ar,unit_amount,line_amount)
        VALUES($1,$2,$3,$4,$4)`, [invoice.id,type,description,amount]);
    }

    const legs: LedgerLegInput[] = [];
    const add = (leg: LedgerLegInput | null) => { if (leg) legs.push(leg); };
    add(positiveLeg('PATIENT_RECEIVABLE',bill.due,0));
    add(positiveLeg('DISCOUNTS_EXPENSE',bill.discount,0));
    add(positiveLeg('COMMISSION_REVENUE',0,bill.commission));
    add(positiveLeg('TAX_PAYABLE',0,bill.tax));
    add(positiveLeg(`NURSE_PAYABLE:${nurseId}`,0,bill.nurseEarning));
    const debit = toMinor(bill.due) + toMinor(bill.discount);
    const credit = toMinor(bill.commission) + toMinor(bill.tax) + toMinor(bill.nurseEarning);
    // The request's immutable pricing snapshot is the approved cash rounding
    // policy for this currency. Permit only that exact calculated increment;
    // a difference in commission, tax or nurse earnings can never consume it.
    const unrounded=toMinor(bill.gross)-toMinor(bill.discount)+toMinor(bill.distanceFee)+toMinor(bill.tax);
    const roundingPolicy=pricingSnapshot.roundingStep??pricingSnapshot.rounding_step;
    const roundingStep=roundingPolicy===undefined ? 0n : toMinor(String(roundingPolicy));
    const expectedDue=roundingStep>0n ? ((unrounded+roundingStep-1n)/roundingStep)*roundingStep : unrounded;
    const allowedRounding=expectedDue-unrounded;
    if (unrounded<0n || toMinor(bill.due)!==expectedDue || debit-credit!==allowedRounding) {
      this.logger.error({ code:'BILLING_INVARIANT_VIOLATION',visitId,requestId,currencyCode,
        debit:fromMinor(debit),credit:fromMinor(credit) });
      throw new ConflictException({ code:'BILLING_INVARIANT_VIOLATION',visitId,requestId });
    }
    if (allowedRounding>0n) add({accountId:'ROUNDING_ADJUSTMENTS',
      debitAmount:0,creditAmount:fromMinor(allowedRounding)});
    if (legs.length) await this.ledger.postTransaction(client, {
      transactionType: 'INVOICE_ISSUED',referenceType: 'INVOICE',referenceId: invoice.id,
      idempotencyKey: `invoice:${requestId}`,currencyCode,legs,
    });

    await this.reservations.commitForInvoice(client, this.ledger, requestId, invoice.id, bill.commission, currencyCode);
    return { invoice, replayed: false };
  }

  /**
   * BUG-013: Explicit operational closure when all visit items are non-COMPLETED
   * (e.g., medical inability or patient refusal) so nurses never have to fabricate completion.
   */
  async settleNoServiceVisit(
    client: PoolClient,
    input: {
      requestId: string;
      visitId: string;
      nurseId: string;
      currencyCode: string;
      actorUserId: string;
      reason: string;
    },
  ) {
    const released = await this.reservations.releaseForRequest(
      client,
      input.requestId,
      'NO_SERVICE_DELIVERED',
      input.actorUserId,
      (await client.query('SELECT assignment_id FROM visits WHERE id=$1',[input.visitId])).rows[0]?.assignment_id,
    );
    await client.query(
      `UPDATE care_requests
       SET gross_amount = 0,
           discount_amount = 0,
           surcharge_amount = 0,
           distance_fee = 0,
           tax_amount = 0,
           amount_due = 0,
           commission_amount = 0,
           nurse_earning = 0,
           owed_to_company = 0,
           payment_status = 'PAID',
           billed_at = statement_timestamp()
       WHERE id = $1`,
      [input.requestId],
    );
    await client.query(
      `INSERT INTO audit_log(actor_user_id, action, target_type, target_id, detail)
       VALUES($1, 'visit.no_service_settled', 'care_request', $2, $3::jsonb)`,
      [
        input.actorUserId,
        input.requestId,
        JSON.stringify({
          visitId: input.visitId,
          nurseId: input.nurseId,
          reason: input.reason,
          currencyCode: input.currencyCode,
          releasedReservationCount: released.releasedCount,
        }),
      ],
    );
    return { noServiceSettled: true, released };
  }

  async collectCash(
    client: PoolClient,
    nurseUserId: string,
    requestId: string,
    amount: number,
    idempotencyKey: string,
  ) {
    if (!idempotencyKey || idempotencyKey.length > 128) {
      throw new BadRequestException({ code: 'IDEMPOTENCY_KEY_REQUIRED' });
    }
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > 1_000_000_000) {
      throw new BadRequestException({code:'INVALID_CASH_COLLECTION_AMOUNT'});
    }
    const digest = createHash('sha256').update(JSON.stringify({ requestId, amount })).digest('hex');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
      [`payment.collection:${nurseUserId}:${idempotencyKey}`]);
    const existing = await client.query(`SELECT cc.*,i.status AS invoice_status,i.id AS invoice_id,i.version AS invoice_version,i.currency_code,
      i.total_amount+i.tip_amount-i.paid_amount AS remaining
      FROM cash_collections cc JOIN invoices i ON i.visit_id=cc.visit_id
      JOIN nurses n ON n.id=cc.collector_nurse_id
      WHERE n.user_id=$1 AND cc.idempotency_key=$2`, [nurseUserId,idempotencyKey]);
    if (existing.rowCount) {
      if (existing.rows[0].payload_digest !== digest) throw new ConflictException({ code: 'FINANCIAL_IDEMPOTENCY_KEY_REUSED' });
      const previous=existing.rows[0];
      return { ...previous,status:previous.invoice_status,remaining:Number(previous.remaining),
        change:Number(previous.change_amount), paymentId:previous.id, invoiceId:previous.invoice_id,
        invoiceVersion:previous.invoice_version, currencyCode:previous.currency_code, replayed:true };
    }

    const request=await client.query(`
      SELECT r.id FROM care_requests r WHERE r.id=$1 AND EXISTS (
        SELECT 1 FROM request_assignments a JOIN nurses n ON n.id=a.nurse_id
        WHERE a.request_id=r.id AND n.user_id=$2
      ) FOR UPDATE OF r
    `,[requestId,nurseUserId]);
    if (!request.rowCount) throw new ConflictException({code:'INVOICE_NOT_COLLECTIBLE'});
    const row = (await client.query(`SELECT i.*,cr.requester_user_id,n.id AS nurse_id,v.id AS visit_id
      FROM invoices i JOIN care_requests cr ON cr.id=i.request_id
      JOIN visits v ON v.id=i.visit_id JOIN request_assignments a ON a.id=v.assignment_id
      JOIN nurses n ON n.id=a.nurse_id
      WHERE i.request_id=$1 AND n.user_id=$2 AND cr.status='COMPLETED' AND i.status<>'VOID'
      FOR UPDATE OF i`, [requestId,nurseUserId])).rows[0];
    if (!row) throw new ConflictException({ code: 'INVOICE_NOT_COLLECTIBLE' });
    assertCashCurrency(row.currency_code);
    if (row.status === 'PAID') throw new ConflictException({ code: 'ALREADY_PAID' });

    const payable = toMinor(row.total_amount)+toMinor(row.tip_amount);
    const previouslyPaid=toMinor(row.paid_amount);
    if (payable % 100n !== 0n || previouslyPaid % 100n !== 0n) {
      throw new ConflictException({code:'HISTORICAL_INVOICE_PRECISION_UNSUPPORTED'});
    }
    const remainingBefore = payable-previouslyPaid;
    if (remainingBefore<=0n) throw new ConflictException({code:'ALREADY_PAID'});
    const received=toMinor(amount);
    const appliedMinor = received<remainingBefore ? received : remainingBefore;
    const paidMinor = previouslyPaid+appliedMinor;
    const applied=fromMinor(appliedMinor);
    const change=fromMinor(received-appliedMinor);
    const paidAmount=fromMinor(paidMinor);
    const remaining=Number(fromMinor(payable-paidMinor));
    const status = paidMinor === payable ? 'PAID' : 'PARTIALLY_PAID';

    const previousPosition = (await client.query(`SELECT settlement_required
      FROM nurse_financial_currency_accounts WHERE nurse_id=$1 AND currency_code=$2 FOR UPDATE`,
    [row.nurse_id,row.currency_code])).rows[0];
    const transaction = await this.ledger.postTransaction(client, {
      transactionType: 'CASH_COLLECTION',referenceType: 'INVOICE',referenceId: row.id,
      idempotencyKey: `collection:${row.nurse_id}:${idempotencyKey}`,currencyCode: row.currency_code,
      actorUserId: nurseUserId,
      legs: [
        { accountId: `CASH_HELD_BY_NURSE:${row.nurse_id}`,debitAmount: applied,creditAmount: 0 },
        { accountId: 'PATIENT_RECEIVABLE',debitAmount: 0,creditAmount: applied },
      ],
    });
    const collection = (await client.query(`INSERT INTO cash_collections(
      visit_id,collector_nurse_id,amount,idempotency_key,payload_digest,
      received_amount,applied_amount,change_amount,transaction_id,status
    ) VALUES($1,$2,$3,$4,$5,$6,$3,$7,$8,'CONFIRMED') RETURNING *`,
    [row.visit_id,row.nurse_id,applied,idempotencyKey,digest,amount,change,transaction.transactionId])).rows[0];
    await client.query(`UPDATE invoices SET status=$2,paid_amount=$3,
      paid_at=CASE WHEN $2='PAID' THEN statement_timestamp() ELSE NULL END,version=version+1
      WHERE id=$1`, [row.id,status,paidAmount]);
    await client.query(`UPDATE care_requests SET payment_status=$2,
      paid_at=CASE WHEN $2='PAID' THEN statement_timestamp() ELSE NULL END,version=version+1,updated_at=statement_timestamp()
      WHERE id=$1`, [requestId,status === 'PAID' ? 'PAID' : 'PARTIAL']);
    const financiallyBlocked = await this.dues.enforce(client,row.nurse_id,row.currency_code);
    if (previousPosition && financiallyBlocked !== previousPosition.settlement_required) {
      const eventType = 'financial.eligibility_changed';
      await client.query(`INSERT INTO outbox_events(event_type,aggregate_id,payload) VALUES($1,$2,$3::jsonb)`,
        [eventType,row.nurse_id,JSON.stringify(buildNotificationPayload({
          eventType, recipientUserId:nurseUserId, recipientRole:'NURSE', skipPush:true,
          extra:{currencyCode:row.currency_code, blocked:financiallyBlocked},
        }))]);
    }
    if (status === 'PAID') {
      await this.referrals.rewardIfFirstPaid(client,row.requester_user_id);
    }
    await client.query(`INSERT INTO request_events(request_id,actor_user_id,event_type,payload)
      VALUES($1,$2,$3,$4::jsonb)`, [requestId,nurseUserId,`payment.${status.toLowerCase()}`,
      JSON.stringify({received:amount,applied,change,remaining,collectionId:collection.id})]);
    await client.query(`INSERT INTO outbox_events(event_type,aggregate_id,payload)
      VALUES($1,$2,$3::jsonb)`, [`payment.${status.toLowerCase()}`,requestId,
      JSON.stringify(buildNotificationPayload({
        eventType: `payment.${status.toLowerCase()}`,
        recipientUserId: row.requester_user_id,
        recipientRole: 'PATIENT',
        targetApp: 'PATIENT_APP',
        requestId,
      }))]);
    return { ...collection,status,remaining,change:Number(change), paymentId:collection.id,
      invoiceId:row.id, invoiceVersion:Number(row.version)+1, currencyCode:row.currency_code, replayed:false };
  }

  async collectionStatus(runner: Q, nurseUserId: string, requestId: string, key: string) {
    if (!key || key.length > 128) throw new BadRequestException({code:'IDEMPOTENCY_KEY_REQUIRED'});
    const row = (await runner.query(`SELECT i.id AS invoice_id, i.version, i.currency_code, i.status,
      greatest(0,i.total_amount+i.tip_amount-i.paid_amount) AS remaining,
      cc.id AS payment_id, cc.received_amount, cc.change_amount
      FROM invoices i JOIN visits v ON v.id=i.visit_id
      JOIN request_assignments a ON a.id=v.assignment_id JOIN nurses n ON n.id=a.nurse_id
      LEFT JOIN cash_collections cc ON cc.visit_id=v.id AND cc.collector_nurse_id=n.id AND cc.idempotency_key=$3
      WHERE i.request_id=$1 AND n.user_id=$2`, [requestId,nurseUserId,key])).rows[0];
    if (!row) throw new ConflictException({code:'INVOICE_NOT_COLLECTIBLE'});
    return {found: Boolean(row.payment_id), paymentId:row.payment_id, invoiceId:row.invoice_id,
      invoiceVersion:row.version, currencyCode:row.currency_code, status:row.status,
      remaining:row.remaining, receivedAmount:row.received_amount, change:row.change_amount};
  }

  async setTip(
    client: PoolClient,
    patientUserId: string,
    requestId: string,
    amount: number,
    idempotencyKey: string,
  ) {
    if (!idempotencyKey || idempotencyKey.length > 128) {
      throw new BadRequestException({ code: 'IDEMPOTENCY_KEY_REQUIRED' });
    }
    await client.query('SELECT id FROM care_requests WHERE id=$1 AND requester_user_id=$2 FOR UPDATE',[requestId,patientUserId]);
    const row = (await client.query(`SELECT i.*,cr.requester_user_id,a.nurse_id,n.user_id AS nurse_user_id
      FROM invoices i JOIN care_requests cr ON cr.id=i.request_id
      JOIN visits v ON v.id=i.visit_id JOIN request_assignments a ON a.id=v.assignment_id
      JOIN nurses n ON n.id=a.nurse_id
      WHERE i.request_id=$1 AND cr.requester_user_id=$2 AND cr.status='COMPLETED' AND i.status<>'VOID'
      FOR UPDATE OF i`, [requestId,patientUserId])).rows[0];
    if (!row) throw new ConflictException({ code: 'INVOICE_NOT_FOUND' });
    assertCashCurrency(row.currency_code);
    if (row.status === 'PAID') throw new ConflictException({ code: 'ALREADY_PAID' });
    if (Number(row.tip_amount) > 0) {
      if (Number(row.tip_amount) === amount) return {tip:amount,replayed:true};
      throw new ConflictException({ code: 'TIP_ALREADY_SET' });
    }
    if (amount > 0) {
      await this.ledger.postTransaction(client, {
        transactionType:'TIP_ADDED',referenceType:'INVOICE',referenceId:row.id,
        idempotencyKey:`tip:${patientUserId}:${idempotencyKey}`,currencyCode:row.currency_code,
        actorUserId:patientUserId,
        legs:[
          {accountId:'PATIENT_RECEIVABLE',debitAmount:amount,creditAmount:0},
          {accountId:`NURSE_PAYABLE:${row.nurse_id}`,debitAmount:0,creditAmount:amount},
        ],
      });
      await client.query(`INSERT INTO invoice_lines(invoice_id,line_type,description_ar,unit_amount,line_amount)
        VALUES($1,'TIP','إكرامية للممرض',$2,$2)`, [row.id,amount]);
    }
    await client.query('UPDATE invoices SET tip_amount=$2,version=version+1 WHERE id=$1', [row.id,amount]);
    await client.query('UPDATE care_requests SET tip_amount=$2,updated_at=statement_timestamp() WHERE id=$1', [requestId,amount]);
    await client.query(`INSERT INTO outbox_events(event_type,aggregate_id,payload)
      VALUES('payment.tip',$1,$2::jsonb)`, [requestId, JSON.stringify(buildNotificationPayload({
      eventType: 'payment.tip',
      recipientUserId: row.nurse_user_id,
      recipientRole: 'NURSE',
      targetApp: 'NURSE_APP',
      requestId,
      extra: { tipAmount: amount },
    }))]);
    return {tip:amount,replayed:false};
  }
}
