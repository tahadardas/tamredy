import 'dart:async';

import 'package:flutter/material.dart';

import 'api.dart';
import 'core/realtime_bus.dart';
import 'errors.dart';
import 'widgets.dart';

class SupportChatScreen extends StatefulWidget {
  const SupportChatScreen({
    super.key,
    required this.api,
    required this.eventBus,
  });

  final TamreedyApi api;
  final RealtimeEventBus eventBus;

  @override
  State<SupportChatScreen> createState() => _SupportChatScreenState();
}

class _SupportChatScreenState extends State<SupportChatScreen> {
  final _draft = TextEditingController();
  late String _messageId = widget.api.newIdempotencyKey();
  final _messages = <String, Map<String, dynamic>>{};
  String? _conversationId;
  String? _cursor;
  String? _sendError;
  String? _loadError;
  bool _loaded = false;
  bool _sending = false;
  bool _loading = false;
  late final Timer _poll;
  late final StreamSubscription<RealtimeEvent> _updates;

  @override
  void initState() {
    super.initState();
    _updates = widget.eventBus.whereType(const {'chat.message'}).listen((
      event,
    ) {
      if (_conversationId == event.payload['conversationId'] &&
          _conversationId != null) {
        unawaited(_load());
      }
    });
    _poll = Timer.periodic(const Duration(seconds: 12), (_) {
      if (ModalRoute.of(context)?.isCurrent == true &&
          WidgetsBinding.instance.lifecycleState == AppLifecycleState.resumed) {
        unawaited(_load());
      }
    });
    unawaited(_load());
  }

  @override
  void dispose() {
    _poll.cancel();
    unawaited(_updates.cancel());
    _draft.dispose();
    super.dispose();
  }

  String get _endpoint => '/v1/conversations/$_conversationId/messages';

  Future<void> _load({String? before}) async {
    if (_loading) return;
    setState(() => _loading = true);
    try {
      if (_conversationId == null) {
        final result = await widget.api.post('/v1/conversations/support', {});
        if (!mounted) return;
        _conversationId = result['id'] as String;
      }
      final path = before == null
          ? _endpoint
          : '$_endpoint?before=${Uri.encodeQueryComponent(before)}';
      final items = (await widget.api.getList(
        path,
      )).cast<Map<String, dynamic>>();
      if (!mounted) return;
      setState(() {
        for (final item in items) {
          _messages[item['id'] as String] = item;
        }
        if (!_loaded || before != null) {
          _cursor = items.length == 50 ? items.first['id'] as String : null;
        }
        _loaded = true;
        _loadError = null;
      });
    } catch (error) {
      if (mounted)
        setState(
          () => _loadError = explainError(
            error,
            fallback: 'تعذر تحميل محادثة الدعم.',
          ),
        );
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _send() async {
    final text = _draft.text.trim();
    if (_sending || !_loaded || text.isEmpty) return;
    setState(() {
      _sending = true;
      _sendError = null;
    });
    try {
      final message = await widget.api.post(_endpoint, {
        'content': text,
        'clientMessageId': _messageId,
      });
      if (!mounted) return;
      setState(() {
        _messages[message['id'] as String] = {
          ...message,
          'sender_role': 'SELF',
        };
        _draft.clear();
        _messageId = widget.api.newIdempotencyKey();
      });
    } catch (error) {
      if (mounted)
        setState(
          () => _sendError = explainError(
            error,
            fallback: 'تعذر الإرسال. يمكنك إعادة المحاولة.',
          ),
        );
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final messages = _messages.values.toList()
      ..sort((a, b) {
        final order = (b['created_at'] as String).compareTo(
          a['created_at'] as String,
        );
        return order != 0
            ? order
            : (b['id'] as String).compareTo(a['id'] as String);
      });
    return Scaffold(
      appBar: AppBar(title: const Text('محادثة الدعم الفني')),
      body: SafeArea(
        child: Column(
          children: [
            if (_loadError case final error?) NoticeBox(error),
            if (!_loaded && _loading) const LinearProgressIndicator(),
            if (_loadError != null)
              TextButton(
                onPressed: _loading ? null : () => _load(),
                child: const Text('إعادة المحاولة'),
              ),
            if (_cursor case final cursor?)
              TextButton(
                onPressed: _loading ? null : () => _load(before: cursor),
                child: const Text('رسائل أقدم'),
              ),
            Expanded(
              child: messages.isEmpty && _loaded
                  ? const Center(child: Text('اكتب رسالتك لفريق الدعم.'))
                  : ListView.builder(
                      reverse: true,
                      padding: const EdgeInsets.all(16),
                      itemCount: messages.length,
                      itemBuilder: (context, index) {
                        final message = messages[index];
                        final fromSupport = message['sender_role'] == 'ADMIN';
                        return Align(
                          alignment: fromSupport
                              ? AlignmentDirectional.centerStart
                              : AlignmentDirectional.centerEnd,
                          child: Card(
                            child: Padding(
                              padding: const EdgeInsets.all(12),
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    fromSupport ? 'الدعم الفني' : 'أنت',
                                    style: const TextStyle(
                                      fontWeight: FontWeight.bold,
                                    ),
                                  ),
                                  Text(message['content'] as String),
                                ],
                              ),
                            ),
                          ),
                        );
                      },
                    ),
            ),
            if (_sendError case final error?) NoticeBox(error),
            Padding(
              padding: const EdgeInsets.all(12),
              child: Row(
                children: [
                  Expanded(
                    child: TextField(
                      controller: _draft,
                      enabled: _loaded && !_sending,
                      maxLength: 4000,
                      maxLines: 3,
                      minLines: 1,
                      decoration: const InputDecoration(
                        labelText: 'رسالتك للدعم',
                        counterText: '',
                      ),
                      onChanged: (_) => setState(() {
                        _messageId = widget.api.newIdempotencyKey();
                        _sendError = null;
                      }),
                    ),
                  ),
                  IconButton(
                    tooltip: 'إرسال الرسالة',
                    onPressed:
                        !_loaded || _sending || _draft.text.trim().isEmpty
                        ? null
                        : _send,
                    icon: const Icon(Icons.send),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}
