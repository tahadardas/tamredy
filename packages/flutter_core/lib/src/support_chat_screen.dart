import 'package:flutter/material.dart';
import 'api.dart';
import 'conversation_screen.dart';
import 'core/realtime_bus.dart';

class SupportChatScreen extends StatelessWidget {
  const SupportChatScreen({super.key,required this.api,required this.eventBus,this.conversationId});

  final TamreedyApi api;
  final RealtimeEventBus eventBus;
  final String? conversationId;

  @override
  Widget build(BuildContext context)=>ConversationScreen(
    api:api,events:eventBus,conversationId:conversationId,peerName:'الدعم الفني',support:true,
  );
}
