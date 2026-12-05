import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:tamreedy_core/tamreedy_core.dart';
import 'package:tamreedy_nurse_app/core/nurse_session_coordinator.dart';
import 'package:tamreedy_nurse_app/features/visit/clinical_notes_screen.dart';
import 'package:tamreedy_nurse_app/features/visit/visit_store.dart';

class ClinicalNotesApi extends TamreedyApi {
  int observationSaves = 0;
  final noteAttempts = <String>[];
  final operations = <String>[];
  final local = <String,String>{};
  @override
  Future<String?> currentUserId() async => 'test-nurse';

  @override
  Future<String?> readLocal(String key) async => local[key];

  @override
  Future<void> writeLocal(String key,String? value) async {
    if (value==null) {
      local.remove(key);
    } else {
      local[key]=value;
    }
  }
  Map<String, dynamic>? observation;

  @override
  Future<Map<String, dynamic>> getMap(
    String path, {
    CancelToken? cancelToken,
  }) async {
    final request = RequestOptions(path: path);
    throw DioException.badResponse(
      statusCode: 404,
      requestOptions: request,
      response: Response(
        requestOptions: request,
        statusCode: 404,
        data: {'code': 'CLINICAL_NOTE_NOT_FOUND'},
      ),
    );
  }

  @override
  Future<Map<String, dynamic>> post(
    String path, [
    Map<String, dynamic>? body,
    Map<String, String>? headers,
    CancelToken? cancelToken,
  ]) async {
    expect(body!['assignmentId'],'test-assignment');
    if (path == '/v1/health-records/observations') {
      observationSaves++;
      observation = Map<String, dynamic>.from(
        (body['observations'] as List).single as Map,
      );
      return {};
    }
    expect(path, '/v1/visits/test-request/clinical-notes');
    noteAttempts.add(body['clinicalNotes'] as String);
    operations.add(body['operationId'] as String);
    expect(body['expectedVersion'],0);
    return {'status': noteAttempts.length == 1 ? 'DRAFT' : 'SUBMITTED'};
  }
}

void main() {
  testWidgets(
    'requires a note, preserves input on failed submission, then returns on confirmation',
    (tester) async {
      final api = ClinicalNotesApi();
      final session = NurseSessionCoordinator(apiOverride: api);
      session.visit.requestId='test-request';
      session.visit.assignmentId='test-assignment';
      session.visit.phase=NurseVisitPhase.inService;
      bool? saved;
      await tester.pumpWidget(
        MaterialApp(
          home: Builder(
            builder: (context) => Scaffold(
              body: TextButton(
                onPressed: () async {
                  saved = await Navigator.of(context).push(
                    MaterialPageRoute<bool>(
                      builder: (_) => NurseClinicalNotesScreen(
                        session: session,
                        requestId: 'test-request',
                        patientName: 'المستفيد',
                      ),
                    ),
                  );
                },
                child: const Text('فتح'),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('فتح'));
      await tester.pumpAndSettle();
      final fields = find.byType(TextFormField);
      final save = find.text('حفظ وتوثيق في سجل الزيارة');
      await tester.enterText(fields.first, '١٢٠');
      await tester.ensureVisible(save);
      await tester.tap(save);
      await tester.pumpAndSettle();
      expect(find.text('اكتب ما تم خلال الزيارة'), findsOneWidget);
      expect(api.observationSaves, 0);

      await tester.enterText(fields.at(6), 'تم توثيق الإجراء');
      await tester.ensureVisible(save);
      await tester.tap(save);
      await tester.pumpAndSettle();
      expect(
        find.text('لم يؤكد الخادم إرسال الملاحظة السريرية.'),
        findsOneWidget,
      );
      expect(find.text('تم توثيق الإجراء'), findsOneWidget);
      expect(api.observationSaves, 1);
      expect(api.observation?['numericValue'], 120);
      expect(saved, isNull);

      await tester.ensureVisible(save);
      await tester.tap(save);
      await tester.pumpAndSettle();
      expect(api.observationSaves, 1);
      expect(api.noteAttempts, ['تم توثيق الإجراء', 'تم توثيق الإجراء']);
      expect(api.operations.toSet().length,1);
      expect(saved, isTrue);
      await tester.pumpWidget(const SizedBox());
      session.dispose();
    },
  );
}
