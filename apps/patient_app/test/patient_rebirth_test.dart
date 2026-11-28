import 'dart:async';
import 'dart:convert';
import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:tamreedy_core/tamreedy_core.dart';
import 'package:tamreedy_patient_app/app/patient_router.dart';
import 'package:tamreedy_patient_app/app/patient_shell.dart';
import 'package:tamreedy_patient_app/core/patient_session_coordinator.dart';
import 'package:tamreedy_patient_app/features/booking/booking_draft_store.dart';
import 'package:tamreedy_patient_app/features/booking/booking_wizard_screen.dart';
import 'package:tamreedy_patient_app/features/catalog/catalog_store.dart';
import 'package:tamreedy_patient_app/features/catalog/service_catalog_screen.dart';
import 'package:tamreedy_patient_app/features/finance/invoice_payment_screen.dart';
import 'package:tamreedy_patient_app/features/requests/request_detail_screen.dart';
import 'package:tamreedy_patient_app/features/requests/searching_screen.dart';
import 'package:tamreedy_patient_app/features/tracking/tracking_store.dart';

class _PatientFakeAdapter implements HttpClientAdapter {
  final FutureOr<ResponseBody> Function(RequestOptions options) onFetch;
  _PatientFakeAdapter(this.onFetch);

  @override
  Future<ResponseBody> fetch(
    RequestOptions options,
    Stream<Uint8List>? requestStream,
    Future<void>? cancelFuture,
  ) => Future.value(onFetch(options));

  @override
  void close({bool force = false}) {}
}

ResponseBody _jsonResponse(Object data, {int status = 200}) =>
    ResponseBody.fromString(
      jsonEncode(data),
      status,
      headers: {
        Headers.contentTypeHeader: [Headers.jsonContentType],
      },
    );

void _installPatientSecureStorageMock() {
  final store = <String, String>{};
  TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
      .setMockMethodCallHandler(
    const MethodChannel('plugins.it_nomads.com/flutter_secure_storage'),
    (call) async {
      final args = Map<String, dynamic>.from((call.arguments as Map?) ?? const {});
      final key = args['key']?.toString();
      switch (call.method) {
        case 'read':
          return key == null ? null : store[key];
        case 'write':
          if (key != null && args['value'] != null) {
            store[key] = args['value'].toString();
          }
          return null;
        case 'delete':
          if (key != null) store.remove(key);
          return null;
        case 'deleteAll':
          store.clear();
          return null;
        case 'containsKey':
          return key != null && store.containsKey(key);
        case 'readAll':
          return Map<String, String>.from(store);
      }
      return null;
    },
  );
}

PatientSessionCoordinator _buildMockSession() {
  final session = PatientSessionCoordinator();
  session.catalog.categories = const [
    TypedCategory(id: 'cat-1', code: 'INJ', titleAr: 'الحقن والأدوية', sortOrder: 1),
    TypedCategory(id: 'cat-2', code: 'WND', titleAr: 'العناية بالجروح', sortOrder: 2),
  ];
  session.catalog.services = const [
    PatientService(
      id: 'svc-1',
      code: 'INJ_IM',
      categoryId: 'cat-1',
      categoryCode: 'INJ',
      categoryTitleAr: 'الحقن والأدوية',
      titleAr: 'إبرة عضلية أو وريدية',
      descriptionAr: 'تنفيذ الحقنة وفق وصفة طبية سارية',
      priceAmount: 35000,
      expectedMinutes: 20,
      requiresPrescription: true,
    ),
    PatientService(
      id: 'svc-2',
      code: 'WOUND_DRESS',
      categoryId: 'cat-2',
      categoryCode: 'WND',
      categoryTitleAr: 'العناية بالجروح',
      titleAr: 'غيار جرح جراحي',
      descriptionAr: 'تنظيف وتعقيم الجروح بأدوات معقمة',
      priceAmount: 55000,
      expectedMinutes: 35,
    ),
  ];
  session.bookingDraft.beneficiaries = const [
    TypedBeneficiary(id: 'ben-1', displayName: 'خالد أحمد', relationship: 'SELF'),
  ];
  session.bookingDraft.selectedBeneficiaryId = 'ben-1';
  session.bookingDraft.setMapPoint(kDamascus, 'المزة، دمشق');
  return session;
}

Widget _wrapRtl(Widget child, {ThemeMode mode = ThemeMode.light}) => MaterialApp(
      locale: const Locale('ar'),
      supportedLocales: const [Locale('ar'), Locale('en')],
      localizationsDelegates: GlobalMaterialLocalizations.delegates,
      theme: tamreedyLightTheme(),
      darkTheme: tamreedyDarkTheme(),
      themeMode: mode,
      home: Directionality(textDirection: TextDirection.rtl, child: child),
    );

void main() {
  setUp(() {
    mapsEnabled = false;
    PatientRouter.currentTab.value = 0;
  });

  test('CatalogStore filters accurately with Arabic Alef/Teh-Marbuta normalization', () {
    final session = _buildMockSession();
    addTearDown(session.dispose);

    session.catalog.setSearchQuery('ابره'); // without hamza or taa marbuta
    expect(session.catalog.filteredServices.length, 1);
    expect(session.catalog.filteredServices.first.id, 'svc-1');

    session.catalog.setSearchQuery('');
    session.catalog.setCategory('cat-2');
    expect(session.catalog.filteredServices.length, 1);
    expect(session.catalog.filteredServices.first.id, 'svc-2');
  });

  test('RequestsStore partitions active, upcoming, unpaidBills, and past cleanly', () {
    final session = _buildMockSession();
    addTearDown(session.dispose);

    session.requests.registerCreatedRequest(
      const TypedCareRequest(id: 'r-act', status: 'EN_ROUTE', serviceTitle: 'خدمة نشطة'),
    );
    session.requests.registerCreatedRequest(
      const TypedCareRequest(id: 'r-sch', status: 'SCHEDULED', serviceTitle: 'زيارة مجدولة'),
    );
    session.requests.registerCreatedRequest(
      const TypedCareRequest(
        id: 'r-due',
        status: 'COMPLETED',
        paymentStatus: 'DUE',
        amountDue: 40000,
        serviceTitle: 'فاتورة مستحقة',
      ),
    );
    session.requests.registerCreatedRequest(
      const TypedCareRequest(
        id: 'r-past',
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        serviceTitle: 'زيارة منتهية',
      ),
    );

    expect(session.requests.activeRequests.map((r) => r.id), ['r-act']);
    expect(session.requests.upcomingRequests.map((r) => r.id), ['r-sch']);
    expect(session.requests.unpaidBills.map((r) => r.id), ['r-due']);
    expect(session.requests.pastRequests.map((r) => r.id), ['r-past']);
  });

  testWidgets('PatientShell switches 4 tabs smoothly and ServiceCatalog cart works', (tester) async {
    final session = _buildMockSession();
    addTearDown(session.dispose);

    await tester.pumpWidget(_wrapRtl(PatientShell(session: session)));
    await tester.pumpAndSettle();

    expect(find.text('طلب ممرض الآن'), findsOneWidget);
    expect(find.text('الحقن والأدوية'), findsOneWidget);

    await tester.tap(find.text('طلباتي'));
    await tester.pumpAndSettle();
    expect(find.text('مركز طلباتي'), findsOneWidget);

    await tester.tap(find.text('الرسائل'));
    await tester.pumpAndSettle();
    expect(find.text('المحادثات والتواصل'), findsOneWidget);

    await tester.tap(find.text('حسابي'));
    await tester.pumpAndSettle();
    expect(find.text('حسابي وإعداداتي'), findsOneWidget);

    // Service catalog multi-service selection
    await tester.pumpWidget(_wrapRtl(ServiceCatalogScreen(session: session)));
    await tester.pumpAndSettle();
    await tester.tap(find.text('إضافة').first);
    await tester.pump();
    expect(session.bookingDraft.serviceQuantities['svc-1'], 1);
    expect(find.text('متابعة الحجز'), findsOneWidget);

    // Booking Wizard opens cleanly on Step 2 when service already in cart
    await tester.pumpWidget(_wrapRtl(BookingWizardScreen(session: session)));
    await tester.pumpAndSettle();
    expect(find.text('حجز زيارة تمريضية'), findsOneWidget);
    expect(find.text('خالد أحمد'), findsOneWidget);
    // Flush the 280ms BookingDraftStore estimate debounce timer before binding invariants run
    await tester.pump(const Duration(milliseconds: 350));
    await tester.pumpAndSettle();
  });

  test('TrackingStore preserves richer fields on partial/stale updates & BookingDraftStore drops out-of-order estimates (BUG-003/010)', () async {
    _installPatientSecureStorageMock();
    final session = _buildMockSession();
    addTearDown(session.dispose);

    // BUG-003: TrackingStore retains richer details when later thin/older payload omits them
    var trackingCount = 0;
    session.api.dio.httpClientAdapter = _PatientFakeAdapter((opts) async {
      if (opts.path == '/v1/requests/req-track/tracking') {
        trackingCount++;
        if (trackingCount == 1) {
          return _jsonResponse({
            'id': 'req-track',
            'status': 'EN_ROUTE',
            'version': 4,
            'booking_mode': 'INSTANT',
            'service_title': 'حقنة وريدية',
            'address_text': 'دمشق - المزة',
            'patient_lat': 33.51,
            'patient_lng': 36.28,
            'nurse_lat': 33.515,
            'nurse_lng': 36.285,
          });
        }
        return _jsonResponse({
          'id': 'req-track',
          'status': 'EN_ROUTE',
          'version': 2, // stale older response
          'service_title': null,
          'address_text': null,
        });
      }
      if (opts.path == '/v1/requests/req-track/route') {
        return _jsonResponse({'distanceMeters': 1200, 'durationSeconds': 180, 'points': []});
      }
      if (opts.path == '/v1/catalog/estimate') {
        final items = (opts.data['items'] as List?) ?? const [];
        final qty = items.isNotEmpty ? (items.first['quantity'] as int) : 1;
        if (qty == 1) {
          await Future<void>.delayed(const Duration(milliseconds: 60));
          return _jsonResponse({'totalBasePrice': 10000, 'totalExpectedMinutes': 20, 'estimate': {'min': 10000, 'expected': 10000}});
        }
        return _jsonResponse({'totalBasePrice': 70000, 'totalExpectedMinutes': 40, 'estimate': {'min': 70000, 'expected': 70000}});
      }
      return _jsonResponse({});
    });

    final tracking = TrackingStore(api: session.api, eventBus: session.eventBus, requestId: 'req-track');
    addTearDown(tracking.dispose);
    await tracking.refresh(force: true);
    expect(tracking.addressText, 'دمشق - المزة');
    expect(tracking.serviceTitle, 'حقنة وريدية');
    await tracking.refresh(force: true);
    expect(tracking.addressText, 'دمشق - المزة');
    expect(tracking.serviceTitle, 'حقنة وريدية');

    // BUG-010: Slow earlier estimate must NOT overwrite newer fast estimate
    session.bookingDraft.serviceQuantities['svc-1'] = 1;
    final slowFirst = session.bookingDraft.refreshEstimate(immediate: true);
    session.bookingDraft.serviceQuantities['svc-1'] = 2;
    final fastSecond = session.bookingDraft.refreshEstimate(immediate: true);
    await Future.wait([slowFirst, fastSecond]);
    expect(session.bookingDraft.estimate?.expectedEstimate, 70000);
  });

  test('BookingDraftStore persists Idempotency-Key across failed submit retry & separates evidence upload retry (BUG-015/026)', () async {
    _installPatientSecureStorageMock();
    final session = _buildMockSession();
    addTearDown(session.dispose);

    final capturedIdempotencyKeys = <String>[];
    var createAttempts = 0;
    var uploadAttempts = 0;
    session.api.dio.httpClientAdapter = _PatientFakeAdapter((opts) {
      if (opts.path == '/v1/catalog/estimate') {
        return _jsonResponse({'totalBasePrice': 35000, 'totalExpectedMinutes': 20, 'estimate': {'min': 35000, 'expected': 35000}});
      }
      if (opts.path == '/v1/requests' && opts.method == 'POST') {
        createAttempts++;
        capturedIdempotencyKeys.add(opts.headers['Idempotency-Key']?.toString() ?? '');
        if (createAttempts == 1) {
          return _jsonResponse({'code': 'TEMP_UNAVAILABLE'}, status: 503);
        }
        return _jsonResponse({
          'id': 'req-clin-1',
          'status': 'OFFERING',
          'booking_mode': 'INSTANT',
          'clinical_approval_status': 'PENDING',
          'service_title': 'إبرة عضلية أو وريدية',
        });
      }
      if (opts.path == '/v1/requests/req-clin-1/clinical-evidence') {
        uploadAttempts++;
        if (uploadAttempts == 1) {
          return _jsonResponse({'code': 'STORAGE_BUSY'}, status: 503);
        }
        return _jsonResponse({'id': 'ev-1'});
      }
      return _jsonResponse({});
    });

    session.bookingDraft.serviceQuantities['svc-1'] = 1;
    session.bookingDraft.prescriptionConfirmed = true;
    session.bookingDraft.setStagedEvidence(
      StagedEvidence(
        evidenceType: 'PRESCRIPTION',
        filename: 'rx.png',
        bytes: Uint8List.fromList([1, 2, 3, 4]),
      ),
    );

    // Attempt 1: /v1/requests fails 503
    final firstRes = await session.bookingDraft.submit();
    expect(firstRes, isNull);
    expect(capturedIdempotencyKeys.length, 1);
    expect(capturedIdempotencyKeys.first.isNotEmpty, true);

    // Attempt 2: Reuses exact same Idempotency-Key; request succeeds while upload fails 503 -> preserves evidence
    final secondRes = await session.bookingDraft.submit();
    expect(secondRes?.id, 'req-clin-1');
    expect(capturedIdempotencyKeys.length, 2);
    expect(capturedIdempotencyKeys[1], capturedIdempotencyKeys[0]);
    expect(session.bookingDraft.pendingEvidenceRequestId, 'req-clin-1');
    expect(session.bookingDraft.stagedEvidence, isNotNull);

    // Retry evidence upload independently without re-creating request
    final retried = await session.bookingDraft.retryPendingEvidenceUpload();
    expect(retried, true);
    expect(createAttempts, 2);
    expect(uploadAttempts, 2);
    expect(session.bookingDraft.pendingEvidenceRequestId, isNull);
    expect(session.bookingDraft.stagedEvidence, isNull);
  });

  testWidgets('Targeted WS filtering (BUG-042), SearchingScreen guard/polling (BUG-043/044), and live InvoicePaymentScreen (BUG-045)', (tester) async {
    _installPatientSecureStorageMock();
    final session = _buildMockSession();
    addTearDown(session.dispose);

    // BUG-042: High-frequency non-notification WS events do not increment unreadNotifications
    session.eventBus.emit(eventId: 'e-track', type: 'tracking.updated', payload: {'latitude': 33.5});
    session.eventBus.emit(eventId: 'e-sig', type: 'call.signal', payload: {});
    session.eventBus.emit(eventId: 'e-pong', type: 'pong', payload: {});
    await tester.pump();
    expect(session.unreadNotifications.value, 0);
    session.eventBus.emit(eventId: 'e-real', type: 'request.assigned', payload: {'requestId': 'r1'});
    await tester.pump();
    expect(session.unreadNotifications.value, 1);

    // BUG-045 & BUG-043/044 setup
    var billStatus = 'DUE';
    var searchStatus = 'OFFERING';
    var detailPolls = 0;
    session.api.dio.httpClientAdapter = _PatientFakeAdapter((opts) {
      if (opts.path == '/v1/requests/req-bill/bill') {
        return _jsonResponse({
          'due': 35000,
          'minutes': 25,
          'gross': 35000,
          'discount': 0,
          'collected': billStatus == 'PAID' ? 35000 : 0,
          'remaining': billStatus == 'PAID' ? 0 : 35000,
          'paymentStatus': billStatus,
          'visitId': 'visit-1',
        });
      }
      if (opts.path == '/v1/requests/req-search') {
        detailPolls++;
        return _jsonResponse({
          'id': 'req-search',
          'status': searchStatus,
          'booking_mode': 'INSTANT',
          'service_title': 'حقنة عضلية',
        });
      }
      return _jsonResponse({});
    });

    // BUG-045: InvoicePaymentScreen refreshes automatically on payment.paid
    await tester.pumpWidget(_wrapRtl(InvoicePaymentScreen(session: session, requestId: 'req-bill')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.text('بانتظار الدفع النقدي للممرض'), findsOneWidget);
    billStatus = 'PAID';
    session.eventBus.emit(eventId: 'e-paid', type: 'payment.paid', payload: {'requestId': 'req-bill'});
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.text('تم الدفع بالكامل'), findsOneWidget);

    // BUG-043 & BUG-044: SearchingScreen skips timer polling when WS connected and navigates once cleanly
    session.eventBus.setConnected(true);
    session.requests.registerCreatedRequest(
      const TypedCareRequest(id: 'req-search', status: 'OFFERING', serviceTitle: 'حقنة عضلية'),
    );
    await tester.pumpWidget(KeyedSubtree(key: UniqueKey(), child: _wrapRtl(SearchingScreen(session: session, requestId: 'req-search'))));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    final initialPolls = detailPolls;
    expect(initialPolls, 1);
    await tester.pump(const Duration(seconds: 20));
    expect(detailPolls, initialPolls); // No fallback poll while WS connected

    searchStatus = 'CANCELLED';
    session.requests.registerCreatedRequest(
      const TypedCareRequest(id: 'req-search', status: 'CANCELLED', serviceTitle: 'حقنة عضلية'),
    );
    await tester.pump();
    await tester.pump(const Duration(seconds: 2));
    await tester.pump();
    expect(find.byType(RequestDetailScreen), findsOneWidget);
    expect(find.byType(SearchingScreen), findsNothing); // Transitioned cleanly out of SearchingScreen
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
  });
}
