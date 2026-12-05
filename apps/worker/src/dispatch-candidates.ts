import type pg from 'pg';
import { dispatchLocations, type LocationContext } from './live-location.ts';
import { perfStage } from '../../../packages/backend-policy/perf-trace.mjs';
import { nightPolicyEnabled } from './night-safety.ts';

interface Candidate {
  nurseId: string;
  reasons: string[];
  alreadyOffered: boolean;
  classification: 'ALREADY_OFFERED' | 'CHEAP_FILTER_REJECTED' | 'NEW_CANDIDATE';
}

/**
 * Resolve each geographically bounded candidate once, under the caller's request lock.
 * A nurse already offered in this search generation cannot receive another offer, so the central
 * eligibility function is only spent on nurses who still could. Acceptance rechecks it regardless.
 */
export async function collectDispatchCandidates(client: pg.PoolClient, requestId: string, radiusMeters: number,
  context?: LocationContext): Promise<Candidate[]> {
  const started = performance.now();
  const locations = await dispatchLocations(client, requestId, radiusMeters, context);
  const result = await client.query<Candidate>(`
    WITH request AS MATERIALIZED (
      SELECT r.*, statement_timestamp() AS service_start,
        statement_timestamp()+greatest(1,coalesce((SELECT sum(expected_minutes)
          FROM care_request_items WHERE request_id=r.id),30))*interval '1 minute' AS service_end
      FROM care_requests r WHERE r.id=$1
    ), geographic AS MATERIALIZED (
      SELECT l.nurse_id, NULL::jsonb AS snapshot, l.location_source AS location_source
      FROM request req JOIN nurse_locations l ON ST_DWithin(l.location,req.location,$2)
      WHERE $3::jsonb IS NULL
      UNION ALL
      SELECT (item->>'nurseId')::uuid AS nurse_id, item AS snapshot, 'GPS' AS location_source
      FROM jsonb_array_elements($3::jsonb) AS entries(item)
    ), screened AS MATERIALIZED (
      SELECT n.id AS nurse_id, g.snapshot, o.nurse_id IS NOT NULL AS offered,
        CASE WHEN o.nurse_id IS NOT NULL THEN NULL
          WHEN u.status<>'ACTIVE' THEN 'NURSE_ACCOUNT_INACTIVE'
          WHEN NOT n.verified THEN 'NURSE_NOT_VERIFIED'
          WHEN n.availability_intent<>'AVAILABLE' OR n.work_status<>'AVAILABLE' THEN 'NURSE_NOT_AVAILABLE'
          WHEN n.last_heartbeat_at IS NULL OR n.last_heartbeat_at<req.service_start
              -coalesce(req.search_max_heartbeat_seconds,120)*interval '1 second' THEN 'HEARTBEAT_STALE'
          WHEN g.location_source IS DISTINCT FROM 'GPS' THEN 'LOCATION_REQUIRED'
        END AS rejected
      FROM geographic g JOIN nurses n ON n.id=g.nurse_id JOIN users u ON u.id=n.user_id
      CROSS JOIN request req
      LEFT JOIN request_offers o ON o.request_id=req.id AND o.nurse_id=n.id
        AND o.search_generation=coalesce(req.search_started_at,'-infinity'::timestamptz)
    ), reputation AS MATERIALIZED (
      SELECT commission_global_mean() AS mean
      WHERE EXISTS (SELECT 1 FROM screened WHERE NOT offered AND rejected IS NULL)
    )
    SELECT s.nurse_id AS "nurseId", s.offered AS "alreadyOffered",
      CASE WHEN s.offered THEN 'ALREADY_OFFERED'
        WHEN s.rejected IS NOT NULL THEN 'CHEAP_FILTER_REJECTED' ELSE 'NEW_CANDIDATE' END AS classification,
      CASE WHEN s.offered THEN ARRAY[]::text[]
        WHEN s.rejected IS NOT NULL THEN ARRAY[s.rejected]
        ELSE nurse_eligibility_reasons_with_mean(s.nurse_id,req.id,'OFFER',req.service_start,req.service_end,
          s.snapshot,$2,$4,(SELECT mean FROM reputation))
      END AS reasons
    FROM screened s CROSS JOIN request req
    ORDER BY s.nurse_id`, [requestId, radiusMeters, locations === null ? null : JSON.stringify(locations), nightPolicyEnabled()]);
  perfStage('worker.candidate_selection', performance.now() - started);
  return result.rows;
}

export function diagnoseExclusions(candidates: Candidate[]) {
  const reasons: Record<string, number> = {};
  const excludedNurses: { nurse_code: string; reason: string; detail: string }[] = [];
  for (const candidate of candidates) {
    const reason = candidate.reasons[0];
    if (!reason) continue;
    reasons[reason] = (reasons[reason] ?? 0) + 1;
    if (excludedNurses.length < 15) {
      excludedNurses.push({ nurse_code: `N-${candidate.nurseId.slice(0,6)}`, reason, detail: reason });
    }
  }
  return { reasons, excludedNurses };
}
