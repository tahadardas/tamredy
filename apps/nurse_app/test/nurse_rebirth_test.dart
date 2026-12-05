import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:tamreedy_core/tamreedy_core.dart';
import 'package:tamreedy_nurse_app/app/nurse_router.dart';
import 'package:tamreedy_nurse_app/app/nurse_shell.dart';
import 'package:tamreedy_nurse_app/core/nurse_session_coordinator.dart';
import 'package:tamreedy_nurse_app/features/offers/incoming_offer_overlay.dart';
import 'package:tamreedy_nurse_app/features/visit/service_outcomes_screen.dart';
import 'package:tamreedy_nurse_app/features/visit/visit_store.dart';
import 'package:tamreedy_nurse_app/features/visit/visit_workspace_screen.dart';

class _VisitCompletionApi extends TamreedyApi {
  bool clinicalNoteSaved = false;
  final calls = <String>[];
  final clearedDrafts = <String>[];

  @override
  Future<String?> currentUserId() async => 'nurse-a';

  @override
  Future<String?> readLocal(String key) async => null;

  @override
  Future<void> writeLocal(String key, String? value) async {
    if (value == null) clearedDrafts.add(key);
  }

  @override
  Future<Map<String, dynamic>> getMap(String path, {CancelToken? cancelToken}) async {
    return {'items': [{'id': 'item-1', 'title_ar': 'حقنة عضلية', 'item_status': 'COMPLETED'}]};
  }

  @override
  Future<Map<String, dynamic>> post(String path, [Map<String, dynamic>? body,
      Map<String, String>? headers, CancelToken? cancelToken]) async {
    calls.add(path);
    if (!clinicalNoteSaved) {
      final request = RequestOptions(path: path);
      throw DioException.badResponse(statusCode: 409, requestOptions: request,
        response: Response(requestOptions: request, statusCode: 409,
          data: {'code': 'CLINICAL_VISIT_NOTE_REQUIRED'}));
    }
    return {'status': 'COMPLETED', 'assignmentId': 'a-1', 'requestId': 'r-1',
      'visitOutcome': 'COMPLETED'};
  }
}

NurseSessionCoordinator _buildMockNurseSession({TamreedyApi? api}) {
  final session = NurseSessionCoordinator(apiOverride: api);
  session.nurseFullName = 'سارة الخطيب';
  session.nurseNumber = 'RN-204';
  session.ratingAvg = 4.9;
  session.profileVerified = true;
  session.finance.todayEarnings = 36000;
  session.finance.netDue = 180000;
  session.finance.monthVisits = 7;
  session.finance.commission = 36000;
  session.finance.balance = 12000;
  return session;
}

Widget _wrapRtl(Widget child) => MaterialApp(
      locale: const Locale('ar'),
      supportedLocales: const [Locale('ar'), Locale('en')],
      localizationsDelegates: GlobalMaterialLocalizations.delegates,
      theme: tamreedyLightTheme(),
      home: Directionality(textDirection: TextDirection.rtl, child: child),
    );

void main() {
  setUp(() {
    mapsEnabled = false;
    NurseRouter.currentTab.value = 0;
  });

  testWidgets('nurse home keeps the header below the status bar at large text sizes', (tester) async {
    tester.view.physicalSize = const Size(360, 800);
    tester.view.devicePixelRatio = 1;
    tester.view.padding = const FakeViewPadding(top: 48, bottom: 24);
    tester.platformDispatcher.textScaleFactorTestValue = 1.3;
    addTearDown(tester.view.reset);
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    final session = _buildMockNurseSession();
    addTearDown(session.dispose);
    await tester.pumpWidget(_wrapRtl(NurseShell(session: session)));
    await tester.pump();
    final notifications = find.byTooltip('الإشعارات');
    expect(tester.getTopLeft(notifications).dy, greaterThanOrEqualTo(48));
    expect(tester.getSize(notifications), const Size(48, 48));
    expect(tester.takeException(), isNull);
  });

  testWidgets('Global IncomingOfferOverlay displays above ALL tabs including Finance & Marketplace', (tester) async {
    final session = _buildMockNurseSession();
    addTearDown(session.dispose);

    // Nurse navigates away from Home to Financial Center (tab 3)
    NurseRouter.currentTab.value = 3;

    await tester.pumpWidget(
      _wrapRtl(
        Stack(
          children: [
            NurseShell(session: session),
            ListenableBuilder(
              listenable: session.offers,
              builder: (_, _) {
                final offer = session.offers.activeOffer;
                if (offer == null) return const SizedBox.shrink();
                return Positioned.fill(
                  child: IncomingOfferOverlay(session: session, offer: offer),
                );
              },
            ),
          ],
        ),
      ),
    );
    await tester.pump();
    expect(find.text('المركز المالي والمستحقات'), findsOneWidget);
    expect(find.text('قبول الطلب والبدء'), findsNothing);

    // Incoming offer arrives while nurse is on Finance tab!
    session.offers.triggerDemoOffer();
    await tester.pump();

    expect(find.text('قبول الطلب والبدء'), findsOneWidget);
    expect(find.text('تجاهل العرض'), findsOneWidget);
    expect(find.text('حقنة عضلية وفحص ضغط'), findsOneWidget);

    // Declining closes the overlay immediately
    await tester.tap(find.text('تجاهل العرض'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.text('قبول الطلب والبدء'), findsNothing);
    session.offers.clearOffer();
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
  });

  test('NurseFinanceStore never fabricates hardcoded balances before server load', () {
    final session = _buildMockNurseSession();
    addTearDown(session.dispose);

    final fresh = NurseSessionCoordinator();
    addTearDown(fresh.dispose);
    expect(fresh.finance.todayEarnings, isNull);
    expect(fresh.finance.netDue, isNull);
    expect(fresh.finance.monthVisits, isNull);
  });

  testWidgets('ServiceOutcomesScreen starts with NO default COMPLETED status and enforces explicit documentation', (tester) async {
    final session = _buildMockNurseSession(api: _VisitCompletionApi());
    addTearDown(session.dispose);

    session.visit.assignmentId = 'a-1';
    session.visit.requestId = 'r-1';
    session.visit.phase = NurseVisitPhase.inService;
    session.visit.items = [
      {
        'id': 'item-1',
        'title_ar': 'حقنة عضلية',
        'quantity': 1,
        'expected_minutes': 20,
        'item_status': 'PENDING',
      },
    ];

    await tester.pumpWidget(_wrapRtl(ServiceOutcomesScreen(session: session)));
    await tester.pump(const Duration(milliseconds: 350));
    await tester.pump();

    // Tapping submit immediately fails validation because status was NOT defaulted to COMPLETED
    final submitFinder = find.text('حفظ النتائج وإنهاء الزيارة');
    await tester.dragUntilVisible(
      submitFinder,
      find.byType(CustomScrollView).first,
      const Offset(0, -200),
    );
    await tester.pump();
    await tester.tap(submitFinder);
    await tester.pump();
    expect(find.text('يرجى تحديد نتيجة التنفيذ لهذه الخدمة'), findsOneWidget);
  });

  testWidgets('rejected completion stays on outcomes and only a confirmed retry opens collection', (tester) async {
    final api = _VisitCompletionApi();
    final session = NurseSessionCoordinator(apiOverride: api);
    addTearDown(session.dispose);
    session.visit
      ..assignmentId = 'a-1'
      ..requestId = 'r-1'
      ..phase = NurseVisitPhase.inService
      ..items = [{'id': 'item-1', 'title_ar': 'حقنة عضلية', 'item_status': 'COMPLETED'}];
    await tester.pumpWidget(_wrapRtl(VisitWorkspaceScreen(session: session)));
    final open = find.text('توثيق نتائج الخدمات وإنهاء الزيارة');
    await tester.ensureVisible(open);
    await tester.tap(open);
    await tester.pumpAndSettle();
    final complete = find.text('حفظ النتائج وإنهاء الزيارة');
    await tester.tap(complete);
    await tester.pumpAndSettle();
    expect(complete, findsOneWidget);
    expect(find.text('فتح الملاحظات السريرية'), findsOneWidget);
    expect(find.text('يرجى توثيق الملاحظات السريرية للزيارة قبل إنهائها'), findsOneWidget);
    expect(session.visit.phase, NurseVisitPhase.inService);
    // Every outcome is already confirmed here, so only the editor draft is cleared.
    const draftKey = 'clinical_execution_nurse-a_r-1_a-1_outcomes_draft';
    expect(api.clearedDrafts, [draftKey]);

    api.clinicalNoteSaved = true;
    await tester.ensureVisible(complete);
    await tester.tap(complete);
    await tester.pumpAndSettle();
    expect(complete, findsNothing);
    expect(find.text('إنهاء الزيارة والتحصيل'), findsOneWidget);
    expect(session.visit.phase, NurseVisitPhase.completed);
    expect(api.calls, List.filled(2, '/v1/nurse/assignments/a-1/complete'));
    expect(api.clearedDrafts, [draftKey, draftKey]);
  });
}
