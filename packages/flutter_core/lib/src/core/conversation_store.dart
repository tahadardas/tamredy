import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart';

import '../api.dart';
import '../design/widgets/aero_chat_view.dart';
import '../errors.dart';
import 'api_models.dart';
import 'realtime_bus.dart';

class ConversationIdentity {
  const ConversationIdentity({
    required this.ownerUserId,
    required this.conversationId,
    required this.type,
    this.requestId,
    this.assignmentId,
  });

  final String ownerUserId;
  final String conversationId;
  final String? requestId;
  final String? assignmentId;
  final String type;
}

class _OutgoingMessage {
  const _OutgoingMessage(this.identity, this.id, this.content, this.createdAt, {this.failed = false});

  final ConversationIdentity identity;
  final String id;
  final String content;
  final DateTime createdAt;
  final bool failed;

  _OutgoingMessage failure() => _OutgoingMessage(identity, id, content, createdAt, failed: true);
}

class ConversationStore extends ChangeNotifier {
  ConversationStore({
    required this.api,
    required this.events,
    this.requestId,
    this.expectedAssignmentId,
    this.conversationId,
    this.support = false,
  }) {
    api.authSessionSignal.addListener(_authChanged);
    _events = events.whereType(const {'chat.message','chat.read','request.cancelled','request.assigned','visit.complete'}).listen(_onEvent);
    _connection = events.connectionStateStream.listen((_) {
      _updatePolling();
      refresh();
    });
    _updatePolling();
  }

  final TamreedyApi api;
  final RealtimeEventBus events;
  final String? requestId;
  final String? expectedAssignmentId;
  final String? conversationId;
  final bool support;

  late final StreamSubscription<RealtimeEvent> _events;
  late final StreamSubscription<bool> _connection;
  Timer? _poll;
  CancelToken _cancel = CancelToken();
  int _epoch = 0;
  int? _session;
  String? _owner;
  String? _openedId;
  String? _olderCursor;
  String? _readCursor;
  Future<void>? _fetching;
  bool _dirty = false;
  bool _stopped = false;
  bool _closed = false;
  bool loading = false;
  bool loaded = false;
  bool canSend = false;
  String? error;
  ConversationIdentity? identity;
  final _server = <String, Map<String,dynamic>>{};
  final _outgoing = <String,_OutgoingMessage>{};

  bool get hasOlder => _olderCursor != null;

  void _authChanged() {
    if (api.authSessionSignal.value != null) _clear();
  }

  void _clear({bool notify = true}) {
    if (_stopped) return;
    _stopped = true;
    _epoch++;
    _cancel.cancel('conversation context ended');
    _poll?.cancel();
    unawaited(_events.cancel());
    unawaited(_connection.cancel());
    api.authSessionSignal.removeListener(_authChanged);
    _server.clear();
    _outgoing.clear();
    identity = null;
    loaded = false;
    loading = false;
    canSend = false;
    if (notify) {
      error = 'انتهت جلسة المحادثة.';
      notifyListeners();
    }
  }

  @override
  void dispose() {
    _clear(notify:false);
    super.dispose();
  }

  bool _current(int epoch) => !_stopped && _epoch == epoch && !_cancel.isCancelled;

  Future<bool> _sessionMatches(int epoch) async {
    final user = await api.currentUserId();
    final session = await api.sessionGeneration();
    if (!_current(epoch)) return false;
    if (_owner != null && (_owner != user || _session != session)) {
      _clear();
      return false;
    }
    if (user == null || user.isEmpty) {
      _clear();
      return false;
    }
    _owner = user;
    _session = session;
    return true;
  }

  void _updatePolling() {
    _poll?.cancel();
    _poll = _stopped || events.isConnected ? null : Timer.periodic(
      const Duration(seconds:12), (_) { if (loaded) refresh(); },
    );
  }

  void _onEvent(RealtimeEvent event) {
    final current = identity;
    if (current == null) return;
    final scopedChat = event.payload['conversationId'] == current.conversationId;
    final visitChanged = !event.type.startsWith('chat.') &&
        current.requestId != null && event.payload['requestId'] == current.requestId;
    if (scopedChat || visitChanged) refresh();
  }

  Future<void> refresh({bool earlier = false}) {
    if (_stopped) return Future.value();
    final running = _fetching;
    if (running != null) {
      if (!earlier) _dirty = true;
      return running;
    }
    final before = earlier ? _olderCursor : null;
    if (earlier && before == null) return Future.value();
    final epoch = _epoch;
    late final Future<void> task;
    task = _fetch(epoch,before).whenComplete(() {
      if (!identical(_fetching,task)) return;
      _fetching = null;
      if (_dirty && _current(epoch)) {
        _dirty = false;
        unawaited(refresh());
      }
    });
    _fetching = task;
    return task;
  }

  Future<void> _fetch(int epoch,String? before) async {
    loading = true;
    notifyListeners();
    try {
      if (!await _sessionMatches(epoch)) return;
      _openedId ??= conversationId;
      if (_openedId == null) {
        final open = support ? '/v1/conversations/support' : Uri(
          path:'/v1/conversations/visit/$requestId',
          queryParameters: { 'assignmentId': ?expectedAssignmentId },
        ).toString();
        final response = await api.post(open, null, null, _cancel);
        if (!await _sessionMatches(epoch)) return;
        final id = response['id'];
        if (id is! String || id.isEmpty) throw const FormatException('Missing conversation id');
        _openedId = id;
      }
      final path = Uri(path:'/v1/conversations/$_openedId/messages',queryParameters:{
        'snapshot':'1','before':?before,
      }).toString();
      final snapshot = await api.getMap(path,cancelToken:_cancel);
      if (!await _sessionMatches(epoch)) return;
      final metadata = snapshot['conversation'];
      final items = snapshot['items'];
      if (metadata is! Map || items is! List || metadata['id'] != _openedId) {
        throw const FormatException('Invalid conversation snapshot');
      }
      final type = metadata['type'];
      final assignment = metadata['assignment_id'] as String?;
      if (type is! String || (support && type != 'SUPPORT') ||
          (expectedAssignmentId != null && expectedAssignmentId != assignment) ||
          (identity != null && identity!.assignmentId != assignment)) {
        throw const ApiFailure(kind:ApiErrorKind.conflict,code:'ASSIGNMENT_CONTEXT_CHANGED',
          messageAr:'تغيّر إسناد الزيارة. افتح المحادثة الصحيحة من تفاصيل الزيارة.');
      }
      identity ??= ConversationIdentity(ownerUserId:_owner!, conversationId:_openedId!, type:type,
        requestId:metadata['request_id'] as String?,assignmentId:assignment);
      _closed = _closed || metadata['can_send'] == false;
      canSend = !_closed && metadata['can_send'] == true;
      final page = items.whereType<Map<String,dynamic>>().toList();
      for (final item in page) { _merge(item); }
      if (!loaded || before != null) _olderCursor = page.length==50 ? page.first['id'] as String? : null;
      loaded = true;
      error = null;
      if (before == null) {
        for (final item in page.reversed) {
          if (item['sender_user_id'] != _owner && item['id'] is String) {
            unawaited(_markRead(item['id'] as String,epoch));
            break;
          }
        }
      }
    } catch (failure) {
      if (_current(epoch)) {
        final mapped = mapApiFailure(failure,fallback:'تعذر تحميل المحادثة.');
        if (mapped.kind==ApiErrorKind.forbidden || mapped.kind==ApiErrorKind.sessionExpired) {
          _server.clear();
          _outgoing.clear();
          canSend = false;
          loaded = false;
        }
        error = mapped.messageAr;
      }
    } finally {
      if (_current(epoch)) { loading = false; notifyListeners(); }
    }
  }

  void _merge(Map<String,dynamic> message) {
    final id = message['id'];
    if (id is! String || message['conversation_id'] != identity?.conversationId) return;
    final existing = _server[id];
    _server[id] = {...message, if (existing?['is_read']==true) 'is_read':true};
    final pendingId = message['client_message_id'];
    if (pendingId is String && message['sender_user_id']==_owner) _outgoing.remove(pendingId);
  }

  Future<void> _markRead(String messageId,int epoch) async {
    if (_readCursor==messageId || !_current(epoch)) return;
    _readCursor = messageId;
    try {
      await api.post('/v1/conversations/$_openedId/read',{'messageId':messageId},null,_cancel);
    } catch (_) {
      if (_current(epoch) && _readCursor==messageId) _readCursor = null;
    }
  }

  Future<String?> send(String text,{String? retryId}) async {
    final current = identity;
    final epoch = _epoch;
    final content = text.trim();
    if (_stopped || !canSend || current==null || content.isEmpty) return null;
    final old = retryId==null ? null : _outgoing[retryId];
    if (retryId!=null && (old==null || old.identity!=current || !old.failed || old.content!=content)) return null;
    final id = old?.id ?? api.newIdempotencyKey();
    final pending = _OutgoingMessage(current,id,content,old?.createdAt??DateTime.now());
    _outgoing[id] = pending;
    error = null;
    notifyListeners();
    try {
      if (!await _sessionMatches(epoch) || current!=identity) return null;
      final message = await api.post('/v1/conversations/${current.conversationId}/messages',
        {'content':content,'clientMessageId':id},null,_cancel);
      if (!await _sessionMatches(epoch) || current!=identity) return null;
      _merge(message);
      if (_outgoing[id]!=null) unawaited(refresh());
      return message['advisoryMessage'] as String?;
    } catch (failure) {
      if (_current(epoch) && current==identity && _outgoing.containsKey(id)) {
        final mapped = mapApiFailure(failure,fallback:'تعذر إرسال الرسالة.');
        _outgoing[id] = pending.failure();
        error = mapped.messageAr;
        if (mapped.code=='CONVERSATION_CLOSED') {
          _closed = true;
          canSend = false;
        }
      }
      return null;
    } finally {
      if (_current(epoch)) notifyListeners();
    }
  }

  List<AeroChatMessage> messages(String peerName) {
    final messages = <AeroChatMessage>[
      for (final item in _server.values) AeroChatMessage(
        id:item['id'] as String,senderId:item['sender_user_id']?.toString()??'',
        senderName:item['sender_user_id']==_owner?'أنا':peerName,text:item['content'] as String? ?? '',
        attachmentUrl:item['attachment_url'] as String?,attachmentType:item['message_type'] as String?,
        createdAt:DateTime.tryParse(item['created_at'].toString())?.toLocal()??DateTime.fromMillisecondsSinceEpoch(0),
        isMe:item['sender_user_id']==_owner,isRead:item['is_read']==true,
      ),
      for (final item in _outgoing.values) AeroChatMessage(
        id:item.id,senderId:item.identity.ownerUserId,senderName:'أنا',text:item.content,
        createdAt:item.createdAt,isMe:true,isPending:!item.failed,isFailed:item.failed,
      ),
    ];
    messages.sort((left,right) {
      final order = right.createdAt.compareTo(left.createdAt);
      return order==0 ? right.id.compareTo(left.id) : order;
    });
    return messages;
  }
}
