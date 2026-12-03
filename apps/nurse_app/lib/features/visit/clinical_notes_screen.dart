import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:tamreedy_core/tamreedy_core.dart';
import '../../core/nurse_session_coordinator.dart';

/// Nurse vital observations & clinical notes screen.
/// Uses exact observationType codes constrained in migration 045:
/// SYSTOLIC_BP, DIASTOLIC_BP, HEART_RATE, TEMPERATURE, O2_SATURATION, BLOOD_GLUCOSE, PAIN_SCORE.
class NurseClinicalNotesScreen extends StatefulWidget {
  final NurseSessionCoordinator session;
  final String requestId;
  final String patientName;

  const NurseClinicalNotesScreen({
    super.key,
    required this.session,
    required this.requestId,
    required this.patientName,
  });

  @override
  State<NurseClinicalNotesScreen> createState() =>
      _NurseClinicalNotesScreenState();
}

class _NurseClinicalNotesScreenState extends State<NurseClinicalNotesScreen> {
  bool _isSaving = false;
  String? _error;
  String? _savedObservations;
  String? _submittedNote;
  late Future<AeroObservationsData?> _initialNote;

  @override
  void initState() {
    super.initState();
    _initialNote = _loadNote();
  }

  Future<AeroObservationsData?> _loadNote() async {
    if (kDemoMode) return null;
    try {
      final note = await widget.session.api.getMap(
        '/v1/visits/${widget.requestId}/clinical-notes',
      );
      final text = note['clinical_notes'] as String?;
      if (_isSubmitted(note)) _submittedNote = text;
      return AeroObservationsData(notes: text ?? '');
    } catch (error) {
      if (mapApiFailure(error).code == 'CLINICAL_NOTE_NOT_FOUND') return null;
      rethrow;
    }
  }

  bool _isSubmitted(Map<String, dynamic> note) =>
      const {'SUBMITTED', 'FINALIZED', 'AMENDED'}.contains(note['status']);

  Future<void> _handleSaveObservations(AeroObservationsData data) async {
    if (_isSaving) return;
    setState(() {
      _isSaving = true;
      _error = null;
    });
    try {
      final obsList = <Map<String, dynamic>>[];
      if (data.systolic != null) {
        obsList.add({
          'observationType': 'SYSTOLIC_BP',
          'numericValue': data.systolic,
          'unit': 'mmHg',
        });
      }
      if (data.diastolic != null) {
        obsList.add({
          'observationType': 'DIASTOLIC_BP',
          'numericValue': data.diastolic,
          'unit': 'mmHg',
        });
      }
      if (data.heartRate != null) {
        obsList.add({
          'observationType': 'HEART_RATE',
          'numericValue': data.heartRate,
          'unit': 'bpm',
        });
      }
      if (data.bloodGlucose != null) {
        obsList.add({
          'observationType': 'BLOOD_GLUCOSE',
          'numericValue': data.bloodGlucose,
          'unit': 'mg/dL',
        });
      }
      if (data.oxygenSaturation != null) {
        obsList.add({
          'observationType': 'O2_SATURATION',
          'numericValue': data.oxygenSaturation,
          'unit': '%',
        });
      }
      if (data.temperature != null) {
        obsList.add({
          'observationType': 'TEMPERATURE',
          'numericValue': data.temperature,
          'unit': '°C',
        });
      }
      if (data.painLevel != null) {
        obsList.add({
          'observationType': 'PAIN_SCORE',
          'numericValue': data.painLevel,
          'unit': '0-10',
        });
      }

      if (!kDemoMode) {
        final observations = jsonEncode(obsList);
        if (obsList.isNotEmpty && _savedObservations != observations) {
          await widget.session.api.post('/v1/health-records/observations', {
            'requestId': widget.requestId,
            'observations': obsList,
          });
          _savedObservations = observations;
        }
        if (_submittedNote != data.notes) {
          final result = await widget.session.api
              .post('/v1/visits/${widget.requestId}/clinical-notes', {
                'clinicalNotes': data.notes,
                if (_submittedNote != null)
                  'amendmentReason': data.amendmentReason,
              });
          if (!_isSubmitted(result)) {
            if (mounted)
              setState(
                () => _error = 'لم يؤكد الخادم إرسال الملاحظة السريرية.',
              );
            return;
          }
          _submittedNote = data.notes;
        }
      }

      if (mounted) {
        TamToast.show(
          context,
          'تم إرسال الملاحظة السريرية وحفظ القياسات المدخلة',
          tone: TamToastTone.success,
        );
        if (ModalRoute.of(context)?.isCurrent == true)
          Navigator.of(context).pop(true);
      }
    } catch (e) {
      if (mounted) {
        setState(
          () => _error = explainError(
            e,
            fallback: 'تعذر حفظ التوثيق السريري. أعد المحاولة.',
          ),
        );
      }
    } finally {
      if (mounted) setState(() => _isSaving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final tc = context.tamColors;
    return Directionality(
      textDirection: TextDirection.rtl,
      child: Scaffold(
        backgroundColor: tc.background,
        appBar: AppBar(
          backgroundColor: tc.surface,
          elevation: 0,
          centerTitle: true,
          title: Text(
            'التوثيق السريري — ${widget.patientName}',
            style: aeroText(
              size: 15.5,
              weight: FontWeight.w800,
              color: tc.textPrimary,
            ),
          ),
        ),
        body: PopScope(
          canPop: !_isSaving,
          child: FutureBuilder<AeroObservationsData?>(
            future: _initialNote,
            builder: (context, snapshot) {
              if (snapshot.connectionState != ConnectionState.done) {
                return const Center(child: CircularProgressIndicator());
              }
              if (snapshot.hasError) {
                return TamErrorState(
                  title: 'تعذر تحميل التوثيق السريري',
                  message: explainError(snapshot.error!),
                  onRetry: () => setState(() => _initialNote = _loadNote()),
                );
              }
              return AeroObservationsSheet(
                initialData: snapshot.data,
                requiresAmendmentReason: _submittedNote != null,
                isSaving: _isSaving,
                error: _error,
                onSave: _handleSaveObservations,
              );
            },
          ),
        ),
      ),
    );
  }
}
