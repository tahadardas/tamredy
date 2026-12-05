import 'dart:async';
import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:tamreedy_core/tamreedy_core.dart';

class _ChatApi extends TamreedyApi {
  int opens = 0;
  final attempts = <String>[];
  bool closed = false;
  String user = 'original-user';
  Map<String,dynamic>? sent;
  Completer<Map<String,dynamic>>? delayed;

  @override
  Future<String?> currentUserId() async => user;

  @override
  Future<int?> sessionGeneration() async => 1;

  @override
  Future<Map<String,dynamic>> getMap(String path,{CancelToken? cancelToken}) async {
    expect(path,startsWith('/v1/conversations/thread/messages'));
    if (delayed case final waiting?) return waiting.future;
    return {
      'conversation':{'id':'thread','type':'VISIT','request_id':'request','assignment_id':'assignment','can_send':!closed},
      'items':[if (sent!=null) sent],
    };
  }

  @override
  Future<Map<String,dynamic>> post(String path,[Map<String,dynamic>? body,Map<String,String>? headers,CancelToken? cancelToken]) async {
    if (path.startsWith('/v1/conversations/visit/request')) {
      opens++;
      return {'id':'thread'};
    }
    expect(path,'/v1/conversations/thread/messages');
    final id = body!['clientMessageId'] as String;
    attempts.add(id);
    sent = {'id':'message','conversation_id':'thread','sender_user_id':user,'client_message_id':id,
      'content':body['content'],'created_at':'2026-01-03T11:00:00.123456Z'};
    if (attempts.length==1) {
      sent = null;
      throw const ApiFailure(kind:ApiErrorKind.timeout,messageAr:'انتهت مهلة الاتصال');
    }
    return sent!;
  }
}

void main() {
  test('empty thread opens once, failed draft survives refresh, and retries keep their key',() async {
    final api=_ChatApi();
    final events=RealtimeEventBus()..setConnected(true);
    final store=ConversationStore(api:api,events:events,requestId:'request',expectedAssignmentId:'assignment');
    addTearDown(() {store.dispose();events.dispose();});
    await store.refresh();
    expect(store.identity?.assignmentId,'assignment');
    expect(store.canSend,true);
    expect(store.messages('الطرف الآخر'),isEmpty);
    await store.send('رسالة');
    final failed=store.messages('الطرف الآخر').single;
    expect(failed.isFailed,true);
    await store.refresh();
    expect(store.messages('الطرف الآخر').single.id,failed.id);
    await store.send(failed.text,retryId:failed.id);
    expect(api.attempts,[failed.id,failed.id]);
    await store.refresh();
    expect(store.messages('الطرف الآخر').single.id,'message');
    expect(api.opens,1);
    api.closed=true;
    await store.refresh();
    expect(store.canSend,false);
    await store.send('رسالة أخرى');
    expect(api.attempts,hasLength(2));
  });

  test('logout clears the thread even when a fetch returns afterwards',() async {
    final api=_ChatApi();
    final events=RealtimeEventBus()..setConnected(true);
    final store=ConversationStore(api:api,events:events,requestId:'request',expectedAssignmentId:'assignment');
    addTearDown(() {store.dispose();events.dispose();});
    await store.refresh();
    final waiting=api.delayed=Completer<Map<String,dynamic>>();
    final fetch=store.refresh();
    api.user='next-user';
    api.authSessionSignal.value=AuthSessionSignal.signedOut;
    waiting.complete({'conversation':{'id':'thread'},'items':[]});
    await fetch;
    expect(store.messages('الطرف الآخر'),isEmpty);
    expect(store.identity,isNull);
    expect(store.canSend,false);
  });
}
