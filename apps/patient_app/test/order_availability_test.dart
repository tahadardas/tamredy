import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:tamreedy_core/tamreedy_core.dart';
import 'package:tamreedy_patient_app/core/patient_session_coordinator.dart';

class _CapabilitiesApi extends TamreedyApi {
  Completer<Map<String, dynamic>> response = Completer();
  int reads = 0;

  @override
  Future<Map<String, dynamic>> getMap(String path, {CancelToken? cancelToken}) {
    expect(path, '/v1/capabilities');
    reads++;
    return response.future;
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('refresh replaces a cached maintenance notice when orders reopen', () async {
    final api = _CapabilitiesApi();
    final session = PatientSessionCoordinator(apiClient: api);
    addTearDown(session.dispose);

    final first = session.loadCapabilities();
    expect(identical(first, session.loadCapabilities()), isTrue);
    api.response.complete({
      'ordersStatus': 'available',
      'ordersAccepting': false,
      'pausedMessage': 'صيانة مؤقتة',
    });
    await first;
    expect(session.bookingDraft.capabilities.ordersAccepting, isFalse);

    api.response = Completer();
    final refresh = session.loadCapabilities();
    api.response.complete({
      'ordersStatus': 'available',
      'ordersAccepting': true,
      'pausedMessage': 'صيانة مؤقتة',
    });
    await refresh;
    expect(api.reads, 2);
    expect(session.bookingDraft.capabilities.ordersAccepting, isTrue);

    api.response = Completer();
    final unavailable = session.loadCapabilities();
    final assertion = expectLater(unavailable, throwsStateError);
    api.response.complete({'ordersStatus': 'unavailable', 'ordersAccepting': false});
    await assertion;
    expect(session.bookingDraft.capabilities.ordersAccepting, isFalse);
    expect(session.bookingDraft.capabilities.pausedMessage, contains('تعذر التحقق'));
  });
}
