import 'dart:async';
import 'package:flutter/material.dart';
import 'api.dart';
import 'core/conversation_store.dart';
import 'core/realtime_bus.dart';
import 'design/aero_design.dart';
import 'widgets.dart';

class ConversationScreen extends StatefulWidget {
  const ConversationScreen({
    super.key,required this.api,required this.events,required this.peerName,
    this.peerRole,this.requestId,this.assignmentId,this.conversationId,this.support=false,this.onCall,
  });

  final TamreedyApi api;
  final RealtimeEventBus events;
  final String peerName;
  final String? peerRole;
  final String? requestId;
  final String? assignmentId;
  final String? conversationId;
  final bool support;
  final VoidCallback? onCall;

  @override
  State<ConversationScreen> createState() => _ConversationScreenState();
}

class _ConversationScreenState extends State<ConversationScreen> {
  late ConversationStore _store;

  @override
  void initState() {
    super.initState();
    _open();
  }

  void _open() {
    _store=ConversationStore(api:widget.api,events:widget.events,requestId:widget.requestId,
      expectedAssignmentId:widget.assignmentId,conversationId:widget.conversationId,support:widget.support);
    unawaited(_store.refresh());
  }

  @override
  void didUpdateWidget(ConversationScreen old) {
    super.didUpdateWidget(old);
    if (old.api!=widget.api || old.events!=widget.events || old.requestId!=widget.requestId ||
        old.conversationId!=widget.conversationId || old.assignmentId!=widget.assignmentId || old.support!=widget.support) {
      _store.dispose();
      _open();
    }
  }

  @override
  void dispose() {
    _store.dispose();
    super.dispose();
  }

  Future<void> _send(String text,{String? retryId}) async {
    final store = _store;
    final advisory = await store.send(text,retryId:retryId);
    if (mounted && identical(store,_store) && advisory!=null && advisory.isNotEmpty) {
      TamToast.show(context,advisory,tone:TamToastTone.info);
    }
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable:_store,
    builder:(context,_) {
      final tc=context.tamColors;
      final support=widget.support || _store.identity?.type=='SUPPORT';
      final name=support?'الدعم الفني':widget.peerName;
      return Directionality(textDirection:TextDirection.rtl,child:Scaffold(
        backgroundColor:tc.background,
        appBar:AppBar(backgroundColor:tc.surface,elevation:0,centerTitle:true,
          title:Text(support?'محادثة الدعم الفني':'محادثة — $name',
            style:aeroText(size:15.5,weight:FontWeight.w800,color:tc.textPrimary))),
        body:Column(children:[
          if (_store.error case final error?) NoticeBox(error),
          if (_store.loaded && !_store.canSend) const NoticeBox('انتهت المحادثة. يمكنك قراءة الرسائل السابقة.'),
          if (_store.hasOlder) TextButton(onPressed:_store.loading?null:()=>_store.refresh(earlier:true),
            child:const Text('رسائل أقدم')),
          if (!_store.loaded && _store.loading) const Expanded(child:Center(child:CircularProgressIndicator())),
          if (!_store.loaded && !_store.loading) TextButton(onPressed:()=>_store.refresh(),child:const Text('إعادة المحاولة')),
          if (_store.loaded) Expanded(child:AeroChatView(
            key:ObjectKey(_store.identity),recipientName:name,
            recipientRole:support?'فريق دعم تمريضي':widget.peerRole,
            showContactAdvisory:!support,messages:_store.messages(name),readOnly:!_store.canSend,
            onSendMessage:(text)=>_send(text),
            onRetryMessage:_store.canSend?(message)=>_send(message.text,retryId:message.id):null,
            onVoiceCallPressed:support || !_store.canSend?null:widget.onCall,
          )),
        ]),
      ));
    },
  );
}
