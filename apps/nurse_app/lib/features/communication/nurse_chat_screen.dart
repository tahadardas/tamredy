import 'package:flutter/material.dart';
import 'package:tamreedy_core/tamreedy_core.dart';
import '../../core/nurse_session_coordinator.dart';

class NurseChatScreen extends StatelessWidget {
  const NurseChatScreen({
    super.key,required this.session,required this.requestId,required this.patientName,
    this.conversationId,this.assignmentId,
  });

  final NurseSessionCoordinator session;
  final String requestId;
  final String? conversationId;
  final String? assignmentId;
  final String patientName;

  @override
  Widget build(BuildContext context)=>ConversationScreen(
    api:session.api,events:session.eventBus,requestId:requestId,assignmentId:assignmentId,
    conversationId:conversationId,peerName:patientName,
    peerRole:'المريض / المستفيد • محادثة آمنة داخل التطبيق',
    onCall:requestId.isEmpty ? null : ()=>session.callManager.startOutgoing(
      requestId:requestId,peerName:patientName,peerRole:'المريض / المستفيد',
    ),
  );
}
