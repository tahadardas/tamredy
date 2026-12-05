import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync} from 'node:child_process';
import {readFileSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import pg from 'pg';
import {requiredMigrations} from '../../../packages/backend-policy/schema.mjs';

const upgrades = [
  {from:'RC6',through:108,dbUrl:process.env.TEST_RC7_UPGRADE_DATABASE_URL,database:'tamreedy_test_upgrade_rc7',
    first:'109_rc7_assignment_chat_isolation'},
  {from:'RC7',through:113,dbUrl:process.env.TEST_RC8_UPGRADE_DATABASE_URL,database:'tamreedy_test_upgrade_rc8',
    first:'114_rc8_clinical_execution_identity'},
  {from:'RC8',through:116,dbUrl:process.env.TEST_RC9_UPGRADE_DATABASE_URL,database:'tamreedy_test_upgrade_rc9',
    first:'117_rc9_worker_wakeup'},
];
const sqlDirectory=new URL('../../../infra/db/migrations/',import.meta.url);

async function applyBaseline(client,through) {
  await client.query('CREATE TABLE schema_migrations(name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
  const files=readdirSync(sqlDirectory).filter(file=>/^\d{3}_.+\.sql$/.test(file)).sort();
  for(const file of files.filter(name=>Number(name.slice(0,3))<=through)) {
    await client.query('BEGIN');
    try {
      await client.query(readFileSync(new URL(file,sqlDirectory),'utf8'));
      await client.query('INSERT INTO schema_migrations(name) VALUES($1)',[file]);
      await client.query('COMMIT');
    } catch(error) {
      await client.query('ROLLBACK');
      throw error;
    }
  }
}

async function integrity(q) {
  const columns=(await q(`SELECT table_name,column_name FROM information_schema.columns
    WHERE table_schema='public' AND table_name=ANY($1)`,
  [['conversations','request_assignments','nurse_locations','billing_exceptions','billing_travel_evidence','clinical_observations']])).rows;
  const found=new Set(columns.map(row=>row.table_name+'.'+row.column_name));
  for (const required of [
    'conversations.assignment_id','request_assignments.source_type','request_assignments.source_id',
    'nurse_locations.reconciliation_required','billing_exceptions.invoice_id','billing_exceptions.assignment_id',
    'billing_exceptions.resolved_by_user_id','billing_exceptions.idempotency_key',
    'billing_travel_evidence.assignment_id','clinical_observations.assignment_id',
  ]) assert.ok(found.has(required),'Missing: '+required);
  const keys=(await q(`SELECT conrelid::regclass::text AS relation,pg_get_constraintdef(oid) AS expression
    FROM pg_constraint WHERE conrelid IN ('conversations'::regclass,'request_assignments'::regclass,'billing_exceptions'::regclass)`)).rows;
  assert.ok(keys.some(row=>row.relation==='conversations'&&/FOREIGN KEY.*request_id.*assignment_id.*REFERENCES request_assignments/i.test(row.expression)),
    'Expected a cross-request conversation/assignment foreign key');
  const indexes=(await q("SELECT tablename,indexdef FROM pg_indexes WHERE schemaname='public'")).rows;
  assert.ok(indexes.some(row=>row.tablename==='conversations'&&/CREATE UNIQUE INDEX.*assignment_id.*WHERE/i.test(row.indexdef)),
    'Missing unique partial visit conversation index');
  assert.ok(indexes.some(row=>row.tablename==='request_assignments'&&/CREATE UNIQUE INDEX.*source_type.*source_id.*WHERE/i.test(row.indexdef)),
    'Missing unique partial assignment source index');
  assert.ok(indexes.some(row=>row.tablename==='billing_exceptions'&&/CREATE UNIQUE INDEX.*(assignment_id.*invoice_id|invoice_id.*assignment_id)/i.test(row.indexdef)),
    'Missing duplicate billing exception guard');
  assert.ok(indexes.some(row=>row.tablename==='nurse_locations'&&/accepted_received_at/.test(row.indexdef)),
    'Missing durable accepted GPS point index');
  const triggers=(await q("SELECT tgname FROM pg_trigger WHERE NOT tgisinternal")).rows.map(row=>row.tgname);
  for (const required of ['trg_dispatch_ready','trg_outbox_ready']) assert.ok(triggers.includes(required),'Missing '+required);
}

for (const {from,through,dbUrl,database,first} of upgrades) {
test(`${from} upgrade preserves historical records and installs release integrity checks`,{
  skip:!dbUrl&&`Provide a disposable ${database} schema`,
  timeout:120_000,
},async t=>{
  const parsed=new URL(dbUrl);
  assert.equal(parsed.hostname,'127.0.0.1');
  assert.equal(parsed.pathname,'/'+database);
  assert.notEqual(dbUrl,process.env.DATABASE_URL);
  const client=new pg.Client({connectionString:dbUrl});
  await client.connect();
  t.after(()=>client.end());
  const q=(query,params)=>client.query(query,params);
  assert.equal((await q("SELECT to_regclass('public.users') AS name")).rows[0].name,null);
  await applyBaseline(client,through);
  const historical=(await q(`WITH p AS (
      INSERT INTO users(phone_e164,role,display_name) VALUES('+999700099001','PATIENT','مريض اصطناعي') RETURNING id
    ), c AS (
      INSERT INTO conversations(type) VALUES('SUPPORT') RETURNING id
    ), owner AS (
      INSERT INTO patient_support_conversations(patient_user_id,conversation_id) SELECT p.id,c.id FROM p CROSS JOIN c
    ), member AS (
      INSERT INTO conversation_members(conversation_id,user_id,role) SELECT c.id,p.id,'PATIENT' FROM p CROSS JOIN c
    ) INSERT INTO chat_messages(conversation_id,sender_user_id,content)
      SELECT c.id,p.id,'سجل عربي سابق لاختبار الترحيل' FROM c CROSS JOIN p RETURNING id,content`)).rows[0];
  const migrate=()=>execFileSync(process.execPath,[fileURLToPath(new URL('../../../infra/db/migrate.mjs',import.meta.url))],{
    encoding:'utf8',env:{...process.env,DATABASE_URL:dbUrl},
  });
  assert.ok(migrate().includes("applied: "+first));
  assert.equal(migrate().trim(),'');
  const applied=(await q('SELECT name FROM schema_migrations ORDER BY name')).rows.map(row=>row.name);
  assert.deepEqual(applied,[...requiredMigrations].sort());
  assert.deepEqual((await q('SELECT id,content FROM chat_messages WHERE id=$1',[historical.id])).rows,[historical]);
  assert.equal((await q('SELECT count(*)::int AS n FROM financial_unbalanced_transactions')).rows[0].n,0);
  await integrity(q);
});
}
