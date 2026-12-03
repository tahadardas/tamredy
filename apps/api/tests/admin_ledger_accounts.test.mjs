import assert from 'node:assert/strict';
import test from 'node:test';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { buildPglite } from './helpers/migrated-pglite.mjs';
import { AdminController } from '../dist/admin/admin.controller.js';
import { AdminUsersController } from '../dist/admin/admin-users.controller.js';
import { LedgerService } from '../dist/wallet/ledger.service.js';

process.env.JWT_SECRET ??= 'test-cursor-signing-key-with-at-least-32-chars';

test('admin account search and ledger use stored records', async t => {
  const { db, pg } = await buildPglite({ pg_trgm });
  t.after(() => pg.close());
  await pg.exec('CREATE EXTENSION pg_trgm');
  const adminId = (await db.query(`INSERT INTO users(phone_e164,role,display_name)
    VALUES('+963911000011','ADMIN','مدير العمليات') RETURNING id`)).rows[0].id;
  const admin = { user: { id: adminId, role: 'ADMIN' } };
  const reviewer = { user: { id: adminId, role: 'CLINICAL_REVIEWER' } };
  const controls = new AdminController(db);

  await t.test('account search normalizes names and phone numbers before pagination', async () => {
    const users = new AdminUsersController(db);
    await db.query(`INSERT INTO users(phone_e164,role,status,display_name,created_at) VALUES
      ('+963994123456','PATIENT','ACTIVE','مُحَمَّد أحمد البري',now()-interval '2 days'),
      ('+963994123457','PATIENT','DELETED','محمد أحمد البري',now()),
      ('+963994123458','NURSE','ACTIVE','محمد البري',now()),
      ('+963994123459','CLINICAL_REVIEWER','ACTIVE','مراجع العدوي',now())`);
    await db.query(`INSERT INTO users(phone_e164,role,display_name)
      SELECT '+96393300'||lpad(n::text,4,'0'), 'PATIENT', 'حساب آخر' FROM generate_series(1,51) n`);
    const name = await users.list(admin, 'PATIENT', '1', 'احمد البري');
    assert.deepEqual(name.items.map(item => item.phone_e164), ['+963994123456']);
    assert.equal(name.hasMore, false);
    assert.deepEqual((await users.list(admin, 'PATIENT', '1', '٠٩٩٤ ١٢٣٤٥٦')).items.map(
      item => item.phone_e164,
    ), ['+963994123456']);
    assert.deepEqual((await users.list(admin, 'STAFF', '1', 'العدوي')).items.map(
      item => item.role,
    ), ['CLINICAL_REVIEWER']);
    assert.equal((await users.list(admin, 'PATIENT', '1', '%')).items.length, 0);
    await assert.rejects(users.list(reviewer, 'PATIENT'), error => error.getStatus() === 403);
  });

  await t.test('ledger returns genuine amounts, correct statuses and a stable next page', async () => {
    assert.deepEqual(await controls.ledger(admin), {items: [], hasMore: false, nextCursor: null});
    assert.throws(() => controls.ledger(reviewer), error => error.getStatus() === 403);
    assert.throws(() => controls.ledger(admin, '51'), error => error.getStatus() === 400);
    const ledger = new LedgerService();
    const amount = '9007199254740991.01';
    const posted = await db.transaction(client => ledger.postTransaction(client, {
      transactionType: 'NURSE_SETTLEMENT', referenceType: 'NURSE', referenceId: 'ref-nurse',
      currencyCode: 'SYP_NEW', idempotencyKey: 'test-ledger-post', actorUserId: adminId,
      legs: [
        {accountId: 'CASH_CLEARING', debitAmount: amount, creditAmount: '0'},
        {accountId: 'NURSE_RECEIVABLE', debitAmount: '0', creditAmount: amount},
      ],
    }));
    const missingLegs = (await db.query(`INSERT INTO financial_transactions(id,transaction_type,reference_type,
      currency_code,idempotency_key,payload_digest,posted_at)
      VALUES(gen_random_uuid(),'LEGACY_IMPORT','VISIT','USD','test-no-legs',repeat('a',64),now()+interval '1 second')
      RETURNING id`)).rows[0].id;

    const first = await controls.ledger(admin, '1');
    assert.equal(first.hasMore, true);
    assert.equal(first.items[0].id, missingLegs);
    assert.equal(first.items[0].balanced, false);
    assert.deepEqual(first.items[0].currency_totals, []);
    const second = await controls.ledger(admin, '1', first.nextCursor);
    assert.equal(second.hasMore, false);
    const [entry] = second.items;
    assert.equal(entry.id, posted.transactionId);
    assert.equal(entry.balanced, true);
    assert.equal(entry.reference_id, 'ref-nurse');
    assert.equal(entry.currency_totals[0].currency, 'SYP_NEW');
    assert.equal(entry.currency_totals[0].debit, amount);
    assert.equal(entry.currency_totals[0].credit, amount);
    assert.ok(entry.currency_totals[0].legs.some(leg => leg.account === 'CASH_CLEARING' && leg.name === 'النقد قيد التسوية'));
    const audit = await db.query(`SELECT target_id FROM audit_log
      WHERE actor_user_id=$1 AND action='financial.ledger_viewed' ORDER BY id`, [adminId]);
    assert.deepEqual(audit.rows.map(row => row.target_id), [missingLegs, posted.transactionId]);
  });
});
