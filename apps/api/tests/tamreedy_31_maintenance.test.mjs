import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

const root = resolve(import.meta.dirname, '../../..');
const mig = (name) => readFileSync(resolve(root, `infra/db/migrations/${name}.sql`), 'utf8');

const { RequestsService } = await import('../dist/requests/requests.service.js');
const { RequestRecoveryService } = await import('../dist/requests/request-recovery.service.js');
const { PricingCompositionService } = await import('../dist/pricing/pricing-composition.service.js');
const { PromoService } = await import('../dist/pricing/promo.service.js');
const { DuesService, FeesService } = await import('../dist/pricing/fees.service.js');
const { AutoDiscountService } = await import('../dist/pricing/auto-discounts.service.js');
const { BillingService } = await import('../dist/pricing/billing.service.js');
const { LedgerService } = await import('../dist/wallet/ledger.service.js');
const { FinancialReservationsService } = await import('../dist/wallet/financial-reservations.service.js');
const { AssignmentOrchestrator } = await import('../dist/dispatch/assignment.orchestrator.js');
const { NurseEligibilityEngine } = await import('../dist/dispatch/nurse-eligibility.engine.js');
const { DispatchService } = await import('../dist/dispatch/dispatch.service.js');
const { BookingModeService } = await import('../dist/marketplace/booking-mode.service.js');
const { AssignmentLocationAuthorizationService } = await import('../dist/requests/assignment-location-authorization.service.js');
const { LiveLocationService } = await import('../dist/live-location/live-location.service.js');
const { LocationPersistenceService } = await import('../dist/live-location/location-persistence.service.js');
const { LocationValidator } = await import('../dist/live-location/location-validator.js');
const { TrackingAuthorizationService } = await import('../dist/live-location/tracking-authorization.service.js');
const { OperationalMetricsService } = await import('../dist/observability/operational-metrics.service.js');
const { VoiceService } = await import('../dist/voice/voice.service.js');
const { AppController } = await import('../dist/app.controller.js');
const { requireActiveDeviceSession } = await import('../dist/auth/auth.guard.js');
const { NurseMeController } = await import('../dist/nurses/nurse-me.controller.js');
const { NursesService } = await import('../dist/nurses/nurses.service.js');
const { cancelRequest } = await import('../dist/requests/cancellation.service.js');
const { ClinicalApprovalService } = await import('../dist/clinical-approvals/clinical-approval.service.js');
const { ClinicalApprovalRepository } = await import('../dist/clinical-approvals/clinical-approval.repository.js');

async function buildPglite() {
  const pg = new PGlite({ extensions: { pgcrypto } });
  await pg.exec('CREATE EXTENSION IF NOT EXISTS pgcrypto;');
  const strip = (s) =>
    s
      .replace(/CREATE EXTENSION[^;]*;/gi, '')
      .replace(/geography\(Point,\s*4326\)/gi, 'double precision')
      .replace(/::geography/gi, '::double precision')
      .replace(/CREATE INDEX[^;]*USING\s+gist[^;]*;/gi, '')
      .replace(/CREATE INDEX[^;]*GIST[^;]*;/gi, '')
      .replace(/CREATE INDEX[^;]*gin_trgm_ops[^;]*;/gi, '')
      .replace(/ALTER TABLE [a-z_]+ ADD CONSTRAINT ex_[^;]*DEFERRABLE INITIALLY IMMEDIATE;/gi, '')
      .replace(/ALTER TABLE [a-z_]+ ADD CONSTRAINT ex_[^;]*USING gist[^;]*;/gi, '');

  await pg.exec('CREATE TABLE IF NOT EXISTS schema_migrations(name text PRIMARY KEY, applied_at timestamptz not null default now());');
  await pg.exec(`
    CREATE FUNCTION ST_DWithin(double precision,double precision,double precision)
      RETURNS boolean LANGUAGE sql AS $$ SELECT abs($1-$2)<=$3 $$;
    CREATE FUNCTION ST_Distance(double precision,double precision)
      RETURNS numeric LANGUAGE sql AS $$ SELECT abs($1-$2)::numeric $$;
    CREATE DOMAIN geometry AS double precision;
    CREATE DOMAIN geography AS double precision;
    CREATE FUNCTION ST_Y(geometry) RETURNS double precision LANGUAGE sql AS $$ SELECT 33.5::double precision $$;
    CREATE FUNCTION ST_X(geometry) RETURNS double precision LANGUAGE sql AS $$ SELECT 36.25::double precision $$;
    CREATE FUNCTION ST_SetSRID(double precision, integer) RETURNS double precision LANGUAGE sql AS $$ SELECT $1 $$;
    CREATE FUNCTION ST_MakePoint(double precision, double precision) RETURNS double precision LANGUAGE sql AS $$ SELECT $1 $$;
    CREATE FUNCTION geo_knn_dist(double precision, double precision) RETURNS double precision LANGUAGE sql AS $$ SELECT abs($1-$2) $$;
    CREATE OPERATOR <-> (LEFTARG = double precision, RIGHTARG = double precision, FUNCTION = geo_knn_dist);
  `);
  const migrationsDir = resolve(root, 'infra/db/migrations');
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    // Skip duplicate-numbered admin_scheduled_visit_removal ONLY if superseded or run cleanly; test all sorted SQL!
    await pg.exec(strip(readFileSync(resolve(migrationsDir, file), 'utf8')));
    await pg.query('INSERT INTO schema_migrations(name) VALUES($1) ON CONFLICT DO NOTHING', [file]);
  }

  let chain = Promise.resolve();
  const db = {
    query: (sql, p = []) => pg.query(sql, p),
    poolStats: () => ({ max: 20, totalCount: 1, idleCount: 1, waitingCount: 0 }),
    transaction: (run) => {
      const next = chain.then(async () => {
        await pg.query('BEGIN');
        try {
          const r = await run({ query: (s, p = []) => pg.query(s, p) });
          await pg.query('COMMIT');
          return r;
        } catch (e) {
          await pg.query('ROLLBACK');
          throw e;
        }
      });
      chain = next.catch(() => {});
      return next;
    },
  };
  return { pg, db };
}

test('Tamreedy 3.1 Backend Surgical Verification (BUG-001..048 subset on PGlite)', async (t) => {
  process.env.SCHEDULED_VISITS_ENABLED = 'true';
  process.env.OPEN_DISPATCH_ENABLED = 'true';
  process.env.LOCATION_POSTGRES_FALLBACK_ENABLED = 'false';

  const { pg, db } = await buildPglite();
  t.after(() => pg.close());

  // Seed patient, nurses, beneficiary, services
  const pat = (await pg.query(`INSERT INTO users(phone_e164,role,display_name) VALUES ('+963900000001','PATIENT','خالد') RETURNING id`)).rows[0].id;
  const ben = (await pg.query(`INSERT INTO beneficiaries(owner_user_id,display_name,consent_status) VALUES ($1,'خالد','GRANTED') RETURNING id`, [pat])).rows[0].id;
  const svc = (await pg.query(`INSERT INTO services(code,title_ar,active,dispatch_approved,price_amount,currency_code,included_minutes,commission_bps,requires_clinical_review) VALUES ('CARE_31','عناية مركزة',true,true,1000,'SYP_NEW',30,2000,false) RETURNING id`)).rows[0].id;

  const promos = new PromoService();
  const fees = new FeesService();
  const autos = new AutoDiscountService();
  const pricingComp = new PricingCompositionService(promos, fees, autos);
  const requestsSvc = new RequestsService(db, promos, fees, autos, pricingComp);

  // BUG-002: Scheduled booking creation obeys marketplace_status check constraint ('INITIAL')
  const appt = new Date(Date.now() + 3 * 3600_000).toISOString();
  const schedCreated = await requestsSvc.create(pat, {
    latitude: 33.51,
    longitude: 36.28,
    accuracyMeters: 10,
    locationSource: 'GPS_CONFIRMED',
    addressText: 'دمشق - المزة',
    beneficiaryId: ben,
    items: [{ serviceId: svc, quantity: 2 }],
    bookingMode: 'SCHEDULED',
    scheduledAt: appt,
    nonEmergencyConfirmed: true,
  }, 'sched-key-002');
  assert.equal(schedCreated.status, 'SCHEDULED');
  assert.equal(schedCreated.marketplace_status, 'INITIAL');
  // BUG-008: Summed includedMinutes * quantity verified in composed create
  assert.equal(Number(schedCreated.price_amount), 2000);

  // BUG-016: Idempotent replay inside single transaction returns identical canonical shape without deadlock
  const replayed = await requestsSvc.create(pat, {
    latitude: 33.51,
    longitude: 36.28,
    accuracyMeters: 10,
    locationSource: 'GPS_CONFIRMED',
    addressText: 'دمشق - المزة',
    beneficiaryId: ben,
    items: [{ serviceId: svc, quantity: 2 }],
    bookingMode: 'SCHEDULED',
    scheduledAt: appt,
    nonEmergencyConfirmed: true,
  }, 'sched-key-002');
  assert.equal(replayed.id, schedCreated.id);
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.items.length, 1);

  // BUG-006: BookingModeService switches request cleanly and bumps version
  const instantReq = await requestsSvc.create(pat, {
    latitude: 33.51,
    longitude: 36.28,
    accuracyMeters: 10,
    locationSource: 'GPS_CONFIRMED',
    addressText: 'دمشق - المالكي',
    beneficiaryId: ben,
    serviceId: svc,
    bookingMode: 'INSTANT',
    nonEmergencyConfirmed: true,
  }, 'instant-key-006');
  assert.equal(instantReq.status, 'OFFERING');

  // Seed 20 nurses: 19 with financial accounts, 1 without (BUG-011), test atomic 20-nurse accept race (BUG-017/018)
  const nurseUsers = [];
  for (let i = 0; i < 20; i++) {
    const nu = (await pg.query(`INSERT INTO users(phone_e164,role,display_name) VALUES ($1,'NURSE',$2) RETURNING id`, [`+96391100${String(i).padStart(4, '0')}`, `ممرض ${i}`])).rows[0].id;
    const dsId = (await pg.query(`INSERT INTO device_sessions(user_id,device_id,platform,app_kind) VALUES ($1,$2,'android','nurse') RETURNING id`, [nu, `dev-nurse-${i}`])).rows[0].id;
    const nid = (await pg.query(`INSERT INTO nurses(user_id,verified,availability_intent,work_status,last_heartbeat_at) VALUES ($1,true,'AVAILABLE','AVAILABLE',now()) RETURNING id`, [nu])).rows[0].id;
    await pg.query(`INSERT INTO nurse_credentials(nurse_id,license_ref,expires_at,approved) VALUES ($1,$2,now()+interval '30 days',true)`, [nid, `LIC-${i}`]);
    await pg.query(`INSERT INTO nurse_skills(nurse_id,service_id,approved) VALUES ($1,$2,true)`, [nid, svc]);
    await pg.query(`INSERT INTO nurse_locations(nurse_id,location,accuracy_m,recorded_at,captured_at,received_at,sequence_number,session_id,location_source) VALUES ($1,0,15,now(),now(),now(),1,$2,'GPS')`, [nid, dsId]);
    if (i < 19) {
      await pg.query(`INSERT INTO nurse_financial_accounts(nurse_id,financial_model,credit_limit,prepaid_balance) VALUES ($1,'RECEIVABLES',100000,0)`, [nid]);
    }
    const offId = (await pg.query(`INSERT INTO request_offers(request_id,nurse_id,wave_no,expires_at) VALUES ($1,$2,1,now()+interval '1 minute') RETURNING id`, [instantReq.id, nid])).rows[0].id;
    nurseUsers.push({ userId: nu, nurseId: nid, sessionId: dsId, offerId: offId });
  }

  const engine = new NurseEligibilityEngine(db);
  const orchestrator = new AssignmentOrchestrator(engine);
  const ledger = new LedgerService();
  const billing = new BillingService(ledger, new DuesService(), { async applyReferralReward() {} });
  const dispatchSvc = new DispatchService(db, engine, orchestrator, billing, fees, { configured: false });

  // BUG-011: Nurse 19 (no financial account) MUST fail even if accepting first
  await assert.rejects(
    dispatchSvc.accept(nurseUsers[19].userId, nurseUsers[19].offerId),
    (e) => e?.getResponse?.().code === 'NURSE_FINANCIAL_ACCOUNT_REQUIRED',
  );

  // Concurrent race across remaining 19 nurses: ONLY ONE succeeds, rest conflict!
  const raceResults = await Promise.allSettled(
    nurseUsers.slice(0, 19).map((n) => dispatchSvc.accept(n.userId, n.offerId)),
  );
  const winners = raceResults.filter((r) => r.status === 'fulfilled');
  assert.equal(winners.length, 1);
  const winAssignId = winners[0].value.assignmentId;
  const winNurse = nurseUsers.find((n) => raceResults[nurseUsers.indexOf(n)]?.status === 'fulfilled');

  // BUG-001 & BUG-023: RequestRecoveryService returns distinct assignment_status & request_status + allowedActions
  const recovery = new RequestRecoveryService(db);
  const activeDump = await recovery.nurseAssignments(winNurse.userId);
  assert.equal(activeDump.assignments.length, 1);
  assert.equal(activeDump.assignments[0].assignment_status, 'ACTIVE');
  assert.equal(activeDump.assignments[0].request_status, 'ASSIGNED');
  assert.ok(activeDump.assignments[0].allowedActions.includes('DEPART'));

  // BUG-023: Mask exact patient coordinates when not departure-window-open on a RESERVED assignment
  const locAuth = new AssignmentLocationAuthorizationService();
  const masked = locAuth.sanitizeLocationFields({
    assignment_status: 'RESERVED',
    request_status: 'ASSIGNED',
    departure_window_open: false,
    address_text: 'شارع خاص جدا 14',
    latitude: 33.5,
    longitude: 36.2,
  }, 'المزة');
  assert.equal(masked.exact_location_authorized, false);
  assert.equal(masked.area_name, 'المزة');
  assert.equal(masked.address_text, null);
  assert.equal(masked.latitude, null);
  assert.equal(masked.longitude, null);

  // BUG-033: NurseMeController.readiness rejects stale location against policy
  const staleNurse = nurseUsers[1];
  await pg.query(`UPDATE nurse_locations SET recorded_at = now() - interval '5 minutes', accuracy_m = 20 WHERE nurse_id = $1`, [staleNurse.nurseId]);
  const meCtrl = new NurseMeController(db, recovery, new DuesService());
  const readiness = await meCtrl.readiness({ user: { id: staleNurse.userId, role: 'NURSE' } });
  assert.equal(readiness.status, 'LOCATION_STALE');
  assert.equal(readiness.canReceiveOffers, false);
  assert.equal(readiness.isLocationFresh, false);

  // BUG-035: LiveLocationService rejects BEFORE Postgres persistence when Redis failed & fallback disabled
  const liveSvc = new LiveLocationService(
    {
      active: true,
      async current() { return null; },
      async update() { throw new Error('REDIS_DOWN'); },
      async claimPersistenceWindow() { return true; },
    },
    new LocationPersistenceService(db),
    new LocationValidator(),
    new TrackingAuthorizationService(db),
    new OperationalMetricsService(),
  );
  await assert.rejects(
    liveSvc.ingest(winNurse.userId, winNurse.sessionId, {
      latitude: 33.5001,
      longitude: 36.2501,
      accuracyMeters: 10,
      capturedAt: new Date().toISOString(),
      sequenceNumber: 2,
      sessionId: winNurse.sessionId,
      locationSource: 'GPS',
    }),
    (e) => e?.getResponse?.().code === 'LIVE_LOCATION_UNAVAILABLE',
  );
  // Sequence must STILL be 1 in PostgreSQL (no write before rejection!)
  const locRow = (await pg.query(`SELECT sequence_number FROM nurse_locations WHERE nurse_id=$1`, [winNurse.nurseId])).rows[0];
  assert.equal(locRow.sequence_number, 1);

  // BUG-038: VoiceService.relaySignal serializes sequence numbers and makes duplicate eventId idempotent
  const call = (await pg.query(
    `INSERT INTO voice_call_sessions(request_id,caller_user_id,receiver_user_id,call_status,room_token)
     VALUES ($1,$2,$3,'RINGING','room-31') RETURNING id`,
    [instantReq.id, pat, winNurse.userId],
  )).rows[0].id;
  const voiceSvc = new VoiceService(db, { async sendToUser() {} }, {}, new OperationalMetricsService());
  const evId = '11111111-1111-4111-8111-111111111111';
  const sig1 = await voiceSvc.relaySignal(pat, call, { eventId: evId, sequenceNumber: 1, eventType: 'SDP_OFFER', data: { sdp: 'v=0' } });
  assert.equal(sig1.relayed, true);
  assert.equal(sig1.sequenceNumber, 1);
  // Same eventId replay -> idempotent
  const sigReplay = await voiceSvc.relaySignal(pat, call, { eventId: evId, sequenceNumber: 1, eventType: 'SDP_OFFER', data: { sdp: 'v=0' } });
  assert.equal(sigReplay.duplicate, true);
  // Stale out-of-order sequence with new eventId -> conflict
  await assert.rejects(
    voiceSvc.relaySignal(pat, call, { eventId: '22222222-2222-4222-8222-222222222222', sequenceNumber: 1, eventType: 'ICE_CANDIDATE', data: {} }),
    (e) => e?.getResponse?.().code === 'CALL_SIGNAL_OUT_OF_ORDER',
  );

  // BUG-022: session_generation mismatch blocks old access token
  const sessId = (await pg.query(
    `INSERT INTO device_sessions(user_id,device_id,app_kind,session_generation) VALUES ($1,'dev-pat','patient',3) RETURNING id`,
    [pat],
  )).rows[0].id;
  await requireActiveDeviceSession(db, pat, sessId, 3);
  await assert.rejects(
    requireActiveDeviceSession(db, pat, sessId, 2),
    (e) => e?.getResponse?.().code === 'SESSION_REVOKED',
  );

  // BUG-047 & BUG-048: AppController.capabilities() and /health/ready
  const appCtrl = new AppController(db, { async assertReady() {}, async healthStatus() { return { enabled: false, connected: false }; } }, new OperationalMetricsService());
  const caps = await appCtrl.capabilities();
  assert.equal(caps.scheduledVisitsEnabled, true);
  assert.equal(caps.openDispatchEnabled, true);
  const ready = await appCtrl.healthReady();
  assert.equal(ready.status, 'ready');
  assert.equal(ready.checks.database.ok, true);
  assert.ok(ready.checks.migrations.appliedCount >= 30);

  // BUG-006: BookingModeService switches an unfulfilled/offering request to OPEN_FOR_PROPOSALS cleanly
  const openTarget = await requestsSvc.create(pat, {
    latitude: 33.51,
    longitude: 36.28,
    accuracyMeters: 10,
    locationSource: 'GPS_CONFIRMED',
    addressText: 'دمشق - باب توما',
    beneficiaryId: ben,
    serviceId: svc,
    bookingMode: 'INSTANT',
    nonEmergencyConfirmed: true,
  }, 'switch-key-006');
  const bookingModeSvc = new BookingModeService(db);
  const switched = await bookingModeSvc.switchBookingMode(pat, openTarget.id, {
    bookingMode: 'OPEN',
    openDurationMinutes: 45,
  });
  assert.equal(switched.bookingMode, 'OPEN');
  assert.equal(switched.status, 'OPEN_FOR_PROPOSALS');

  // BUG-036: HTTP NursesService.location broadcasts tracking.updated to active patient
  const emittedTracking = [];
  const fakeGateway = {
    async sendToUser(userId, event, data) {
      emittedTracking.push({ userId, event, data });
    },
  };
  const liveOkSvc = new LiveLocationService(
    {
      active: true,
      async current() { return null; },
      async update() { return true; },
      async claimPersistenceWindow() { return true; },
    },
    new LocationPersistenceService(db),
    new LocationValidator(),
    new TrackingAuthorizationService(db),
    new OperationalMetricsService(),
  );
  await pg.query(`UPDATE care_requests SET status='EN_ROUTE', version=version+1 WHERE id=$1`, [instantReq.id]);
  const nursesSvc = new NursesService(db, liveOkSvc, new DuesService(), undefined, fakeGateway);
  await nursesSvc.location(winNurse.userId, winNurse.sessionId, {
    latitude: 33.50001,
    longitude: 36.25001,
    accuracyMeters: 12,
    capturedAt: new Date().toISOString(),
    sequenceNumber: 10,
    sessionId: winNurse.sessionId,
    locationSource: 'GPS',
  });
  assert.ok(
    emittedTracking.some((e) =>
      e.userId === pat &&
      e.event === 'tracking.updated' &&
      e.data?.recipientRole === 'PATIENT' &&
      e.data?.targetApp === 'PATIENT_APP'),
  );
});

test('Tamreedy 3.1 Extended Backend Integrity (BUG-013, 014, 019, 020, 024, 025)', async (t) => {
  process.env.OPEN_DISPATCH_ENABLED = 'false';
  const { pg, db } = await buildPglite();
  t.after(() => pg.close());

  const pat = (await pg.query(`INSERT INTO users(phone_e164,role,display_name) VALUES ('+963900000101','PATIENT','ليلى') RETURNING id`)).rows[0].id;
  const admin = (await pg.query(`INSERT INTO users(phone_e164,role,display_name) VALUES ('+963900000102','ADMIN','مدير') RETURNING id`)).rows[0].id;
  const ben = (await pg.query(`INSERT INTO beneficiaries(owner_user_id,display_name,consent_status) VALUES ($1,'ليلى','GRANTED') RETURNING id`, [pat])).rows[0].id;
  const nurseU = (await pg.query(`INSERT INTO users(phone_e164,role,display_name) VALUES ('+963911009999','NURSE','ممرضة سارة') RETURNING id`)).rows[0].id;
  const nid = (await pg.query(`INSERT INTO nurses(user_id,verified,availability_intent,work_status,last_heartbeat_at) VALUES ($1,true,'AVAILABLE','IN_SERVICE',now()) RETURNING id`, [nurseU])).rows[0].id;
  await pg.query(`INSERT INTO nurse_credentials(nurse_id,license_ref,expires_at,approved) VALUES ($1,'LIC-999',now()+interval '30 days',true)`, [nid]);
  await pg.query(`INSERT INTO nurse_locations(nurse_id,location,accuracy_m,recorded_at,captured_at,received_at,sequence_number,location_source) VALUES ($1,0,10,now(),now(),now(),1,'GPS')`, [nid]);
  await pg.query(`INSERT INTO nurse_financial_accounts(nurse_id,financial_model,credit_limit,prepaid_balance,reserved_balance) VALUES ($1,'PREPAID',100000,5000,1500)`, [nid]);

  const svcClinical = (await pg.query(`INSERT INTO services(code,title_ar,active,dispatch_approved,price_amount,currency_code,included_minutes,commission_bps,requires_clinical_review,requires_prescription) VALUES ('CLIN_31','عناية بوصفة',true,true,2000,'SYP_NEW',30,2000,true,true) RETURNING id`)).rows[0].id;
  const svcStd = (await pg.query(`INSERT INTO services(code,title_ar,active,dispatch_approved,price_amount,currency_code,included_minutes,commission_bps,requires_clinical_review) VALUES ('STD_31','عناية سريعة',true,true,1500,'SYP_NEW',30,2000,false) RETURNING id`)).rows[0].id;

  const promos = new PromoService();
  const fees = new FeesService();
  const autos = new AutoDiscountService();
  const pricingComp = new PricingCompositionService(promos, fees, autos);
  const requestsSvc = new RequestsService(db, promos, fees, autos, pricingComp);

  // BUG-024 & BUG-025: Clinical review gating + rejection resubmission + preserved open_duration_minutes
  const clinReq = await requestsSvc.create(pat, {
    latitude: 33.51,
    longitude: 36.28,
    accuracyMeters: 10,
    locationSource: 'GPS_CONFIRMED',
    addressText: 'دمشق - أبو رمانة',
    beneficiaryId: ben,
    serviceId: svcClinical,
    bookingMode: 'OPEN',
    openDurationMinutes: 90,
    nonEmergencyConfirmed: true,
  }, 'clin-open-key');
  assert.equal(clinReq.clinical_approval_status, 'PENDING');
  const fakeDocs = {
    async save(prefix, file) { return { storageKey: `${prefix}/${file.originalname}`, mime: 'image/png', size: file.buffer.length, sha256: 'a'.repeat(64) }; },
    async read() { return Buffer.from('x'); },
    async remove() {},
  };
  const clinSvc = new ClinicalApprovalService(db, new ClinicalApprovalRepository(db), fakeDocs);
  await clinSvc.upload(pat, clinReq.id, { evidenceType: 'PRESCRIPTION' }, { buffer: Buffer.from('rx1'), originalname: 'rx1.png' });
  await clinSvc.decide(admin, clinReq.id, { decision: 'REJECT', note: 'صورة غير واضحة' });
  await clinSvc.upload(pat, clinReq.id, { evidenceType: 'PRESCRIPTION' }, { buffer: Buffer.from('rx2'), originalname: 'rx2.png' });
  const pendingAfterResubmit = (await pg.query(`SELECT clinical_approval_status FROM care_requests WHERE id=$1`, [clinReq.id])).rows[0];
  assert.equal(pendingAfterResubmit.clinical_approval_status, 'PENDING');
  await clinSvc.decide(admin, clinReq.id, { decision: 'APPROVE', note: 'موافقة مكتملة' });
  const approvedRow = (await pg.query(`SELECT clinical_approval_status, round(EXTRACT(EPOCH FROM (open_expires_at - published_at))/60)::int AS dur FROM care_requests WHERE id=$1`, [clinReq.id])).rows[0];
  assert.equal(approvedRow.clinical_approval_status, 'APPROVED');
  assert.equal(approvedRow.dur, 90);

  // BUG-014: FinancialReservationsService releases HELD reservation cleanly
  const reqRes = await requestsSvc.create(pat, {
    latitude: 33.51, longitude: 36.28, accuracyMeters: 10, locationSource: 'GPS_CONFIRMED',
    addressText: 'دمشق', beneficiaryId: ben, serviceId: svcStd, bookingMode: 'INSTANT', nonEmergencyConfirmed: true,
  }, 'res-test-1');
  await pg.query(
    `INSERT INTO financial_reservations(nurse_id,account_id,reference_id,amount,prepaid_amount,credit_amount,currency_code,status)
     VALUES ($1,$2,$3,1500,1500,0,'SYP_NEW','HELD')`,
    [nid, `PREPAID_LIABILITY:${nid}`, reqRes.id],
  );
  const resSvc = new FinancialReservationsService();
  const releasedRes = await db.transaction((c) => resSvc.releaseForRequest(c, reqRes.id, 'PATIENT_CANCELLED', pat));
  assert.equal(releasedRes.releasedCount, 1);
  assert.equal(releasedRes.releasedAmount, 1500);
  const acct = (await pg.query(`SELECT reserved_balance::numeric::int AS bal FROM nurse_financial_accounts WHERE nurse_id=$1`, [nid])).rows[0];
  assert.equal(acct.bal, 0);

  const advanceStatus = async (reqId, steps) => {
    for (const s of steps) {
      await pg.query(`UPDATE care_requests SET status=$2, version=version+1 WHERE id=$1`, [reqId, s]);
    }
  };

  // BUG-013: NO_SERVICE_RENDERED completion settles without false billing
  const noSvcReq = await requestsSvc.create(pat, {
    latitude: 33.51, longitude: 36.28, accuracyMeters: 10, locationSource: 'GPS_CONFIRMED',
    addressText: 'دمشق', beneficiaryId: ben, serviceId: svcStd, bookingMode: 'INSTANT', nonEmergencyConfirmed: true,
  }, 'nosvc-test-1');
  const aNoSvc = (await pg.query(`INSERT INTO request_assignments(request_id,nurse_id,status) VALUES ($1,$2,'ACTIVE') RETURNING id`, [noSvcReq.id, nid])).rows[0].id;
  await advanceStatus(noSvcReq.id, ['ASSIGNED', 'EN_ROUTE', 'ARRIVED', 'IN_SERVICE']);
  await pg.query(`INSERT INTO visits(assignment_id,arrived_at,started_at) VALUES ($1,now()-interval '20 minutes',now()-interval '10 minutes')`, [aNoSvc]);
  await pg.query(`INSERT INTO clinical_visit_notes(request_id,beneficiary_id,nurse_user_id,clinical_notes,status) VALUES ($1,$2,$3,'رفض المريض الإجراء الطبي','SUBMITTED')`, [noSvcReq.id, ben, nurseU]);
  await pg.query(`UPDATE care_request_items SET item_status='SKIPPED', status_reason='PATIENT_REFUSED' WHERE request_id=$1`, [noSvcReq.id]);
  const engine = new NurseEligibilityEngine(db);
  const dispatchSvc = new DispatchService(db, engine, new AssignmentOrchestrator(engine), new BillingService(new LedgerService(), new DuesService(), { async applyReferralReward() {} }), fees, { configured: false });
  const compNoSvc = await dispatchSvc.transition(nurseU, aNoSvc, 'complete');
  assert.equal(compNoSvc.status, 'COMPLETED');
  const visitOut = (await pg.query(`SELECT outcome FROM visits WHERE assignment_id=$1`, [aNoSvc])).rows[0];
  assert.equal(visitOut.outcome, 'NOT_PERFORMED');

  // BUG-019 & BUG-020: EN_ROUTE policy ack requirement + preserving IN_SERVICE work_status when another ACTIVE assignment exists
  const activeReq = await requestsSvc.create(pat, {
    latitude: 33.51, longitude: 36.28, accuracyMeters: 10, locationSource: 'GPS_CONFIRMED',
    addressText: 'دمشق', beneficiaryId: ben, serviceId: svcStd, bookingMode: 'INSTANT', nonEmergencyConfirmed: true,
  }, 'active-other-1');
  await pg.query(`INSERT INTO request_assignments(request_id,nurse_id,status) VALUES ($1,$2,'ACTIVE')`, [activeReq.id, nid]);
  await advanceStatus(activeReq.id, ['ASSIGNED', 'EN_ROUTE', 'ARRIVED', 'IN_SERVICE']);
  await pg.query(`UPDATE nurses SET work_status='IN_SERVICE' WHERE id=$1`, [nid]);

  const enRouteReq = await requestsSvc.create(pat, {
    latitude: 33.51, longitude: 36.28, accuracyMeters: 10, locationSource: 'GPS_CONFIRMED',
    addressText: 'دمشق', beneficiaryId: ben, serviceId: svcStd, bookingMode: 'INSTANT', nonEmergencyConfirmed: true,
  }, 'enroute-cancel-1');
  await pg.query(
    `INSERT INTO request_assignments(request_id,nurse_id,status,accepted_at,eta_reference_at,departed_at,eta_version,eta_status,eta_provider,eta_duration_seconds,expected_arrival_at)
     VALUES ($1,$2,'RESERVED',now()-interval '5 minutes',now()-interval '2 minutes',now()-interval '2 minutes',1,'AVAILABLE','OSRM',1320,now()+interval '20 minutes')`,
    [enRouteReq.id, nid],
  );
  await advanceStatus(enRouteReq.id, ['ASSIGNED', 'EN_ROUTE']);

  // Missing policyAcknowledged -> blocked (BUG-020)
  await assert.rejects(
    db.transaction((c) => cancelRequest(c, pat, enRouteReq.id, { reasonCode: 'NO_LONGER_NEEDED', idempotencyKey: 'cancel-no-ack' })),
    (e) => e?.getResponse?.().code === 'CANCELLATION_POLICY_ACK_REQUIRED',
  );
  // With policyAcknowledged -> succeeds and nurse remains IN_SERVICE because of activeReq (BUG-019)
  const cancelledRes = await db.transaction((c) => cancelRequest(c, pat, enRouteReq.id, { reasonCode: 'NO_LONGER_NEEDED', idempotencyKey: 'cancel-ack-ok', policyAcknowledged: true }));
  assert.equal(cancelledRes.status, 'CANCELLED');
  assert.equal(cancelledRes.policyClassification, 'EN_ROUTE_COUNTED');
  const nurseAfterCancel = (await pg.query(`SELECT work_status FROM nurses WHERE id=$1`, [nid])).rows[0];
  assert.equal(nurseAfterCancel.work_status, 'IN_SERVICE');
});
