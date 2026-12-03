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
          'snapshotId': 'snapshot-$reads', 'hasMore': false, 'complete': true, 'items': [offer('request-$reads', const Duration(seconds: 40))],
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

  test('all three pages share one snapshot and only a complete snapshot prunes',() async {
    final api=TamreedyApi();
    api.dio.interceptors.clear();
    final requests=<Uri>[];
    var empty=false;
    api.dio.interceptors.add(InterceptorsWrapper(onRequest:(req,handler){
      final uri=req.uri;
      if (!uri.path.endsWith('/snapshot')) {
        handler.resolve(Response(requestOptions:req,data:<String,dynamic>{}));
        return;
      }
      requests.add(uri);
      final after=int.tryParse(uri.queryParameters['after']??'0')??0;
      final end=empty?0:(after+20<45?after+20:45);
      handler.resolve(Response(requestOptions:req,data:{
        'snapshotId':'stable','items':[
          for (var i=after;i<end;i++) offer('offer-$i',Duration(seconds:20+i)),
        ],
        'complete':end==0||end==45,'hasMore':end!=0&&end<45,
        'nextCursor':end!=0&&end<45?'$end':null,
      }));
    }));
    final bus=RealtimeEventBus();
    final store=OfferStore(api:api,eventBus:bus,onOfferAccepted:(_, _){});
    addTearDown(store.dispose);
    await store.fetchOpenOffers();
    expect(store.activeOffer?.offerId,'offer-0');
    expect(requests.map((uri)=>uri.queryParameters['after']),[null,'20','40']);
    expect(requests.skip(1).every((uri)=>uri.queryParameters['snapshotId']=='stable'),isTrue);
    empty=true;
    await store.fetchOpenOffers();
    expect(store.activeOffer,isNull);
  });

  testWidgets('a changed snapshot retries later in the same available session', (tester) async {
    final api=_RetryOfferApi();
    final bus=RealtimeEventBus();
    var available=true;
    final store=OfferStore(api:api,eventBus:bus,canPresentOffers:()=>available,onOfferAccepted:(_, _){});
    try {
      unawaited(store.fetchOpenOffers());
      await tester.pump();
      await tester.pump(const Duration(milliseconds:150));
      await tester.pump(const Duration(milliseconds:300));
      expect(api.calls,3);
      expect(store.refreshError,isNotNull);
      await tester.pump(const Duration(seconds:3));
      expect(api.calls,4);
      expect(store.refreshError,isNull);

      api.remainingFailures=3;
      unawaited(store.fetchOpenOffers());
      await tester.pump();
      await tester.pump(const Duration(milliseconds:150));
      await tester.pump(const Duration(milliseconds:300));
      expect(api.calls,7);
      available=false;
      store.availabilityChanged();
      await tester.pump(const Duration(seconds:4));
      expect(api.calls,7);
    } finally {
      store.dispose();
      bus.dispose();
    }
  });

  testWidgets('rate limit defers all callers until Retry-After and session reset cancels it', (tester) async {
    final api=_RetryOfferApi()..rateLimited=true;
    final bus=RealtimeEventBus();
    final store=OfferStore(api:api,eventBus:bus,onOfferAccepted:(_, _){});
    try {
      await store.fetchOpenOffers();
      api.rateLimited=false;
      api.remainingFailures=0;
      await tester.pump(const Duration(seconds:3));
      await store.fetchOpenOffers();
      expect(api.calls,1);
      await tester.pump(const Duration(seconds:3));
      expect(api.calls,2);
      api.rateLimited=true;
      await store.fetchOpenOffers();
      expect(api.calls,3);
      store.resetForSessionChange();
      await tester.pump(const Duration(seconds:7));
      expect(api.calls,3);
    } finally {
      store.dispose();
      bus.dispose();
    }
  });

}

class _RetryOfferApi extends TamreedyApi {
  int calls=0;
  int remainingFailures=3;
  bool rateLimited=false;

  @override
  Future<Map<String,dynamic>> getMap(String path,{CancelToken? cancelToken}) async {
    calls++;
    if (rateLimited) {
      final options=RequestOptions(path:path);
      throw DioException.badResponse(statusCode:429,requestOptions:options,
        response:Response(requestOptions:options,statusCode:429,headers:Headers.fromMap({'retry-after':['6']})));
    }
    if (remainingFailures>0) {
      remainingFailures--;
      throw const ApiFailure(kind:ApiErrorKind.conflict,code:'OFFER_SNAPSHOT_CHANGED',messageAr:'تغيّر العرض');
    }
    return {'snapshotId':'stable','items':[],'hasMore':false,'complete':true};
  }
}
