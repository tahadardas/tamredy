import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPglite } from './helpers/migrated-pglite.mjs';
import { MarketplaceService } from '../dist/marketplace/marketplace.service.js';
import { ProposalsService } from '../dist/marketplace/proposals.service.js';

test('nurse sees matching open requests and patient sees one row per active proposal', async t => {
  const { pg, db } = await buildPglite();
  t.after(() => pg.close());
  const one = async (sql, params) => (await db.query(sql, params)).rows[0];
  const patient = await one("INSERT INTO users(phone_e164,role) VALUES('+963911111120','PATIENT') RETURNING id");
  const nurseUser = await one("INSERT INTO users(phone_e164,role,display_name) VALUES('+963922222220','NURSE','سارة') RETURNING id");
  const nurse = await one('INSERT INTO nurses(user_id,verified) VALUES($1,true) RETURNING id', [nurseUser.id]);
  await db.query(`INSERT INTO nurse_credentials(nurse_id,license_ref,expires_at,approved,review_status)
    VALUES($1,'PRIVATE-1234',now()+interval '1 year',true,'APPROVED'),
          ($1,'PRIVATE-5678',now()+interval '2 years',true,'APPROVED')`, [nurse.id]);
  const service = await one("INSERT INTO services(code,title_ar,price_amount) VALUES('VISIBILITY_TEST','عناية تمريضية',100) RETURNING id");
  const beneficiary = await one("INSERT INTO beneficiaries(owner_user_id,display_name,consent_status) VALUES($1,'مستفيد','GRANTED') RETURNING id", [patient.id]);
  const request = await one(`INSERT INTO care_requests(requester_user_id,beneficiary_id,service_id,location,location_source,
    address_text,price_amount,currency_code,commission_bps,status,booking_mode,open_expires_at)
    VALUES($1,$2,$3,1,'MANUAL_PIN','عنوان خاص',100,'SYP_NEW',2000,'OPEN_FOR_PROPOSALS','OPEN',now()+interval '1 hour') RETURNING id`,
  [patient.id, beneficiary.id, service.id]);
  await db.query('INSERT INTO care_request_items(request_id,service_id,unit_price,expected_minutes) VALUES($1,$2,100,45)', [request.id, service.id]);
  const marketplace = new MarketplaceService(db);
  const proposals = new ProposalsService(db);

  await t.test('requires approved skills and returns the new request without a private address', async () => {
    assert.deepEqual((await marketplace.listOpenRequests(nurseUser.id, {})).requests, []);
    await db.query('INSERT INTO nurse_skills(nurse_id,service_id,approved) VALUES($1,$2,true)', [nurse.id, service.id]);
    const { requests } = await marketplace.listOpenRequests(nurseUser.id, {});
    assert.deepEqual(requests.map(row => row.id), [request.id]);
    assert.equal(requests[0].service_title, 'عناية تمريضية');
    assert.equal('address_text' in requests[0], false);
  });

  await t.test('returns empty before any proposal, then one row with authentic statistics and a masked license', async () => {
    assert.deepEqual(await proposals.listRequestProposals(patient.id, request.id), []);
    const proposal = await one(`INSERT INTO marketplace_proposals(request_id,nurse_id,proposed_arrival_at,
      estimated_service_minutes,estimated_nurse_earning,expires_at)
      VALUES($1,$2,now()+interval '30 minutes',45,80,now()+interval '5 minutes') RETURNING id`, [request.id, nurse.id]);
    const rows = await proposals.listRequestProposals(patient.id, request.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, proposal.id);
    assert.equal(rows[0].nurse_name, 'سارة');
    assert.equal(Number(rows[0].nurse_rating), 4);
    assert.equal(rows[0].completed_orders_count, 0);
    assert.equal(rows[0].license_tail, '5678');
    assert.equal('phone_e164' in rows[0], false);
    await assert.rejects(proposals.listRequestProposals(nurseUser.id, request.id), {response:{code:'REQUEST_NOT_FOUND'}});
  });
});
