import 'package:flutter_test/flutter_test.dart';
import 'package:tamreedy_core/tamreedy_core.dart';
import 'package:tamreedy_patient_app/patient_alarm.dart';

AppNotificationEvent event(String type, Map<String, dynamic> data) =>
    AppNotificationEvent.fromMap({
      'eventType': type,
      'eventId': 'event-1',
      'recipientUserId': 'patient-1',
      ...data,
    });

void main() {
  test('request progress stays silent and patient-initiated assignment stays silent', () {
    for (final type in [
      'request.created', 'marketplace.proposal.created', 'marketplace.request.published',
      'visit.depart', 'visit.arrive', 'visit.complete', 'payment.paid', 'tracking.updated',
    ]) {
      expect(patientAlertKey(event(type, {})), isNull, reason: type);
    }
    expect(patientAlertKey(event('request.assigned', {'skipPush': true})), isNull);
  });

  test('successive deliveries use the same alert key for the same assignment, chat or call', () {
    for (final entry in {
      'request.assigned': 'assignmentId',
      'chat.message': 'messageId',
      'call.incoming': 'callId',
    }.entries) {
      final first = patientAlertKey(event(entry.key, {entry.value: 'same'}));
      expect(first, isNotNull);
      expect(patientAlertKey(event(entry.key, {entry.value: 'same', 'eventId': 'event-2'})), first);
      expect(patientAlertKey(event(entry.key, {entry.value: 'next'})), isNot(first));
      expect(patientAlertKey(event(entry.key, {entry.value: 'same', 'recipientUserId': 'other'})), isNot(first));
    }
  });
}
