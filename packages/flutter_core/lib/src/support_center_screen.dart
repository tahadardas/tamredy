import 'package:flutter/material.dart';

import 'api.dart';
import 'core/realtime_bus.dart';
import 'errors.dart';
import 'support_chat_screen.dart';
import 'widgets.dart';

const _categories = {
  'TECHNICAL_SUPPORT': 'مشكلة في التطبيق',
  'FINANCIAL_DISPUTE': 'شكوى مالية',
  'CLINICAL_COMPLAINT': 'شكوى عن الزيارة',
  'COMMITMENT_APPEAL': 'اعتراض على الالتزام',
};
const _statuses = {
  'OPEN': 'مفتوحة',
  'INVESTIGATING': 'قيد المراجعة',
  'ESCALATED_TO_GUARDIAN': 'محالة للسلامة',
  'RESOLVED': 'تمت المعالجة',
  'DISMISSED': 'مغلقة دون إجراء',
};

class SupportCenterScreen extends StatefulWidget {
  const SupportCenterScreen({
    super.key,
    required this.api,
    required this.eventBus,
    this.requestId,
  });

  final TamreedyApi api;
  final RealtimeEventBus eventBus;
  final String? requestId;

  @override
  State<SupportCenterScreen> createState() => _SupportCenterScreenState();
}

class _SupportCenterScreenState extends State<SupportCenterScreen> {
  final _title = TextEditingController();
  final _details = TextEditingController();
  late String _submissionId = widget.api.newIdempotencyKey();
  String _category = _categories.keys.first;
  bool _attachRequest = false;
  bool _sending = false;
  bool _loading = false;
  bool _hasMore = false;
  int _page = 1;
  String? _error;
  String? _listError;
  String? _receipt;
  List<Map<String, dynamic>>? _reports;
  Future<void>? _pendingLoad;

  @override
  void initState() {
    super.initState();
    _load(1);
  }

  @override
  void dispose() {
    _title.dispose();
    _details.dispose();
    super.dispose();
  }

  void _edit() => setState(() {
    _submissionId = widget.api.newIdempotencyKey();
    _error = null;
  });

  Future<void> _load(int page) =>
      _pendingLoad ??= _fetch(page).whenComplete(() {
        _pendingLoad = null;
      });

  Future<void> _fetch(int page) async {
    setState(() {
      _loading = true;
      _listError = null;
    });
    try {
      final result = await widget.api.getMap('/v1/reports/mine?page=$page');
      if (!mounted) return;
      final items = (result['items'] as List).cast<Map<String, dynamic>>();
      setState(() {
        _reports = page == 1 ? items : [...?_reports, ...items];
        _page = page;
        _hasMore = result['hasMore'] == true;
      });
    } catch (error) {
      if (mounted)
        setState(
          () => _listError = explainError(
            error,
            fallback: 'تعذر تحميل سجل الشكاوى.',
          ),
        );
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _submit() async {
    if (_sending || _title.text.trim().isEmpty || _details.text.trim().isEmpty)
      return;
    setState(() {
      _sending = true;
      _error = null;
      _receipt = null;
    });
    try {
      final result = await widget.api.post('/v1/reports', {
        'reportType': _category,
        'title': _title.text.trim(),
        'description': _details.text.trim(),
        'clientSubmissionId': _submissionId,
        if (_attachRequest) 'requestId': widget.requestId,
      });
      await _pendingLoad;
      if (!mounted) return;
      final receipt = result['id'] as String;
      setState(() {
        _receipt = receipt;
        _title.clear();
        _details.clear();
        _attachRequest = false;
        _submissionId = widget.api.newIdempotencyKey();
        _reports = [
          result,
          ...?_reports?.where((report) => report['id'] != receipt),
        ];
      });
      await _load(1);
    } catch (error) {
      if (mounted)
        setState(
          () => _error = explainError(
            error,
            fallback: 'تعذر إرسال الشكوى. يمكنك إعادة المحاولة.',
          ),
        );
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  @override
  Widget build(BuildContext context) => TamScaffold(
    title: 'الدعم والشكاوى',
    subtitle: '',
    showBack: true,
    onRefresh: () => _load(1),
    children: [
      FilledButton.icon(
        icon: const Icon(Icons.support_agent),
        label: const Text('محادثة الدعم الفني'),
        onPressed: () => Navigator.of(context).push(
          MaterialPageRoute<void>(
            builder: (_) =>
                SupportChatScreen(api: widget.api, eventBus: widget.eventBus),
          ),
        ),
      ),
      const SectionTitle('تقديم شكوى'),
      TamCard(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            InputDecorator(
              decoration: const InputDecoration(labelText: 'نوع الشكوى'),
              child: DropdownButtonHideUnderline(
                child: DropdownButton<String>(
                  value: _category,
                  isExpanded: true,
                  items: [
                    for (final entry in _categories.entries)
                      DropdownMenuItem(
                        value: entry.key,
                        child: Text(entry.value),
                      ),
                  ],
                  onChanged: _sending
                      ? null
                      : (value) {
                          if (value == null) return;
                          _category = value;
                          _edit();
                        },
                ),
              ),
            ),
            const SizedBox(height: 12),
            TextField(
              controller: _title,
              enabled: !_sending,
              maxLength: 200,
              decoration: const InputDecoration(labelText: 'عنوان الشكوى'),
              onChanged: (_) => _edit(),
            ),
            TextField(
              controller: _details,
              enabled: !_sending,
              maxLength: 3000,
              minLines: 3,
              maxLines: 6,
              decoration: const InputDecoration(labelText: 'تفاصيل الشكوى'),
              onChanged: (_) => _edit(),
            ),
            if (widget.requestId?.isNotEmpty == true)
              CheckboxListTile(
                title: const Text('ربط الشكوى بالطلب الحالي'),
                value: _attachRequest,
                onChanged: _sending
                    ? null
                    : (value) {
                        _attachRequest = value == true;
                        _edit();
                      },
              ),
            if (_error case final error?)
              Text(
                error,
                style: TextStyle(color: Theme.of(context).colorScheme.error),
              ),
            if (_receipt case final receipt?)
              Semantics(
                liveRegion: true,
                child: Text('تم تسجيل الشكوى. رقم المتابعة $receipt'),
              ),
            FilledButton(
              onPressed:
                  _sending ||
                      _title.text.trim().isEmpty ||
                      _details.text.trim().isEmpty
                  ? null
                  : _submit,
              child: Text(_sending ? 'جارٍ الإرسال…' : 'إرسال الشكوى'),
            ),
          ],
        ),
      ),
      const SectionTitle('شكاواي'),
      if (_listError case final error?) Text(error),
      TextButton(
        onPressed: _loading ? null : () => _load(1),
        child: const Text('تحديث حالة الشكاوى'),
      ),
      if (_loading) const LinearProgressIndicator(),
      if (_reports?.isEmpty == true) const Text('لم تُسجّل أي شكوى بعد.'),
      for (final report in _reports ?? <Map<String, dynamic>>[])
        ListTile(
          title: Text(report['title'] as String),
          subtitle: Text(
            report['id'] as String,
            textDirection: TextDirection.ltr,
          ),
          trailing: Text(_statuses[report['status']] ?? 'غير معروفة'),
        ),
      if (_hasMore)
        TextButton(
          onPressed: _loading ? null : () => _load(_page + 1),
          child: const Text('عرض شكاوى أقدم'),
        ),
    ],
  );
}
