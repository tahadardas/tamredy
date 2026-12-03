import 'package:flutter/material.dart';
import '../tokens/aero_colors.dart';
import '../tokens/aero_typography.dart';
import 'aero_button.dart';

class AeroObservationsData {
  final int? systolic;
  final int? diastolic;
  final int? heartRate;
  final double? bloodGlucose;
  final int? oxygenSaturation;
  final double? temperature;
  final int? painLevel;
  final String notes;
  final String amendmentReason;

  const AeroObservationsData({
    this.systolic,
    this.diastolic,
    this.heartRate,
    this.bloodGlucose,
    this.oxygenSaturation,
    this.temperature,
    this.painLevel,
    this.notes = '',
    this.amendmentReason = '',
  });
}

class AeroObservationsSheet extends StatefulWidget {
  final ValueChanged<AeroObservationsData> onSave;
  final AeroObservationsData? initialData;
  final bool isSaving;
  final bool requiresAmendmentReason;
  final String? error;

  const AeroObservationsSheet({
    super.key,
    required this.onSave,
    this.initialData,
    this.isSaving = false,
    this.requiresAmendmentReason = false,
    this.error,
  });

  @override
  State<AeroObservationsSheet> createState() => _AeroObservationsSheetState();
}

class _AeroObservationsSheetState extends State<AeroObservationsSheet> {
  final _systolicController = TextEditingController();
  final _diastolicController = TextEditingController();
  final _heartRateController = TextEditingController();
  final _glucoseController = TextEditingController();
  final _spo2Controller = TextEditingController();
  final _tempController = TextEditingController();
  final _notesController = TextEditingController();
  final _amendmentController = TextEditingController();
  final _form = GlobalKey<FormState>();
  double? _painLevel;

  @override
  void initState() {
    super.initState();
    if (widget.initialData != null) {
      final d = widget.initialData!;
      if (d.systolic != null) _systolicController.text = d.systolic.toString();
      if (d.diastolic != null)
        _diastolicController.text = d.diastolic.toString();
      if (d.heartRate != null)
        _heartRateController.text = d.heartRate.toString();
      if (d.bloodGlucose != null)
        _glucoseController.text = d.bloodGlucose.toString();
      if (d.oxygenSaturation != null)
        _spo2Controller.text = d.oxygenSaturation.toString();
      if (d.temperature != null)
        _tempController.text = d.temperature.toString();
      if (d.notes.isNotEmpty) _notesController.text = d.notes;
      _painLevel = d.painLevel?.toDouble();
    }
  }

  @override
  void dispose() {
    _systolicController.dispose();
    _diastolicController.dispose();
    _heartRateController.dispose();
    _glucoseController.dispose();
    _spo2Controller.dispose();
    _tempController.dispose();
    _notesController.dispose();
    _amendmentController.dispose();
    super.dispose();
  }

  void _handleSave() {
    if (widget.isSaving || !_form.currentState!.validate()) return;
    FocusScope.of(context).unfocus();
    final data = AeroObservationsData(
      systolic: int.tryParse(_normalizeNumber(_systolicController.text)),
      diastolic: int.tryParse(_normalizeNumber(_diastolicController.text)),
      heartRate: int.tryParse(_normalizeNumber(_heartRateController.text)),
      bloodGlucose: double.tryParse(_normalizeNumber(_glucoseController.text)),
      oxygenSaturation: int.tryParse(_normalizeNumber(_spo2Controller.text)),
      temperature: double.tryParse(_normalizeNumber(_tempController.text)),
      painLevel: _painLevel?.round(),
      notes: _notesController.text.trim(),
      amendmentReason: _amendmentController.text.trim(),
    );
    widget.onSave(data);
  }

  String _normalizeNumber(String input) => input
      .trim()
      .replaceAllMapped(RegExp(r'[٠-٩۰-۹]'), (match) {
        final digit = match[0]!.codeUnitAt(0);
        return (digit - (digit < 0x06F0 ? 0x0660 : 0x06F0)).toString();
      })
      .replaceAll('٫', '.')
      .replaceAll(',', '.');

  @override
  Widget build(BuildContext context) {
    return Directionality(
      textDirection: TextDirection.rtl,
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(20),
        child: Form(
          key: _form,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              // Header
              Row(
                children: [
                  const Icon(Icons.monitor_heart, color: AeroColors.accentTeal),
                  const SizedBox(width: 8),
                  Flexible(
                    child: Text(
                      'توثيق العلامات الحيوية والملاحظات السريرية',
                      style: aeroText(
                        size: 16,
                        weight: FontWeight.w700,
                        color: AeroColors.primaryNavy,
                      ),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 16),

              // Blood Pressure
              Row(
                children: [
                  Expanded(
                    child: _buildMetricField(
                      label: 'الضغط الانقباضي',
                      unit: 'mmHg',
                      controller: _systolicController,
                      hint: '120',
                    ),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: _buildMetricField(
                      label: 'الضغط الانبساطي',
                      unit: 'mmHg',
                      controller: _diastolicController,
                      hint: '80',
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 12),

              // Heart Rate & SpO2
              Row(
                children: [
                  Expanded(
                    child: _buildMetricField(
                      label: 'النبض',
                      unit: 'bpm',
                      controller: _heartRateController,
                      hint: '75',
                    ),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: _buildMetricField(
                      label: 'تشبع الأكسجين',
                      unit: '%',
                      controller: _spo2Controller,
                      hint: '98',
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 12),

              // Glucose & Temperature
              Row(
                children: [
                  Expanded(
                    child: _buildMetricField(
                      label: 'سكر الدم',
                      unit: 'mg/dL',
                      controller: _glucoseController,
                      hint: '110',
                      decimal: true,
                    ),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: _buildMetricField(
                      label: 'الحرارة',
                      unit: '°C',
                      controller: _tempController,
                      hint: '37.0',
                      decimal: true,
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 16),

              // Pain Level Slider
              Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: [
                  Text(
                    'مستوى الألم (VAS):',
                    style: aeroText(size: 14, weight: FontWeight.w600),
                  ),
                  Text(
                    _painLevel == null
                        ? 'غير مسجّل'
                        : '${_painLevel!.round()} / 10',
                    style: aeroText(
                      size: 14,
                      weight: FontWeight.w700,
                      color: AeroColors.accentTeal,
                    ),
                  ),
                ],
              ),
              Slider(
                value: _painLevel ?? 0,
                min: 0,
                max: 10,
                divisions: 10,
                activeColor: AeroColors.accentTeal,
                label: _painLevel?.round().toString(),
                onChanged: widget.isSaving
                    ? null
                    : (v) => setState(() => _painLevel = v),
              ),
              if (_painLevel == null)
                TextButton(
                  onPressed: widget.isSaving
                      ? null
                      : () => setState(() => _painLevel = 0),
                  child: const Text('تسجيل عدم وجود ألم'),
                ),
              const SizedBox(height: 12),

              // Clinical Notes Field
              Text(
                'الملاحظة السريرية مطلوبة لإنهاء الزيارة',
                style: aeroText(size: 14, weight: FontWeight.w600),
              ),
              const SizedBox(height: 6),
              TextFormField(
                controller: _notesController,
                enabled: !widget.isSaving,
                maxLength: 4000,
                validator: (value) => value == null || value.trim().isEmpty
                    ? 'اكتب ما تم خلال الزيارة'
                    : null,
                maxLines: 3,
                style: aeroText(size: 13),
                decoration: InputDecoration(
                  hintText: 'اكتب الملاحظات والتوصيات الموجهة للمريض...',
                  hintStyle: aeroText(size: 13, color: AeroColors.textMuted),
                  filled: true,
                  fillColor: AeroColors.lightCanvas,
                  contentPadding: const EdgeInsets.all(12),
                  border: OutlineInputBorder(
                    borderRadius: BorderRadius.circular(10),
                    borderSide: BorderSide(color: AeroColors.borderSubtle),
                  ),
                ),
              ),
              if (widget.requiresAmendmentReason)
                TextFormField(
                  controller: _amendmentController,
                  enabled: !widget.isSaving,
                  maxLength: 1000,
                  decoration: const InputDecoration(
                    labelText: 'سبب التعديل عند تغيير الملاحظة المحفوظة',
                  ),
                  validator: (value) =>
                      _notesController.text.trim() !=
                              widget.initialData?.notes.trim() &&
                          (value == null || value.trim().isEmpty)
                      ? 'أدخل سبب التعديل'
                      : null,
                ),
              if (widget.error != null) ...[
                const SizedBox(height: 8),
                Text(
                  widget.error!,
                  style: TextStyle(color: Theme.of(context).colorScheme.error),
                ),
              ],
              const SizedBox(height: 20),

              // Save CTA
              AeroButton.teal(
                'حفظ وتوثيق في سجل الزيارة',
                onPressed: widget.isSaving ? null : _handleSave,
                isLoading: widget.isSaving,
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildMetricField({
    required String label,
    required String unit,
    required TextEditingController controller,
    required String hint,
    bool decimal = false,
  }) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          '$label ($unit)',
          style: aeroText(
            size: 12,
            weight: FontWeight.w600,
            color: AeroColors.textSecondary,
          ),
        ),
        const SizedBox(height: 4),
        TextFormField(
          controller: controller,
          enabled: !widget.isSaving,
          keyboardType: TextInputType.numberWithOptions(decimal: decimal),
          validator: (value) {
            final input = _normalizeNumber(value ?? '');
            if (input.isEmpty) return null;
            final number = decimal
                ? double.tryParse(input)
                : int.tryParse(input);
            return number == null || !number.isFinite
                ? 'أدخل رقمًا صالحًا'
                : null;
          },
          style: aeroText(
            size: 14,
            weight: FontWeight.w700,
            color: AeroColors.primaryNavy,
          ),
          decoration: InputDecoration(
            hintText: hint,
            hintStyle: aeroText(size: 14, color: AeroColors.textMuted),
            filled: true,
            fillColor: AeroColors.lightCanvas,
            contentPadding: const EdgeInsets.symmetric(
              horizontal: 12,
              vertical: 10,
            ),
            border: OutlineInputBorder(
              borderRadius: BorderRadius.circular(10),
              borderSide: BorderSide(color: AeroColors.borderSubtle),
            ),
          ),
        ),
      ],
    );
  }
}
