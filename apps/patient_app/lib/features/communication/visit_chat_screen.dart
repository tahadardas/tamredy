import 'package:flutter/material.dart';
import 'package:tamreedy_core/tamreedy_core.dart';
import '../../core/patient_session_coordinator.dart';

class VisitChatScreen extends StatelessWidget {
  const VisitChatScreen({
    super.key,required this.session,required this.requestId,required this.peerName,
    this.conversationId,this.assignmentId,this.support=false,
  });

  final PatientSessionCoordinator session;
  final String requestId;
  final String? conversationId;
  final String? assignmentId;
  final String peerName;
  final bool support;

  @override
  Widget build(BuildContext context)=>ConversationScreen(
    api:session.api,events:session.eventBus,requestId:requestId,assignmentId:assignmentId,
    conversationId:conversationId,support:support,peerName:peerName,
    peerRole:'ممرض مرخص معتمد • محادثة آمنة داخل التطبيق',
    onCall:requestId.isEmpty ? null : ()=>session.callManager.startOutgoing(
      requestId:requestId,peerName:peerName,peerRole:'ممرض مرخص معتمد',
    ),
  );
}
