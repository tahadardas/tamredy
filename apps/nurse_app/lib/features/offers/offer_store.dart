import 'dart:async';
import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart';
import 'package:tamreedy_core/tamreedy_core.dart';
import '../../alarm.dart';

class OfferStore extends ChangeNotifier {
  final TamreedyApi api;
  final RealtimeEventBus eventBus;
  final void Function(String requestId, String assignmentId) onOfferAccepted;
  final bool Function()? canPresentOffers;

  OfferStore({
    required this.api,
    required this.eventBus,
    required this.onOfferAccepted,
    this.canPresentOffers,
  }) {
    _sub = eventBus
        .whereType(const {'offer.created', 'offer.closed', 'offer.expired'})
        .listen(_onEvent);
  }

  late final StreamSubscription<RealtimeEvent> _sub;

  TypedNurseOffer? activeOffer;
  final List<TypedNurseOffer> _offerQueue = [];
  final Map<String, DateTime> _closedOfferIds = {};
  final Map<String, Map<String,dynamic>> _envelopes = {};
  Future<void>? _offersInFlight;
  CancelToken? _offersCancel;
  int _offerFetchGeneration = 0;
  bool _offersDirty = false;
  String? refreshError;

  void _closed(String id) {
    final now = DateTime.now();
    _closedOfferIds.removeWhere((_, expires) => !expires.isAfter(now));
    _envelopes.remove(id);
    _closedOfferIds[id] = now.add(const Duration(minutes: 20));
    if (_closedOfferIds.length > 2048) _closedOfferIds.remove(_closedOfferIds.keys.first);
  }

  Duration serverOffset = Duration.zero;
  Map<String, dynamic>? commitmentWarning;
  String? acceptedEstimate;
  bool acting = false;
  String? _actingOfferId;
  bool muted = false;
  String? error;
  Timer? _expiryTimer;
  int _sessionGen = 0;
  int _commitmentGen = 0;

  void resetForSessionChange() {
    _sessionGen++;
    _offerFetchGeneration++;
    _offersCancel?.cancel('session changed');
    _offersInFlight = null;
    _offersDirty = false;
    refreshError = null;
    _expiryTimer?.cancel();
    _expiryTimer = null;
    for (final o in _offerQueue) {
      OfferAlarm.cancelOffer(o.offerId);
    }
    if (activeOffer != null) {
      OfferAlarm.cancelOffer(activeOffer!.offerId);
    }
    _offerQueue.clear();
    _closedOfferIds.clear();
    _envelopes.clear();
    activeOffer = null;
    _actingOfferId = null;
    commitmentWarning = null;
    acceptedEstimate = null;
    acting = false;
    muted = false;
    error = null;
    notifyListeners();
  }

  void _onEvent(RealtimeEvent ev) {
    final offerId=ev.payload['offerId']?.toString()??ev.payload['offer_id']?.toString();
    if (ev.type=='offer.created') {
      if (offerId!=null && !_closedOfferIds.containsKey(offerId)) {
        if (_envelopes.length>=2048) _envelopes.remove(_envelopes.keys.first);
        _envelopes[offerId]=ev.payload;
      }
      _offersDirty=true;
      unawaited(fetchOpenOffers());
    } else if (offerId!=null && offerId.isNotEmpty) {
      _expireOffer(offerId);
    }
  }

  Future<void> fetchOpenOffers() {
    if (kDemoMode || canPresentOffers?.call()==false) return Future.value();
    if (_offersInFlight case final pending?) return pending;
    final token = CancelToken();
    _offersCancel = token;
    final generation = ++_offerFetchGeneration;
    late final Future<void> tracked;
    tracked = _loadOffers(_sessionGen, generation, token).whenComplete(() {
      if (identical(_offersInFlight, tracked)) _offersInFlight = null;
    });
    _offersInFlight = tracked;
    return tracked;
  }

  Future<void> _loadOffers(int session, int generation, CancelToken token) async {
    bool current() => session == _sessionGen && generation == _offerFetchGeneration && !token.isCancelled;
    for (var attempt=0;attempt<3 && current();attempt++) {
      _offersDirty=false;
      try {
        String? cursor;
        String? snapshotId;
        var reachedEnd=false;
        final items=<dynamic>[];
        for (var pageNumber=0;pageNumber<100;pageNumber++) {
          final params=<String,String>{
            'after':?cursor,
            'snapshotId':?snapshotId,
          };
          final uri=Uri(path:'/v1/nurse/me/offers/snapshot',
            queryParameters:params.isEmpty?null:params);
          final page=await api.getMap(uri.toString(),cancelToken:token);
          if (!current() || canPresentOffers?.call()==false) return;
          final received=page['snapshotId'];
          if (received is! String || page['items'] is! List) {
            throw const FormatException('Invalid offer snapshot');
          }
          if (snapshotId!=null && received!=snapshotId) {
            _offersDirty=true;
            break;
          }
          snapshotId=received;
          items.addAll(page['items'] as List);
          cursor=page['nextCursor']?.toString();
          reachedEnd=cursor==null && page['complete']==true && page['hasMore']==false;
          if (cursor==null) break;
        }
        if (!_offersDirty) {
          refreshError=null;
          ingestRawOffers(items,complete:reachedEnd);
          return;
        }
      } catch (failure) {
        if (!current()) return;
        if (mapApiFailure(failure).code!='OFFER_SNAPSHOT_CHANGED') {
          refreshError=explainError(failure,fallback:'تعذّر تحديث العروض؛ العروض المعروضة قديمة.');
          notifyListeners();
          return;
        }
      }
      await Future<void>.delayed(Duration(milliseconds:150*(attempt+1)));
    }
    if (current()) {
      refreshError='تتغير قائمة العروض الآن. ستُحدّث عند المحاولة التالية.';
      notifyListeners();
    }
  }

  void _advanceQueue() {
    _expiryTimer?.cancel();
    if (_actingOfferId!=null) return;
    while (_offerQueue.isNotEmpty && canPresentOffers?.call()!=false) {
      final candidate=_offerQueue.first;
      if (_closedOfferIds.containsKey(candidate.offerId) ||
          candidate.remainingFrom(DateTime.now(),serverOffset)<=Duration.zero) {
        _offerQueue.removeAt(0);
        _closed(candidate.offerId);
        unawaited(OfferAlarm.cancelOffer(candidate.offerId));
        continue;
      }
      _activateOffer(candidate);
      return;
    }
    activeOffer=null;
    commitmentWarning=null;
    error=null;
    notifyListeners();
  }

  void _expireOffer(String id) {
    _closed(id);
    unawaited(OfferAlarm.cancelOffer(id));
    _offerQueue.removeWhere((offer)=>offer.offerId==id);
    if (_actingOfferId==id) {
      _offersDirty=true;
      return;
    }
    if (activeOffer?.offerId==id) _advanceQueue();
  }

  void ingestRawOffers(List<dynamic> rawOffers, {bool complete = false}) {
    final now = DateTime.now();
    _closedOfferIds.removeWhere((_, expires) => !expires.isAfter(now));
    final validIncoming = <TypedNurseOffer>[];
    final validIds = <String>{};


    for (final entry in rawOffers) {
      if (entry is! Map) continue;
      final raw = Map<String, dynamic>.from(entry);
      final parsed = TypedNurseOffer.fromJson(raw);
      if (parsed.offerId.isEmpty || parsed.requestId.isEmpty || _closedOfferIds.containsKey(parsed.offerId)) continue;
      final offset = parsed.serverNow.difference(now);
      final remaining = parsed.remainingFrom(now, offset);
      if (!kDemoMode && remaining <= Duration.zero) {
        _closed(parsed.offerId);
        OfferAlarm.cancelOffer(parsed.offerId);
        continue;
      }
      serverOffset = offset;
      validIncoming.add(parsed);
      validIds.add(parsed.offerId);
      if (_envelopes.length>=2048 && !_envelopes.containsKey(parsed.offerId)) {
        _envelopes.remove(_envelopes.keys.first);
      }
      _envelopes[parsed.offerId]={...?_envelopes[parsed.offerId],...raw};
    }

    if (complete) {
      for (final previous in _offerQueue) {
        if (!validIds.contains(previous.offerId) && previous.offerId != _actingOfferId) {
          _closed(previous.offerId);
          OfferAlarm.cancelOffer(previous.offerId);
        }
      }
    }
    // BUG-032: Remove all offers no longer open on server immediately (never leave stale offers open)
    if (complete && activeOffer != null &&
        !validIds.contains(activeOffer!.offerId) &&
        _actingOfferId != activeOffer!.offerId) {
      _closed(activeOffer!.offerId);
      OfferAlarm.cancelOffer(activeOffer!.offerId);
      activeOffer = null;
      commitmentWarning = null;
      _expiryTimer?.cancel();
    }

    if (!complete) {
      for (final previous in _offerQueue) {
        if (!validIds.contains(previous.offerId) && !_closedOfferIds.containsKey(previous.offerId) &&
            previous.remainingFrom(now,serverOffset)>Duration.zero) {
          validIncoming.add(previous);
        }
      }
      validIncoming.sort((left,right) => left.expiresAt.compareTo(right.expiresAt));
    }
    _offerQueue
      ..clear()
      ..addAll(validIncoming);

    if (_actingOfferId==null) _advanceQueue();
  }

  void _activateOffer(TypedNurseOffer offer) {
    final changed=activeOffer?.offerId!=offer.offerId;
    activeOffer=offer;
    if (changed) {
      error=null;
      muted=false;
      commitmentWarning=null;
      _commitmentGen++;
    }
    final remaining=offer.remainingFrom(DateTime.now(),serverOffset);
    if (remaining<=Duration.zero) {
      _expireOffer(offer.offerId);
      return;
    }
    _scheduleExpiryCheck(remaining);
    if (changed) {
      unawaited(_refreshCommitment(offer.offerId));
      unawaited(_showOfferAlarm(offer,remaining));
    }
    notifyListeners();
  }

  Future<void> _showOfferAlarm(TypedNurseOffer offer,Duration remaining) async {
    final envelope=_envelopes[offer.offerId];
    await OfferAlarm.show(AlarmData(
      offer.offerId,'طلب زيارة جديد في ${offer.area}',
      '${offer.serviceTitle} — حصتك ${offer.formattedNurseShare}',
      remaining.inSeconds.clamp(2,60),
      data:{
        'eventType':'offer.created','offerId':offer.offerId,'requestId':offer.requestId,
        'expiresAt':offer.expiresAt.toUtc().toIso8601String(),'recipientUserId':envelope?['recipientUserId'],
        'recipientRole':'NURSE','targetApp':'NURSE_APP','deepLink':'tamreedy://nurse/offers/${offer.offerId}',
        if (envelope?['eventId']!=null) 'eventId':envelope!['eventId'],
      },
    ));
  }

  Future<void> _refreshCommitment(String offerId) async {
    if (kDemoMode) return;
    final session = _sessionGen;
    final refresh = ++_commitmentGen;
    try {
      final value = await api.getMap('/v1/nurse/offers/$offerId/commitment');
      if (session != _sessionGen || refresh != _commitmentGen || activeOffer?.offerId != offerId) return;
      commitmentWarning = value;
      notifyListeners();
    } catch (_) {
      debugPrint('Offer commitment information could not be refreshed');
    }
  }

  void triggerDemoOffer() {
    final now = DateTime.now();
    activeOffer = TypedNurseOffer(
      offerId: 'demo-offer-1',
      requestId: 'demo-req-1',
      serviceTitle: 'حقنة عضلية وفحص ضغط',
      area: 'دمشق — المزة',
      distanceMeters: 1400,
      expectedMinutes: 30,
      priceAmount: 45000,
      nurseShare: 36000,
      waveNo: 1,
      serverNow: now,
      expiresAt: now.add(const Duration(seconds: 30)),
    );
    serverOffset = Duration.zero;
    error = null;
    _scheduleExpiryCheck(const Duration(seconds: 30));
    notifyListeners();
  }

  void _scheduleExpiryCheck(Duration remaining) {
    _expiryTimer?.cancel();
    final id=activeOffer?.offerId;
    final session=_sessionGen;
    if (id==null) return;
    _expiryTimer=Timer(remaining+const Duration(milliseconds:200),(){
      if (session!=_sessionGen || activeOffer?.offerId!=id) return;
      _expireOffer(id);
    });
  }

  void muteAlarm() {
    final id=activeOffer?.offerId;
    if (id==null) return;
    muted=true;
    unawaited(OfferAlarm.muteOffer(id));
    notifyListeners();
  }

  Future<bool> accept() async {
    final offer = activeOffer;
    if (offer == null || acting) return false;
    unawaited(OfferAlarm.muteOffer(offer.offerId));
    acting = true;
    final generation = _sessionGen;
    acceptedEstimate = null;
    _actingOfferId = offer.offerId;
    error = null;
    notifyListeners();

    try {
      if (kDemoMode) {
        await Future<void>.delayed(const Duration(milliseconds: 300));
        _closed(offer.offerId);
        _offerQueue.removeWhere((o) => o.offerId == offer.offerId);
        activeOffer = null;
        _expiryTimer?.cancel();
        onOfferAccepted(offer.requestId, 'demo-assign-1');
        return true;
      }

      final res = await api.post('/v1/nurse/offers/${offer.offerId}/accept', {});
      if (generation != _sessionGen) return false;
      if (const {'RELEASED', 'CANCELLED'}.contains(res['assignmentStatus'])) {
        _expireOffer(offer.offerId);
        unawaited(fetchOpenOffers());
        return false;
      }
      final estimate = res['commissionEstimate'];
      if (estimate is Map && estimate['estimatedNurseShare'] is String && estimate['currencyCode'] is String) {
        acceptedEstimate = formatMoney(estimate['estimatedNurseShare'],currency:estimate['currencyCode']);
      }
      final assignmentId = res['assignmentId']?.toString() ?? '';
      final requestId = res['requestId']?.toString() ?? offer.requestId;
      if (assignmentId.isEmpty) {
        throw StateError('MISSING_ASSIGNMENT_ID');
      }
      _closed(offer.offerId);
      _offerQueue.removeWhere((o) => o.offerId == offer.offerId);
      activeOffer = null;
      _expiryTimer?.cancel();
      for (final old in _offerQueue) {
        unawaited(OfferAlarm.muteOffer(old.offerId));
      }
      _offerQueue.clear();
      commitmentWarning=null;
      onOfferAccepted(requestId, assignmentId);
      return true;
    } catch (e) {
      if (generation != _sessionGen) return false;
      error = explainError(
        e,
        fallback: 'انتهت صلاحية العرض أو تم قبوله من ممرض آخر.',
      );
      final code = mapApiFailure(e).code;
      if (const {'OFFER_EXPIRED','REQUEST_ALREADY_ASSIGNED_OR_CLOSED','ASSIGNMENT_INACTIVE'}.contains(code)) {
        _closed(offer.offerId);
        _offerQueue.removeWhere((candidate) => candidate.offerId == offer.offerId);
        activeOffer = null;
        _expiryTimer?.cancel();
      }
      unawaited(fetchOpenOffers());
      return false;
    } finally {
      if (generation == _sessionGen) {
        _actingOfferId = null;
        acting = false;
        if ((activeOffer==null && _offerQueue.isNotEmpty) ||
            _closedOfferIds.containsKey(offer.offerId)) {
          _advanceQueue();
        }
        notifyListeners();
      }
    }
  }

  Future<bool> decline() async {
    final offer = activeOffer;
    if (offer == null || acting) return false;
    unawaited(OfferAlarm.muteOffer(offer.offerId));
    final generation = _sessionGen;
    acting = true;
    _actingOfferId = offer.offerId;
    error = null;
    notifyListeners();
    try {
      if (!kDemoMode && offer.offerId != 'demo-offer-1') {
        await api.post('/v1/nurse/offers/${offer.offerId}/decline', {});
      }
      if (generation != _sessionGen) return false;
      _closed(offer.offerId);
      _offerQueue.removeWhere((o) => o.offerId == offer.offerId);
      _actingOfferId = null;
      acting = false;
      _advanceQueue();
      return true;
    } catch (e) {
      if (generation != _sessionGen) return false;
      error = explainError(e, fallback: 'تعذر رفض العرض؛ تحقق من الاتصال.');
      final expired=_closedOfferIds.containsKey(offer.offerId);
      _actingOfferId = null;
      acting = false;
      if (expired) _advanceQueue();
      notifyListeners();
      return false;
    }
  }

  void clearOffer() {
    _expiryTimer?.cancel();
    activeOffer = null;
    commitmentWarning = null;
    notifyListeners();
  }

  @override
  void dispose() {
    _sessionGen++;
    _offersCancel?.cancel('disposed');
    _expiryTimer?.cancel();
    _sub.cancel();
    super.dispose();
  }
}
