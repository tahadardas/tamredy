import test from 'node:test';
import assert from 'node:assert/strict';
import {ChatService} from '../dist/chat/chat.service.js';
import {ChatController} from '../dist/chat/chat.controller.js';
import {featureCapabilities} from '../../../packages/backend-policy/capabilities.mjs';

test('chat upload and attachment-shaped messages remain disabled by policy',async()=>{
  const membership=[];
  const auth={
    async lockForWrite(){},
    async assertAllowed(user,conversation,op){membership.push([user,conversation,op]);},
  };
  const chat=new ChatService({transaction:fn=>fn({})},undefined,auth);
  const controller=new ChatController(chat,{});
  const disabled=error=>error.getStatus()===503 && error.getResponse().code==='CHAT_ATTACHMENTS_DISABLED';
  assert.equal(featureCapabilities({CHAT_ATTACHMENTS_ENABLED:'true'}).chatAttachmentsEnabled,false);
  await assert.rejects(controller.uploadAttachment({user:{id:'user'}},'thread'),disabled);
  await assert.rejects(chat.sendMessage('user','thread',{content:'رسالة',attachmentUrl:'https://example.invalid/a'}),disabled);
  await assert.rejects(chat.sendMessage('user','thread',{content:'رسالة',attachmentMeta:{filename:'file.pdf'}}),disabled);
  await assert.rejects(chat.sendMessage('user','thread',{content:'رسالة',messageType:'PDF'}),disabled);
  assert.deepEqual(membership.map(entry=>entry[2]),['UPLOAD','SEND','SEND','SEND']);
});
