import { collectDispatchCandidates, diagnoseExclusions } from './dispatch-candidates.ts';
import type pg from 'pg';
import { runOpenSearch } from './open-dispatch.ts';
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

async function loadWaves(c: pg.PoolClient) {
  const r=await c.query("SELECT value FROM app_settings WHERE key='dispatch'");
  const w=r.rows[0]?.value?.waves;
  if (Array.isArray(w) && w.length>=1 && w.length<=5 && w.every(x=>
    Number.isSafeInteger(x.radiusM) && x.radiusM>0 && Number.isSafeInteger(x.seconds) && x.seconds>0)) {
    return w.map(x=>({radius:x.radiusM as number,seconds:x.seconds as number}));
  }
  return defaultWaves;
}

export async function doDispatch(pool: pg.Pool, reconcileSeconds=dispatchInteger('DISPATCH_RECONCILE_SECONDS',3,1,5)): Promise<boolean> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const due = await c.query(`
      SELECT j.request_id, cr.status, cr.requester_user_id, cr.search_expires_at,
        cr.clinical_approval_status
      FROM dispatch_jobs j JOIN care_requests cr ON cr.id = j.request_id
      WHERE j.next_run_at <= now() AND ($1::boolean OR cr.search_expires_at IS NULL)
      ORDER BY j.next_run_at, j.request_id LIMIT 1
      FOR UPDATE OF cr SKIP LOCKED
    `,[featureCapabilities().openDispatchEnabled]);

    if (!due.rowCount) {
      await c.query('COMMIT');
      return false;
    }

    const request = due.rows[0];
    const { request_id: requestId } = request;
    const job = await c.query(
      `SELECT next_wave,wave_radius_m,wave_deadline_at,wave_deadline_at<=clock_timestamp() AS ended
        FROM dispatch_jobs WHERE request_id=$1 AND next_run_at<=clock_timestamp()`,
      [requestId],
    );
    if (!job.rowCount) {
      await c.query('COMMIT');
      return false;
    }
    const current=job.rows[0];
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

    const waveConfig=await loadWaves(c);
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
    const snapshot=await collectDispatchCandidates(c,requestId,activeWave.wave_radius_m);
    const diag = diagnoseExclusions(snapshot);
    const eligible = snapshot.filter(candidate => !candidate.reasons.length);
    const recipients = eligible.filter(candidate => !candidate.alreadyOffered).map(candidate => candidate.nurseId);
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

    // 3. Record diagnostic audit entry
    await c.query(`
      INSERT INTO dispatch_diagnostics(
        request_id, wave_no, radius_m, candidates_found, offers_created, exclusion_reasons, excluded_nurses
      ) VALUES($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)
    `, [requestId, wave, activeWave.wave_radius_m, eligible.length, emittedCount, JSON.stringify(diag.reasons), JSON.stringify(diag.excludedNurses)]);

    console.log(`[Dispatch] Request ${requestId} Wave ${wave}/${waveConfig.length} (r: ${activeWave.wave_radius_m}m): ${emittedCount} offers created. Excluded reasons: ${JSON.stringify(diag.reasons)}`);

    // 4. Advance dispatch job schedule for next wave
    await c.query(`
      UPDATE dispatch_jobs
      SET next_run_at=least(wave_deadline_at,clock_timestamp()+$2::integer*interval '1 second'),
        updated_at=statement_timestamp()
      WHERE request_id=$1
    `,[requestId,reconcileSeconds]);

    await c.query('COMMIT');
    return true;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}
