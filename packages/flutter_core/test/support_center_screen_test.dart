import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:tamreedy_core/tamreedy_core.dart';

class _SupportApi extends TamreedyApi {
  final attempts = <Map<String, dynamic>>[];
  Map<String, dynamic>? complaint;

  @override
  Future<Map<String, dynamic>> getMap(
    String path, {
    CancelToken? cancelToken,
  }) async {
    expect(path, '/v1/reports/mine?page=1');
    return {
      'items': [if (complaint case final entry?) entry],
      'hasMore': false,
    };
  }

  @override
  Future<Map<String, dynamic>> post(
    String path, [
    Map<String, dynamic>? body,
    Map<String, String>? headers,
    CancelToken? cancelToken,
  ]) async {
    expect(path, '/v1/reports');
    attempts.add(body!);
    if (attempts.length == 1) throw StateError('simulated connection failure');
    return complaint = {
      'id': 'report-1',
      'title': body['title'],
      'status': 'OPEN',
    };
  }
}

void main() {
  testWidgets(
    'a failed complaint keeps the draft and retries the same submission',
    (tester) async {
      final api = _SupportApi();
      final bus = RealtimeEventBus();
      addTearDown(bus.dispose);
      await tester.binding.setSurfaceSize(const Size(430, 1000));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.pumpWidget(
        MaterialApp(
          home: SupportCenterScreen(
            api: api,
            eventBus: bus,
            requestId: 'visit-1',
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('محادثة الدعم الفني'), findsOneWidget);

      await tester.enterText(
        find.widgetWithText(TextField, 'عنوان الشكوى'),
        'تأخر الموعد',
      );
      await tester.enterText(
        find.widgetWithText(TextField, 'تفاصيل الشكوى'),
        'تأخر الموعد المحدد للزيارة',
      );
      await tester.pumpAndSettle();
      final attach = find.text('ربط الشكوى بالطلب الحالي');
      await tester.ensureVisible(attach);
      await tester.pumpAndSettle();
      await tester.tap(attach);
      await tester.pumpAndSettle();
      final send = find.widgetWithText(FilledButton, 'إرسال الشكوى');
      await tester.ensureVisible(send);
      await tester.pumpAndSettle();
      expect(tester.widget<FilledButton>(send).onPressed, isNotNull);
      await tester.tap(send);
      await tester.pumpAndSettle();
      expect(api.attempts, hasLength(1));
      expect(find.text('تأخر الموعد المحدد للزيارة'), findsOneWidget);

      await tester.ensureVisible(send);
      await tester.tap(send);
      await tester.pumpAndSettle();
      expect(
        api.attempts[1]['clientSubmissionId'],
        api.attempts[0]['clientSubmissionId'],
      );
      expect(api.attempts[1]['requestId'], 'visit-1');
      expect(find.textContaining('رقم المتابعة report-1'), findsOneWidget);
    },
  );
}
