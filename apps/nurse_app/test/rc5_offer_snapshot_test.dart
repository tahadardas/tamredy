import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:tamreedy_core/tamreedy_core.dart';
import 'package:tamreedy_nurse_app/alarm.dart';
import 'package:tamreedy_nurse_app/features/offers/offer_store.dart';

Map<String, dynamic> offer(String id, Duration lifetime, {int share = 120}) {
  final now = DateTime.now().toUtc();
  return {
    'id': id,
    'request_id': 'request-$id',
    'title_ar': 'خدمة اصطناعية',
    'server_now': now.toIso8601String(),
    'expires_at': now.add(lifetime).toIso8601String(),
    'nurse_share': share,
    'recipientUserId': 'nurse-test',
  };
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('expired rows never replace the selected offer or its updated snapshot', () {
    OfferAlarm.disabledForTesting = true;
    final api = TamreedyApi();
    api.dio.interceptors.clear();
    api.dio.interceptors.add(InterceptorsWrapper(onRequest: (req, handler) {
      handler.resolve(Response(requestOptions: req, data: <String, dynamic>{}));
    }));
    final store = OfferStore(
      api: api, eventBus: RealtimeEventBus(), onOfferAccepted: (_, _) {},
    );
    addTearDown(store.dispose);
    store.ingestRawOffers([
      offer('A', const Duration(seconds: -1)),
      offer('B', const Duration(seconds: 20)),
    ]);
    expect(store.activeOffer?.offerId, 'B');
    final before = store.activeOffer!.expiresAt;
    store.ingestRawOffers([offer('B', const Duration(seconds: 40), share: 360)]);
    expect(store.activeOffer?.offerId, 'B');
    expect(store.activeOffer?.nurseShare, 360);
    expect(store.activeOffer!.expiresAt.isAfter(before), true);
    store.ingestRawOffers([], complete: false);
    expect(store.activeOffer?.offerId, 'B');
    store.ingestRawOffers([], complete: true);
    expect(store.activeOffer, isNull);
    store.ingestRawOffers([offer('B', const Duration(seconds: 40))]);
    expect(store.activeOffer, isNull);
  });

  test('one fetch is shared and an earlier session cannot update the queue', () async {
    final api = TamreedyApi();
    final firstPage = Completer<void>();
    final finish = Completer<void>();
    var reads = 0;
    api.dio.interceptors.clear();
    api.dio.interceptors.add(InterceptorsWrapper(onRequest: (req, handler) async {
      if (req.path.endsWith('/snapshot')) {
        reads++;
        if (reads == 1) {
          firstPage.complete();
          await finish.future;
        }
        handler.resolve(Response(requestOptions: req, data: {
          'complete': true, 'items': [offer('request-$reads', const Duration(seconds: 40))],
        }));
      } else {
        handler.resolve(Response(requestOptions: req, data: <String, dynamic>{}));
      }
    }));
    final store = OfferStore(api: api, eventBus: RealtimeEventBus(), onOfferAccepted: (_, _) {});
    addTearDown(store.dispose);
    final first = store.fetchOpenOffers();
    expect(identical(first, store.fetchOpenOffers()), true);
    await firstPage.future;
    store.resetForSessionChange();
    await store.fetchOpenOffers();
    expect(store.activeOffer?.offerId, 'request-2');
    finish.complete();
    await first;
    expect(store.activeOffer?.offerId, 'request-2');
    expect(reads, 2);
  });
}
