import { Injectable } from '@nestjs/common';
import { FeeSettings, Tier } from './pricing.js';
import { loadCurrencyPositions } from '../nurses/nurse-financial-positions.js';

export type Q = { query: (sql: string, p?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> };

/** Reads the administrator's pricing settings. The values are snapshotted onto each request at creation,
 *  so changing a fee never alters an order already placed. */
@Injectable()
export class FeesService {
  async row(q: Q) { return (await q.query('SELECT * FROM pricing_settings WHERE id=1')).rows[0]; }

  async snapshot(q: Q): Promise<FeeSettings> {
    // Settings and the holiday calendar travel in one round trip.
    const s = (await q.query(`SELECT p.*, ARRAY(SELECT to_char(day,'YYYY-MM-DD') FROM holidays
      WHERE active AND day BETWEEN current_date-1 AND current_date+400) AS holiday_days
      FROM pricing_settings p WHERE p.id=1`)).rows[0];
    return {
      tz: s.tz, distanceEnabled: s.distance_enabled, freeKm: Number(s.free_km), perKm: Number(s.per_km), maxDistanceFee: Number(s.max_distance_fee),
      nightEnabled: s.night_enabled, nightStart: s.night_start, nightEnd: s.night_end, nightPercent: Number(s.night_percent),
      holidayEnabled: s.holiday_enabled, holidayPercent: Number(s.holiday_percent), weekendDays: (s.weekend_days ?? []).map(Number),
      holidays: s.holiday_days, stackSurcharges: s.stack_surcharges, taxEnabled: s.tax_enabled, taxPercent: Number(s.tax_percent), taxLabel: s.tax_label,
    };
  }

  async tiers(q: Q): Promise<Tier[]> {
    return (await q.query('SELECT min_reputation,min_reviews,commission_bps FROM commission_tiers WHERE active')).rows
      .map(t => ({ minReputation: Number(t.min_reputation), minReviews: Number(t.min_reviews), commissionBps: Number(t.commission_bps) }));
  }

  /** Bayesian average (prior weight 5) of patient stars, all time: a handful of 5s cannot beat a long good record. */
  async reputation(q: Q, nurseId: string): Promise<{ reputation: number; reviews: number }> {
    const r = (await q.query(`WITH g AS (SELECT coalesce(avg(stars),4)::float8 AS m FROM visit_reviews WHERE reviewer_role='PATIENT'),
      r AS (SELECT count(*)::int AS n,coalesce(sum(vr.stars),0)::float8 AS s FROM visit_reviews vr JOIN visits v ON v.id=vr.visit_id
        JOIN request_assignments a ON a.id=v.assignment_id WHERE a.nurse_id=$1 AND vr.reviewer_role='PATIENT')
      SELECT r.n AS reviews,((5*g.m)+r.s)/(5+r.n) AS reputation FROM g,r`, [nurseId])).rows[0];
    return { reputation: Number(r.reputation), reviews: Number(r.reviews) };
  }
}

export function currencyDues(row: Awaited<ReturnType<typeof loadCurrencyPositions>>[number] | undefined, currencyCode: string) {
  const zero = '0.00';
  return {
    currencyCode,
    cashHeld:row?.cash_held ?? zero,nursePayable:row?.nurse_payable ?? zero,
    owed:row?.outstanding_dues ?? zero,outstandingDues:row?.outstanding_dues ?? zero,
    settledFromNurse:row?.settled_from_nurse ?? zero,paidToNurse:row?.paid_to_nurse ?? zero,
    balance:row?.balance ?? zero,limit:row?.credit_limit ?? zero,
    availableCredit:row?.available_credit ?? zero,isLimitExceeded:row?.credit_limit_exceeded === true,
    reasonCodes:row?.reason_codes ?? ['FINANCIAL_SETUP_REQUIRED'],
    blocked:row ? row.reason_codes.length>0 : true,
  };
}

/** What each nurse owes the company, grouped by the currency recorded in the ledger. */
@Injectable()
export class DuesService {
  async balance(q: Q, nurseId: string, currencyCode: string) {
    const position = (await loadCurrencyPositions(q,nurseId)).find(row => row.currency_code === currencyCode);
    return currencyDues(position,currencyCode);
  }

  async balancesByCurrency(q: Q, nurseId: string) {
    return (await loadCurrencyPositions(q,nurseId)).map(row => currencyDues(row,row.currency_code));
  }

  /** Re-evaluate this currency without changing the nurse's availability intent. */
  async enforce(q: Q, nurseId: string, currencyCode: string): Promise<boolean> {
    const result = await q.query('SELECT recompute_nurse_financial_eligibility($1,$2) AS reasons',[nurseId,currencyCode]);
    return (result.rows[0]?.reasons ?? ['FINANCIAL_SETUP_REQUIRED']).length > 0;
  }
}
