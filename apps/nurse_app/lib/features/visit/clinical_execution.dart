import 'dart:convert';

import 'package:tamreedy_core/tamreedy_core.dart';

const changedClinicalAssignment = ApiFailure(
  kind: ApiErrorKind.conflict,
  code: 'ASSIGNMENT_CONTEXT_CHANGED',
  messageAr: 'تغيّر إسناد الزيارة. افتح الزيارة الحالية للتحقق منها.',
);

/// Captured when the editor opens. Both local drafts and requests retain
/// the original owner, request, and assignment across retries.
class NurseClinicalExecution {
  final TamreedyApi _api;
  final bool Function() _isCurrent;
  final String ownerUserId;
  final String requestId;
  final String assignmentId;

  const NurseClinicalExecution({
    required TamreedyApi api,
    required bool Function() isCurrent,
    required this.ownerUserId,
    required this.requestId,
    required this.assignmentId,
  }) : _api=api, _isCurrent=isCurrent;

  String _key(String kind) =>
      'clinical_execution_${ownerUserId}_${requestId}_${assignmentId}_$kind';

  void assertCurrent() {
    if (!_isCurrent()) throw changedClinicalAssignment;
  }

  Future<String?> readDraft(String kind) async {
    assertCurrent();
    final value = await _api.readLocal(_key(kind));
    assertCurrent();
    return value;
  }

  Future<void> writeDraft(String kind, String? content) async {
    assertCurrent();
    await _api.writeLocal(_key(kind), content);
    assertCurrent();
  }

  Future<Map<String, dynamic>?> pendingPayload(String kind) async {
    final stored = await readDraft(kind);
    if (stored == null) return null;
    final value = jsonDecode(stored);
    return value is Map<String, dynamic> ? value : null;
  }

  Future<Map<String, dynamic>> submit({
    required String kind,
    required String endpoint,
    required Map<String, dynamic> payload,
    bool Function(Map<String, dynamic>)? isConfirmed,
  }) async {
    final pending = await pendingPayload(kind);
    final operationId = pending?['operationId'];
    final same = pending != null && operationId is String &&
        jsonEncode(pending['payload']) == jsonEncode(payload);
    final key = same && operationId is String ? operationId : _api.newIdempotencyKey();
    await writeDraft(kind, jsonEncode({'operationId': key, 'payload': payload}));
    assertCurrent();
    final result = await _api.post(endpoint, {
      ...payload,
      'assignmentId': assignmentId,
      'operationId': key,
    });
    assertCurrent();
    if (isConfirmed?.call(result) != false) await writeDraft(kind, null);
    return result;
  }
}
