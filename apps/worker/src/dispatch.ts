import { collectDispatchCandidates, diagnoseExclusions } from './dispatch-candidates.ts';
import type pg from 'pg';
import { runOpenSearch } from './open-dispatch.ts';
import { locationContext, locationContextColumns } from './live-location.ts';
import { wakeChannel } from '../../../packages/backend-policy/wake-signal.mjs';
import { perfStage } from '../../../packages/backend-policy/perf-trace.mjs';
import { featureCapabilities } from '../../../packages/backend-policy/capabilities.mjs';

const defaultWaves = [
  { radius: 3000, seconds: 15 },
  { radius: 6000, seconds: 15 },
  { radius: 10000, seconds: 20 },
];

export function dispatchInteger(name:string,fallback:number,min:number,max:number):number {
  const raw=process.env[name]??String(fallback);
  const value=Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value<min || value>max) throw new Error('INVALID_'+name);
  return value;
}

function configuredWaves(settings: unknown) {
  const w=(settings as {waves?:unknown}|null|undefined)?.waves;
  if (Array.isArray(w) && w.length>=1 && w.length<=5 && w.every(x=>
    Number.isSafeInteger(x.radiusM) && x.radiusM>0 && Number.isSafeInteger(x.seconds) && x.seconds>0)) {
    return w.map(x=>({radius:x.radiusM as number,seconds:x.seconds as number}));
  }
  return defaultWaves;
}

export async function doDispatch(pool: pg.Pool, reconcileSeconds=dispatchInteger('DISPATCH_RECONCILE_SECONDS',3,1,5)): Promise<boolean> {
  const c = await pool.connect();
  try {
    const claimed = performance.now();
    await c.query('BEGIN');
    // The eligibility functions would otherwise replan their commission query for every nurse.
    await c.query('SET LOCAL plan_cache_mode=force_generic_plan');
    // Location columns are only read when the live-location reader will use them.
    const features = featureCapabilities();
    const location = features.liveLocationRedisEnabled ? `, ${locationContextColumns('cr')}` : '';
    const due = await c.query(`
      SELECT j.request_id, cr.status, cr.requester_user_id, cr.search_expires_at,
        cr.clinical_approval_status${location}
      FROM dispatch_jobs j JOIN care_requests cr ON cr.id = j.request_id
      WHERE j.next_run_at <= now() AND ($1::boolean OR cr.search_expires_at IS NULL)
      ORDER BY j.next_run_at, j.request_id LIMIT 1
      FOR UPDATE OF cr SKIP LOCKED
    `,[features.openDispatchEnabled]);

    if (!due.rowCount) {
      await c.query('COMMIT');
      return false;
    }

    const request = due.rows[0];
    const { request_id: requestId } = request;
    // Only the wave path reads the dispatch settings; an open search never needs them.
    const settingsColumn = request.search_expires_at === null
      ? `, (SELECT value FROM app_settings WHERE key='dispatch') AS dispatch_settings` : '';
    const job = await c.query(
      `SELECT next_wave,wave_radius_m,wave_deadline_at,wave_deadline_at<=clock_timestamp() AS ended,
        CASE WHEN wave_started_at IS NULL THEN extract(epoch FROM clock_timestamp()-next_run_at)*1000 END AS claim_lag_ms${settingsColumn}
        FROM dispatch_jobs WHERE request_id=$1 AND next_run_at<=clock_timestamp()`,
      [requestId],
    );
    if (!job.rowCount) {
      await c.query('COMMIT');
      return false;
    }
    const current=job.rows[0];
    if (current.claim_lag_ms != null) perfStage('worker.dispatch_claim_lag', Number(current.claim_lag_ms));
    const wave:number=current.next_wave+(current.ended?1:0);

    if (request.status !== 'OFFERING' || !['NOT_REQUIRED','APPROVED'].includes(request.clinical_approval_status)) {
      await c.query('DELETE FROM dispatch_jobs WHERE request_id=$1', [requestId]);
      await c.query('COMMIT');
      return true;
    }

    if (request.search_expires_at !== null) {
      await runOpenSearch(c, requestId);
      await c.query('COMMIT');
      return true;
    }

    const waveConfig=configuredWaves(current.dispatch_settings);
    await c.query(`WITH expired AS (
      UPDATE request_offers SET status='EXPIRED'
      WHERE request_id=$1 AND status='OPEN' AND expires_at<=clock_timestamp() RETURNING id,nurse_id
    ) INSERT INTO outbox_events(event_type,aggregate_id,payload)
      SELECT 'offer.expired',$1,jsonb_build_object('eventType','offer.expired','requestId',$1::uuid,
        'offerId',e.id,'recipientUserId',n.user_id,'recipientRole','NURSE','targetApp','NURSE_APP',
        'createdAt',statement_timestamp())
      FROM expired e JOIN nurses n ON n.id=e.nurse_id`,[requestId]);
    if (wave > waveConfig.length) {
      console.log(`[Dispatch] Request ${requestId} exhausted all ${waveConfig.length} waves with no acceptance. Marking UNFULFILLED (AWAITING_RECOVERY_CHOICE).`);
      await c.query('SAVEPOINT recovery_choice_sp');
      try {
        await c.query(`UPDATE care_requests SET status='UNFULFILLED', marketplace_status='AWAITING_RECOVERY_CHOICE', version=version+1, updated_at=now() WHERE id=$1`, [requestId]);
        await c.query('RELEASE SAVEPOINT recovery_choice_sp');
      } catch {
        await c.query('ROLLBACK TO SAVEPOINT recovery_choice_sp');
        await c.query(`UPDATE care_requests SET status='UNFULFILLED', version=version+1, updated_at=now() WHERE id=$1`, [requestId]);
      }
      await c.query('DELETE FROM dispatch_jobs WHERE request_id=$1', [requestId]);
      await c.query(`
        INSERT INTO outbox_events(event_type, aggregate_id, payload)
        VALUES('request.unfulfilled', $1, $2::jsonb)
      `, [requestId, JSON.stringify({
        eventType: 'request.unfulfilled',
        requestId,
        recipientUserId: request.requester_user_id,
        recipientRole: 'PATIENT',
        targetApp: 'PATIENT_APP',
        priority: 'HIGH',
        deepLink: `tamreedy://patient/requests/${requestId}`,
      })]);
      await c.query(`
        INSERT INTO outbox_events(event_type, aggregate_id, payload)
        VALUES('request.instant.search.expired', $1, $2::jsonb)
      `, [requestId, JSON.stringify({
        eventType: 'request.instant.search.expired',
        requestId,
        recipientUserId: request.requester_user_id,
        recipientRole: 'PATIENT',
        targetApp: 'PATIENT_APP',
        priority: 'HIGH',
        skipPush: true,
        deepLink: `tamreedy://patient/requests/${requestId}`,
      })]);
      await c.query('COMMIT');
      return true;
    }

    const cfg=waveConfig[wave-1]!;
    const activeWave: {wave_radius_m:number;wave_deadline_at:Date} = current.wave_deadline_at && !current.ended
      ? current : (await c.query(`UPDATE dispatch_jobs SET next_wave=$2,wave_started_at=statement_timestamp(),
        wave_deadline_at=statement_timestamp()+$3::integer*interval '1 second',wave_radius_m=$4
        WHERE request_id=$1 RETURNING wave_radius_m,wave_deadline_at`,[requestId,wave,cfg.seconds,cfg.radius])).rows[0];
    const snapshot=await collectDispatchCandidates(c,requestId,activeWave.wave_radius_m,
      location ? locationContext(requestId,activeWave.wave_radius_m,request) : undefined);
    const diag = diagnoseExclusions(snapshot);
    // Newly eligible nurses only; offers sent earlier in this generation are counted separately.
    const eligible = snapshot.filter(candidate => !candidate.alreadyOffered && !candidate.reasons.length);
    const recipients = eligible.map(candidate => candidate.nurseId);
    const previouslyOffered = snapshot.filter(candidate => candidate.alreadyOffered).length;
    const insertStarted = performance.now();
    const candidateOffers = await c.query(`
      WITH inserted AS (
        INSERT INTO request_offers(request_id,nurse_id,wave_no,expires_at,search_generation)
        SELECT r.id,candidates.id,$2,$3::timestamptz,coalesce(r.search_started_at,'-infinity'::timestamptz)
        FROM care_requests r CROSS JOIN unnest($4::uuid[]) AS candidates(id)
        WHERE r.id=$1 AND $3::timestamptz>clock_timestamp()
        ON CONFLICT(request_id,nurse_id,search_generation) DO NOTHING
        RETURNING id, nurse_id, expires_at
      ), emitted AS (
        INSERT INTO outbox_events(event_type, aggregate_id, payload)
        SELECT 'offer.created', $1,
          jsonb_build_object(
            'eventType', 'offer.created',
            'requestId', $1,
            'offerId', i.id,
            'recipientUserId', n.user_id,
            'recipientRole', 'NURSE',
            'targetApp', 'NURSE_APP',
            'expiresAt', i.expires_at,
            'priority', 'CRITICAL',
            'deepLink', 'tamreedy://nurse/offers/' || i.id::text,
            'createdAt', statement_timestamp()
          )
        FROM inserted i JOIN nurses n ON n.id = i.nurse_id
        RETURNING id
      ) SELECT count(*)::integer AS emitted_count FROM emitted
    `, [requestId,wave,activeWave.wave_deadline_at,recipients]);

    const emittedCount = candidateOffers.rows[0]?.emitted_count ?? 0;
    perfStage('worker.offer_insert', performance.now() - insertStarted);

    // 3. Record the diagnostic audit entry and 4. schedule the next pass in one statement.
    await c.query(`
      WITH audit AS (
        INSERT INTO dispatch_diagnostics(
          request_id, wave_no, radius_m, candidates_found, offers_created, exclusion_reasons, excluded_nurses
        ) VALUES($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)
      )
      UPDATE dispatch_jobs
      SET next_run_at=least(wave_deadline_at,clock_timestamp()+$8::integer*interval '1 second'),
        updated_at=statement_timestamp()
      WHERE request_id=$1
    `, [requestId, wave, activeWave.wave_radius_m, eligible.length, emittedCount, JSON.stringify(diag.reasons), JSON.stringify(diag.excludedNurses), reconcileSeconds]);

    console.log(`[Dispatch] Request ${requestId} Wave ${wave}/${waveConfig.length} (r: ${activeWave.wave_radius_m}m): ${emittedCount} offers created, ${previouslyOffered} already offered. Excluded reasons: ${JSON.stringify(diag.reasons)}`);

    await c.query('COMMIT');
    if (emittedCount) {
      perfStage('worker.dispatch_transaction', performance.now() - claimed);
      // Sent after COMMIT; if it is lost the realtime and push loops still poll.
      await c.query("SELECT pg_notify($1,'')", [wakeChannel.outbox]).catch(() => {});
    }
    return true;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}
