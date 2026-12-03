import 'dart:async';
import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:geolocator/geolocator.dart';
import 'package:tamreedy_core/tamreedy_core.dart';

enum NurseReadinessState {
  offline,
  connecting,
  locationRequired,
  locationStale,
  verificationRequired,
  licenseExpired,
  skillsRequired,
  settlementBlocked,
  financialSetupRequired,
  ready,
  busy,
  connectionLost,
}

extension NurseReadinessStateX on NurseReadinessState {
  String get label {
    switch (this) {
      case NurseReadinessState.ready:
        return 'متاح وجاهز لاستقبال الطلبات';
      case NurseReadinessState.locationStale:
      case NurseReadinessState.locationRequired:
        return 'حدّث موقعك لاستقبال الطلبات القريبة';
      case NurseReadinessState.verificationRequired:
        return 'يلزم اعتماد مهني سارٍ';
      case NurseReadinessState.licenseExpired:
        return 'انتهت صلاحية الترخيص';
      case NurseReadinessState.skillsRequired:
        return 'لم يتم اعتماد الخدمات التي تستطيع تنفيذها';
      case NurseReadinessState.connectionLost:
        return 'الاتصال بالخادم غير مستقر';
      case NurseReadinessState.financialSetupRequired:
        return 'يحتاج الحساب إلى إعداد مالي';
      case NurseReadinessState.settlementBlocked:
        return 'استقبال الطلبات موقوف بسبب التسويات';
      case NurseReadinessState.busy:
        return 'في زيارة ميدانية حالياً';
      case NurseReadinessState.connecting:
        return 'جاري التحقق والاتصال بالخادم...';
      case NurseReadinessState.offline:
        return 'غير متاح لاستقبال الطلبات';
    }
  }

  String get description {
    switch (this) {
      case NurseReadinessState.ready:
        return 'أنت الآن مؤهل وموقعك مسجل بنجاح. ستصلك الطلبات القريبة فور إنشائها مع إنذار صوتي.';
      case NurseReadinessState.locationStale:
      case NurseReadinessState.locationRequired:
        return 'فعّل الموقع الدقيق واسمح للتطبيق بتحديث GPS لحساب المسافة إلى الزيارة.';
      case NurseReadinessState.verificationRequired:
        return 'راجع الإدارة للتحقق من اعتماد حسابك ووجود وثيقة مزاولة مهنة سارية.';
      case NurseReadinessState.licenseExpired:
        return 'راجع الإدارة لإضافة وثيقة مزاولة مهنة سارية واعتمادها.';
      case NurseReadinessState.skillsRequired:
        return 'يجب اعتماد خدمة تمريضية واحدة على الأقل من قبل الإدارة لتتمكن من تلقي عروضها.';
      case NurseReadinessState.connectionLost:
        return 'تعذر إرسال نبض الاتصال بالخادم. جاري إعادة المحاولة تلقائياً عند استقرار الشبكة.';
      case NurseReadinessState.financialSetupRequired:
        return 'حسابك معتمد طبيًا، ويحتاج إلى استكمال الإعداد المالي من الإدارة.';
      case NurseReadinessState.settlementBlocked:
        return 'راجع الإدارة لمعرفة سبب التقييد المالي واستكمال المعالجة.';
      case NurseReadinessState.busy:
        return 'أنت مرتبط بزيارة نشطة. سيتم استئناف استقبال الطلبات فور إنهاء الزيارة الحالية.';
      case NurseReadinessState.connecting:
        return 'جاري مزامنة الموقع والنبض مع الخادم المركزي والتأكد من الجاهزية...';
      case NurseReadinessState.offline:
        return 'فعّل زر التوفر بالأعلى لبدء إرسال موقعك بانتظام واستقبال العروض الميدانية.';
    }
  }

  Color get color {
    switch (this) {
      case NurseReadinessState.ready:
        return const Color(0xFF059669);
      case NurseReadinessState.busy:
        return const Color(0xFF2563EB);
      case NurseReadinessState.connecting:
        return const Color(0xFFF59E0B);
      case NurseReadinessState.locationStale:
      case NurseReadinessState.locationRequired:
      case NurseReadinessState.skillsRequired:
      case NurseReadinessState.connectionLost:
        return const Color(0xFFD97706);
      case NurseReadinessState.verificationRequired:
      case NurseReadinessState.licenseExpired:
      case NurseReadinessState.financialSetupRequired:
      case NurseReadinessState.settlementBlocked:
        return const Color(0xFFDC2626);
      case NurseReadinessState.offline:
        return const Color(0xFF6B7280);
    }
  }

  IconData get icon {
    switch (this) {
      case NurseReadinessState.ready:
        return Icons.check_circle_rounded;
      case NurseReadinessState.busy:
        return Icons.directions_run_rounded;
      case NurseReadinessState.connecting:
        return Icons.sync_rounded;
      case NurseReadinessState.locationStale:
      case NurseReadinessState.locationRequired:
        return Icons.location_off_rounded;
      case NurseReadinessState.verificationRequired:
      case NurseReadinessState.licenseExpired:
        return Icons.verified_user_outlined;
      case NurseReadinessState.skillsRequired:
        return Icons.medical_services_outlined;
      case NurseReadinessState.connectionLost:
        return Icons.wifi_off_rounded;
      case NurseReadinessState.financialSetupRequired:
      case NurseReadinessState.settlementBlocked:
        return Icons.account_balance_wallet_outlined;
      case NurseReadinessState.offline:
        return Icons.power_settings_new_rounded;
    }
  }
}

/// Dedicated, single-authority manager for nurse availability, telemetry, heartbeat, GPS, and server readiness sync.
class AvailabilityManager extends ChangeNotifier {
  final TamreedyApi api;
  final Future<void> Function() refreshOffers;
  late final LiveLocationChannel _locationChannel = LiveLocationChannel(api);

  bool _intentAvailable = false;
  NurseReadinessState _state = NurseReadinessState.offline;
  NurseReadinessState? _serverState;
  int _availabilityGeneration = 0;
  DateTime? _lastHeartbeat;
  DateTime? _lastLocationUpdate;
  Position? _currentPosition;
  double? _lastAccuracy;
  List<String> _unmetRequirements = [];
  bool _hasActiveAssignment = false;

  Timer? _loopTimer;
  bool _heartbeatBusy = false;
  bool _locationBusy = false;
  bool _readinessBusy = false;
  bool _offersBusy = false;
  int _consecutiveFailures = 0;

  bool get intentAvailable => _intentAvailable;
  NurseReadinessState get state => _state;
  DateTime? get lastHeartbeat => _lastHeartbeat;
  DateTime? get lastLocationUpdate => _lastLocationUpdate;
  Position? get currentPosition => _currentPosition;
  double? get lastAccuracy => _lastAccuracy;
  List<String> get unmetRequirements => _unmetRequirements;
  bool get hasActiveAssignment => _hasActiveAssignment;
  bool get isReady => _state == NurseReadinessState.ready;

  AvailabilityManager({
    required this.api,
    required this.refreshOffers,
  });

  /// Updates whether nurse is currently assigned to an active visit.
  void setActiveAssignment(bool active) {
    if (_hasActiveAssignment == active) return;
    _hasActiveAssignment = active;
    if (!kDemoMode && active) {
      _startLoop();
      unawaited(_sendHeartbeat());
    } else if (!_intentAvailable) {
      _stopLoop();
      _locationChannel.dispose();
    }
    _reevaluateState();
    notifyListeners();
  }

  /// Sets desired availability intent (on/off toggle).
  Future<void> setAvailability(bool available) async {
    final previousIntent=_intentAvailable;
    final previousServerState = _serverState;
    final previousRequirements = _unmetRequirements;
    _availabilityGeneration++;
    _serverState = null;
    _unmetRequirements = [];
    _intentAvailable = available;
    if (!available) {
      if (_hasActiveAssignment) {
        _reevaluateState();
      } else {
        _state=NurseReadinessState.offline;
        _stopLoop();
        _locationChannel.dispose();
      }
      notifyListeners();
      if (!kDemoMode) {
        try {
          await api.put('/v1/nurse/me/availability', {'availability': 'OFFLINE'});
        } catch (_) {
          _intentAvailable=previousIntent;
          _serverState = previousServerState;
          _unmetRequirements = previousRequirements;
          if (_intentAvailable || _hasActiveAssignment) _startLoop();
          _reevaluateState();
          notifyListeners();
          rethrow;
        }
      }
      return;
    }

    _state = NurseReadinessState.connecting;
    notifyListeners();

    if (kDemoMode) {
      _state = NurseReadinessState.ready;
      notifyListeners();
      return;
    }

    try {
      await api.put('/v1/nurse/me/availability', {'availability': 'AVAILABLE'});
      await _locationChannel.start();
      _startLoop();
      await syncNow();
    } on DioException catch (error) {
      _intentAvailable = false;
      final code = mapApiFailure(error).code;
      _state = switch (code) {
        'FINANCIAL_SETUP_REQUIRED' => NurseReadinessState.financialSetupRequired,
        'SETTLEMENT_REQUIRED' || 'LEGACY_RECONCILIATION_REQUIRED' => NurseReadinessState.settlementBlocked,
        'NURSE_NOT_VERIFIED' || 'LICENSE_NOT_VERIFIED' => NurseReadinessState.verificationRequired,
        'LICENSE_EXPIRED' => NurseReadinessState.licenseExpired,
        _ => NurseReadinessState.offline,
      };
      notifyListeners();
      rethrow;
    } catch (_) {
      _intentAvailable = false;
      _state = NurseReadinessState.offline;
      notifyListeners();
      rethrow;
    }
  }

  /// Reconcile a server-side pause or offline transition without sending another write.
  void applyServerUnavailable() {
    _intentAvailable = false;
    _availabilityGeneration++;
    _serverState = null;
    _unmetRequirements = [];
    if (_hasActiveAssignment) {
      _reevaluateState();
    } else {
      _state=NurseReadinessState.offline;
      _stopLoop();
    }
    notifyListeners();
  }

  /// Immediately triggers full re-sync (on resume, login, network return, WebSocket reconnect).
  Future<void> syncNow() async {
    if (kDemoMode || (!_intentAvailable && !_hasActiveAssignment)) return;
    await Future.wait([
      _sendLocation(),
      _sendHeartbeat(),
    ]);
    await _checkServerReadiness();
    if (_state == NurseReadinessState.ready) {
      await fetchOffersNow();
    }
  }

  /// Query server for open active offers.
  Future<void> fetchOffersNow() async {
    if (kDemoMode || _offersBusy || !_intentAvailable || _hasActiveAssignment) return;
    _offersBusy = true;
    try {
      await refreshOffers();
    } finally {
      _offersBusy = false;
    }
  }

  void _startLoop() {
    _loopTimer?.cancel();
    _loopTimer = Timer.periodic(const Duration(seconds: 5), (timer) {
      unawaited(_onCycleTick(checkReadiness: timer.tick % 3 == 0));
    });
  }

  void _stopLoop() {
    _loopTimer?.cancel();
    _loopTimer = null;
  }

  Future<void> _onCycleTick({required bool checkReadiness}) async {
    if (!_intentAvailable && !_hasActiveAssignment) return;

    final now = DateTime.now();

    // 1. Heartbeat check: send every 20 seconds
    if (_lastHeartbeat == null || now.difference(_lastHeartbeat!).inSeconds >= 20) {
      await _sendHeartbeat();
    }

    // 2. Location check: update GPS if last update was > 35 seconds ago
    if (_lastLocationUpdate == null || now.difference(_lastLocationUpdate!).inSeconds >= 35) {
      await _sendLocation();
    }

    if (checkReadiness) {
      await _checkServerReadiness();
    }

    // Reconcile short-lived offers even if their realtime event was missed.
    if (_state == NurseReadinessState.ready) {
      await fetchOffersNow();
    }

    final previous = _state;
    _reevaluateState();
    if (previous != _state) notifyListeners();
  }

  Future<void> _sendHeartbeat() async {
    if (_heartbeatBusy || (!_intentAvailable && !_hasActiveAssignment)) return;
    _heartbeatBusy = true;
    try {
      await api.post('/v1/nurse/me/heartbeat');
      _lastHeartbeat = DateTime.now();
      _consecutiveFailures = 0;
    } catch (e) {
      _consecutiveFailures++;
      if (_consecutiveFailures >= 3 && _intentAvailable) {
        _state = NurseReadinessState.connectionLost;
        notifyListeners();
      }
    } finally {
      _heartbeatBusy = false;
    }
  }

  Future<void> _sendLocation() async {
    if (_locationBusy || (!_intentAvailable && !_hasActiveAssignment)) return;
    _locationBusy = true;
    try {
      final enabled = await Geolocator.isLocationServiceEnabled();
      if (!enabled) {
        if (_currentPosition == null && _lastLocationUpdate == null) {
          _state = NurseReadinessState.locationRequired;
          notifyListeners();
        }
        return;
      }

      var perm = await Geolocator.checkPermission();
      if (perm == LocationPermission.denied) {
        perm = await Geolocator.requestPermission();
      }
      if (perm == LocationPermission.denied || perm == LocationPermission.deniedForever) {
        if (_currentPosition == null && _lastLocationUpdate == null) {
          _state = NurseReadinessState.locationRequired;
          notifyListeners();
        }
        return;
      }

      Position? pos;
      var usedLastKnownPosition = false;
      try {
        pos = await Geolocator.getCurrentPosition(
          locationSettings: const LocationSettings(
            accuracy: LocationAccuracy.high,
            timeLimit: Duration(seconds: 10),
          ),
        );
      } catch (_) {
        if (!_hasActiveAssignment) {
          _reevaluateState();
          notifyListeners();
          return;
        }
        // Preserve tracking continuity for an already assigned visit.
        pos = await Geolocator.getLastKnownPosition();
        usedLastKnownPosition = true;
      }

      if (pos == null || pos.isMocked) {
        if (_currentPosition == null && _lastLocationUpdate == null) {
          _state = NurseReadinessState.locationRequired;
          notifyListeners();
        }
        return;
      }

      _currentPosition = pos;
      _lastAccuracy = pos.accuracy;

      final capturedAt = pos.timestamp;
      final locationAge = DateTime.now().difference(capturedAt);
      if (locationAge > const Duration(seconds: 120)) {
        _lastLocationUpdate = capturedAt;
        _state = NurseReadinessState.locationStale;
        notifyListeners();
        return;
      }

      final sessionId = await api.deviceSessionId();
      if (sessionId == null) {
        _state = NurseReadinessState.connectionLost;
        notifyListeners();
        return;
      }

      final payload = <String, dynamic>{
        'latitude': pos.latitude,
        'longitude': pos.longitude,
        'accuracyMeters': pos.accuracy,
        'capturedAt': capturedAt.toUtc().toIso8601String(),
        'sequenceNumber': await api.nextLocationSequence(),
        'sessionId': sessionId,
        if (pos.speed >= 0) 'speedMetersPerSecond': pos.speed,
        if (pos.heading >= 0) 'heading': pos.heading,
        'locationSource': usedLastKnownPosition ? 'LAST_KNOWN' : 'GPS',
      };
      if (!await _locationChannel.sendOrFallback(payload)) return;

      _lastLocationUpdate = capturedAt;
      _reevaluateState();
      notifyListeners();
    } catch (e) {
      // If position lookup failed, reevaluate without dropping readiness if location exists
      _reevaluateState();
    } finally {
      _locationBusy = false;
    }
  }

  Future<void> _checkServerReadiness() async {
    if (_readinessBusy || !_intentAvailable) return;
    _readinessBusy = true;
    final generation = _availabilityGeneration;
    try {
      final r = await api.getMap('/v1/nurse/me/readiness');
      if (generation != _availabilityGeneration) return;
      final s = '${r['status']}';
      _unmetRequirements = (r['unmetRequirements'] as List? ?? []).map((e) => e.toString()).toList();
      if (s == 'SETTLEMENT_BLOCKED' &&
          (r['eligibilityReasonCodes'] as List?)?.contains('LEGACY_RECONCILIATION_REQUIRED') == true) {
        _unmetRequirements = ['تحتاج إلى توثيق مراجعة الحساب المالي القديم لدى الإدارة.'];
      }
      _serverState = switch (s) {
        'READY' => NurseReadinessState.ready,
        'BUSY' => NurseReadinessState.busy,
        'LOCATION_REQUIRED' || 'LOCATION_INACCURATE' => NurseReadinessState.locationRequired,
        'LOCATION_STALE' => NurseReadinessState.locationStale,
        'VERIFICATION_REQUIRED' when r['verified'] == true && r['licenseStatus'] == 'EXPIRED' => NurseReadinessState.licenseExpired,
        'VERIFICATION_REQUIRED' => NurseReadinessState.verificationRequired,
        'SKILLS_REQUIRED' => NurseReadinessState.skillsRequired,
        'FINANCIAL_SETUP_REQUIRED' => NurseReadinessState.financialSetupRequired,
        'SETTLEMENT_BLOCKED' => NurseReadinessState.settlementBlocked,
        'CONNECTION_LOST' || 'LIVE_LOCATION_UNAVAILABLE' => NurseReadinessState.connectionLost,
        'ACCOUNT_CLOSURE_PENDING' => NurseReadinessState.offline,
        _ => NurseReadinessState.connecting,
      };
      _reevaluateState();
      notifyListeners();
    } catch (_) {
      if (generation == _availabilityGeneration && _consecutiveFailures >= 3) {
        _state = NurseReadinessState.connectionLost;
        notifyListeners();
      }
    } finally {
      _readinessBusy = false;
    }
  }

  void _reevaluateState() {
    if (!_intentAvailable) {
      _state = NurseReadinessState.offline;
      return;
    }

    if (_hasActiveAssignment) {
      _state = NurseReadinessState.busy;
      return;
    }

    final serverState = _serverState;
    if (serverState != null && serverState != NurseReadinessState.ready) {
      _state = serverState;
      return;
    }

    if (_currentPosition == null && _lastLocationUpdate == null) {
      _state = NurseReadinessState.locationRequired;
      return;
    }

    final now = DateTime.now();
    final hbAge = _lastHeartbeat != null ? now.difference(_lastHeartbeat!).inSeconds : 999;
    final locationAge = _lastLocationUpdate != null ? now.difference(_lastLocationUpdate!).inSeconds : 999;

    // Match the server cutoff for accepting an offer.
    if (locationAge >= 120) {
      _state = NurseReadinessState.locationStale;
    } else if (hbAge >= 120) {
      _state = NurseReadinessState.connectionLost;
    } else {
      _state = serverState ?? NurseReadinessState.connecting;
    }
  }

  @override
  void dispose() {
    _availabilityGeneration++;
    _stopLoop();
    _locationChannel.dispose();
    super.dispose();
  }
}
