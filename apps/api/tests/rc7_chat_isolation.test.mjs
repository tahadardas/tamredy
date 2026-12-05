import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {ChatService} from '../dist/chat/chat.service.js';
import {ConversationAuthorizationService} from '../dist/chat/conversation-authorization.service.js';
import {LiveGateway} from '../dist/realtime/live.gateway.js';
import {buildPglite} from './helpers/migrated-pglite.mjs';

test('assignment chat isolation, sender replays, and committed notification envelopes', async t=>{
  const {db,pg}=await buildPglite();
  t.after(()=>pg.close());
  const one=async (sql,params=[]) => (await db.query(sql,params)).rows[0];
  const user=async (phone,role) => (await one(`
    INSERT INTO users(phone_e164,role,display_name) VALUES($1,$2,'حساب اختبار') RETURNING id
  `,[phone,role])).id;
  const patient=await user('+963911107001','PATIENT');
  const nurseA=await user('+963911107002','NURSE');
  const nurseB=await user('+963911107003','NURSE');
  const nurseProfile=async id => (await one('INSERT INTO nurses(user_id) VALUES($1) RETURNING id',[id])).id;
  const [profileA,profileB]=await Promise.all([nurseProfile(nurseA),nurseProfile(nurseB)]);
  const beneficiary=(await one(`
    INSERT INTO beneficiaries(owner_user_id,display_name,consent_status) VALUES($1,'المستفيد','GRANTED') RETURNING id
  `,[patient])).id;
  const service=(await one(`INSERT INTO services(code,title_ar,price_amount)
    VALUES('RC7_CHAT','خدمة اختبار',100) RETURNING id`)).id;
  const requestId=async status => (await one(`INSERT INTO care_requests(
    requester_user_id,beneficiary_id,service_id,location,location_source,address_text,
    price_amount,currency_code,commission_bps,status
  ) VALUES($1,$2,$3,33.5,'MANUAL_PIN','دمشق',100,'SYP_NEW',200,$4) RETURNING id`,
  [patient,beneficiary,service,status])).id;
  const request=await requestId('ASSIGNED');
  const assign=async nurse => (await one(
    'INSERT INTO request_assignments(request_id,nurse_id) VALUES($1,$2) RETURNING id',[request,nurse],
  )).id;
  const release=id=>db.query(`UPDATE request_assignments
    SET status='RELEASED',released_at=now(),reason='RC7_TEST_RELEASE' WHERE id=$1`,[id]);
  const authorization=new ConversationAuthorizationService(db);
  const chat=new ChatService(db,{sendToUser(){assert.fail('chat must publish only through the outbox');}},authorization);
  const gateway=new LiveGateway(db,{},{},{},{},undefined,undefined,undefined,authorization);
  const a=await assign(profileA);
  const [openedByPatient, openedByNurse]=await Promise.all([
    chat.getOrCreateVisitConversation(request,patient),chat.getOrCreateVisitConversation(request,nurseA),
  ]);
  assert.equal(openedByPatient.id,openedByNurse.id);
  assert.equal(openedByNurse.assignment_id,a);
  const first=openedByNurse.id;

  const clientMessageId=randomUUID();
  const dto={clientMessageId,content:'معلومات للممرض الأول'};
  const attempts=await Promise.all(Array.from({length:5},()=>chat.sendMessage(patient,first,dto)));
  assert.equal(new Set(attempts.map(message=>message.id)).size,1);
  assert.equal(attempts.filter(message=>!message.replayed).length,1);
  assert.equal(attempts[1].replayed,true);
  await assert.rejects(chat.sendMessage(patient,first,{...dto,content:'محتوى مختلف'}),
    {response:{code:'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD'}});
  const independent=await chat.sendMessage(nurseA,first,{...dto,content:'رسالة الممرض'});
  assert.notEqual(independent.id,attempts[0].id);
  const firstEvent=await one(`SELECT payload,realtime_published_at FROM outbox_events WHERE
    aggregate_id=$1 AND event_type='chat.message' AND payload->>'recipientUserId'=$2`,[first,nurseA]);
  assert.equal(firstEvent.realtime_published_at,null);
  assert.equal(firstEvent.payload.assignmentId,a);
  assert.equal(firstEvent.payload.requestId,request);
  assert.equal(firstEvent.payload.messageId,attempts[0].id);
  assert.equal(firstEvent.payload.recipientRole,'NURSE');
  assert.equal(firstEvent.payload.targetApp,'NURSE_APP');
  assert.equal(typeof firstEvent.payload.eventId,'string');
  for (const field of ['content','message','snippet','attachmentUrl']) assert.ok(!(field in firstEvent.payload));
  assert.equal(await gateway.canAccessEntity(nurseA,'chat.message',firstEvent.payload),true);

  await release(a);
  assert.equal((await one('SELECT status FROM conversations WHERE id=$1',[first])).status,'CLOSED');
  assert.equal(await gateway.canAccessEntity(nurseA,'chat.message',firstEvent.payload),false);
  await assert.rejects(chat.sendMessage(nurseA,first,{content:'المحادثة مغلقة'}),{status:409,response:{code:'CONVERSATION_CLOSED'}});
  assert.equal((await chat.getSnapshot(nurseA,first)).conversation.can_send,false);
  const b=await assign(profileB);
  const second=(await chat.getOrCreateVisitConversation(request,nurseB)).id;
  assert.notEqual(second,first);
  const secondMessage=await chat.sendMessage(patient,second,{content:'معلومات للممرض الجديد'});
  const secondEvent=(await one(`SELECT payload FROM outbox_events WHERE aggregate_id=$1 AND event_type='chat.message'`,[second])).payload;
  assert.equal(secondEvent.assignmentId,b);
  assert.equal(secondEvent.recipientUserId,nurseB);
  assert.equal(await gateway.canAccessEntity(nurseB,'chat.message',secondEvent),true);
  assert.equal(await gateway.canAccessEntity(nurseA,'chat.message',secondEvent),false);
  assert.equal(await gateway.canAccessEntity(nurseB,'chat.message',{...secondEvent,assignmentId:a}),false);
  assert.equal(await gateway.canAccessEntity(nurseB,'chat.message',{...secondEvent,targetApp:'PATIENT_APP'}),false);
  assert.deepEqual((await chat.listUserConversations(nurseA)).map(c=>c.id),[first]);
  assert.deepEqual((await chat.listUserConversations(nurseB)).map(c=>c.id),[second]);
  assert.deepEqual(new Set((await chat.getMessages(nurseA,first)).map(message=>message.content)),
    new Set(['معلومات للممرض الأول','رسالة الممرض']));
  await assert.rejects(chat.getMessages(nurseA,second),{status:403});
  await assert.rejects(chat.getMessages(nurseB,first),{status:403});
  await assert.rejects(chat.markRead(patient,first,secondMessage.id),{status:404});
  assert.deepEqual(await chat.getMessages(patient,first,50,secondMessage.id),[]);
  await db.query("UPDATE chat_messages SET created_at='2026-01-03T11:00:00.123456Z' WHERE id=$1",[secondMessage.id]);
  await chat.markRead(nurseB,second,secondMessage.id);
  const receipts = await chat.getMessages(patient,second);
  assert.equal(receipts[0].is_read,true);
  const cursor=await one(`SELECT to_char(last_read_at AT TIME ZONE 'UTC','US') AS micros
    FROM conversation_members WHERE conversation_id=$1 AND user_id=$2`,[second,nurseB]);
  assert.equal(cursor.micros,'123456');

  const unrelated=await requestId('ASSIGNED');
  // A fresh assignment isolates the foreign key from the one-conversation-per-assignment index.
  const otherRequest=await requestId('ASSIGNED');
  const detached=(await one('INSERT INTO request_assignments(request_id,nurse_id) VALUES($1,$2) RETURNING id',
    [otherRequest,profileA])).id;
  await assert.rejects(db.query(`
    INSERT INTO conversations(request_id,assignment_id,type) VALUES($1,$2,'VISIT')
  `,[unrelated,detached]),{code:'23503'});
  await assert.rejects(db.query(`
    INSERT INTO conversations(request_id,assignment_id,type) VALUES($1,$2,'VISIT')
  `,[request,b]),{code:'23505'});

  // An isolated persistence failure must roll back both the message and notification.
  await pg.exec(`
    CREATE FUNCTION fail_chat_event_for_rc7_test() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'rc7 injected outbox persistence failure'; END; $$;
    CREATE TRIGGER fail_chat_event_for_rc7_test BEFORE INSERT ON outbox_events
    FOR EACH ROW WHEN (NEW.event_type='chat.message') EXECUTE FUNCTION fail_chat_event_for_rc7_test();
  `);
  const retry={content:'محاولة حفظ',clientMessageId:randomUUID()};
  await assert.rejects(chat.sendMessage(patient,second,retry),/rc7 injected outbox persistence failure/);
  assert.equal((await chat.getMessages(patient,second)).length,1);
  assert.equal((await one(`SELECT count(*)::int AS count FROM outbox_events
    WHERE aggregate_id=$1 AND event_type='chat.message'`,[second])).count,1);
  await pg.exec('DROP TRIGGER fail_chat_event_for_rc7_test ON outbox_events');
  assert.equal((await chat.sendMessage(patient,second,retry)).replayed,false);
});
