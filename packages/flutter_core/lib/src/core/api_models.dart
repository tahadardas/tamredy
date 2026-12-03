import 'package:dio/dio.dart';
import '../format.dart';

MoneyAmount? _moneyField(Object? raw, Object? currency) =>
    raw == null || currency is! String || currency.isEmpty ? null :
        MoneyAmount.parse(raw, currency, decimalPlaces: currency == 'SYP_NEW' ? 0 : 2);

int _moneyMajor(Object? raw) {
  if (raw == null) return 0;
  final money = MoneyAmount.parse(raw, '');
  return (money.amountMinor ~/ BigInt.from(10).pow(money.decimalPlaces)).toInt();
}

/// Explicit network & backend availability states (Phase 9, Section 50).
enum ConnectionHealth {
  online,
  offline,
  reconnecting,
  staleData,
  serverUnavailable,
}

/// Explicit startup initialization lifecycle (BUG-046).
enum SessionInitState {
  idle,
  loading,
  ready,
  partial,
  failed,
}

/// Server runtime capabilities exposed via `/v1/capabilities` (BUG-047).
class ServerCapabilities {
  final String? operationalCurrencyCode;
  final bool locationPostgresFallbackEnabled;
  final bool realtimeEnabled;
  final bool pushEnabled;
  final bool voiceEnabled;
  final bool chatAttachmentsEnabled;
  final bool scheduledVisitsEnabled;
  final bool openMarketplaceEnabled;
  final bool openDispatchEnabled;
  final bool liveLocationRedisEnabled;
  final bool guardianNightPolicyEnabled;
  final bool walletProviderEnabled;
  final bool ordersAccepting;
  final String? pausedMessage;

  const ServerCapabilities({
    this.operationalCurrencyCode,
    this.locationPostgresFallbackEnabled = false,
    this.realtimeEnabled = false,
    this.pushEnabled = false,
    this.voiceEnabled = false,
    this.chatAttachmentsEnabled = false,
    this.scheduledVisitsEnabled = false,
    this.openMarketplaceEnabled = false,
    this.openDispatchEnabled = false,
    this.liveLocationRedisEnabled = false,
    this.guardianNightPolicyEnabled = false,
    this.walletProviderEnabled = false,
    this.ordersAccepting = false,
    this.pausedMessage,
  });

  factory ServerCapabilities.fromJson(Map<String, dynamic> j) => ServerCapabilities(
    operationalCurrencyCode: j['operationalCurrencyCode']?.toString(),
    locationPostgresFallbackEnabled: j['locationPostgresFallbackEnabled'] == true,
    realtimeEnabled: j['realtimeEnabled'] == true,
    pushEnabled: j['pushEnabled'] == true,
    voiceEnabled: j['voiceEnabled'] == true,
    chatAttachmentsEnabled: j['chatAttachmentsEnabled'] == true,
    scheduledVisitsEnabled: j['scheduledVisitsEnabled'] == true,
    openMarketplaceEnabled: j['openMarketplaceEnabled'] == true,
    openDispatchEnabled: j['openDispatchEnabled'] == true,
    liveLocationRedisEnabled: j['liveLocationRedisEnabled'] == true,
    guardianNightPolicyEnabled: j['guardianNightPolicyEnabled'] == true,
    walletProviderEnabled: j['walletProviderEnabled'] == true,
    ordersAccepting: j['ordersAccepting'] == true,
    pausedMessage: j['pausedMessage']?.toString(),
  );
}

/// Categorized API failure reasons (Phase 1, Section 6).
enum ApiErrorKind {
  offline,
  timeout,
  serverUnavailable,
  internalError,
  sessionExpired,
  forbidden,
  conflict,
  notFound,
  validation,
  rateLimited,
  featureUnavailable,
  cancelled,
  unknown,
}

class ApiFailure implements Exception {
  final ApiErrorKind kind;
  final int? statusCode;
  final String? code;
  final String messageAr;
  final Object? raw;

  const ApiFailure({
    required this.kind,
    this.statusCode,
    this.code,
    required this.messageAr,
    this.raw,
  });

  @override
  String toString() => 'ApiFailure($kind, code=$code, status=$statusCode): $messageAr';
}

sealed class ApiResult<T> {
  const ApiResult();
  bool get isOk => this is ApiOk<T>;
  bool get isErr => this is ApiErr<T>;
  T? get dataOrNull => this is ApiOk<T> ? (this as ApiOk<T>).data : null;
  ApiFailure? get errorOrNull => this is ApiErr<T> ? (this as ApiErr<T>).failure : null;
}

final class ApiOk<T> extends ApiResult<T> {
  final T data;
  const ApiOk(this.data);
}

final class ApiErr<T> extends ApiResult<T> {
  final ApiFailure failure;
  const ApiErr(this.failure);
}

enum ApiRequestClass {
  health,
  read,
  mutation,
  upload,
}

class RequestTimeoutPolicy {
  final Duration connectTimeout;
  final Duration sendTimeout;
  final Duration receiveTimeout;

  const RequestTimeoutPolicy({
    required this.connectTimeout,
    required this.sendTimeout,
    required this.receiveTimeout,
  });

  static RequestTimeoutPolicy forClass(ApiRequestClass kind) {
    switch (kind) {
      case ApiRequestClass.health:
        return const RequestTimeoutPolicy(
          connectTimeout: Duration(seconds: 5),
          sendTimeout: Duration(seconds: 5),
          receiveTimeout: Duration(seconds: 5),
        );
      case ApiRequestClass.read:
        return const RequestTimeoutPolicy(
          connectTimeout: Duration(seconds: 12),
          sendTimeout: Duration(seconds: 10),
          receiveTimeout: Duration(seconds: 15),
        );
      case ApiRequestClass.mutation:
        return const RequestTimeoutPolicy(
          connectTimeout: Duration(seconds: 12),
          sendTimeout: Duration(seconds: 15),
          receiveTimeout: Duration(seconds: 22),
        );
      case ApiRequestClass.upload:
        return const RequestTimeoutPolicy(
          connectTimeout: Duration(seconds: 15),
          sendTimeout: Duration(seconds: 90),
          receiveTimeout: Duration(seconds: 60),
        );
    }
  }

  Options toOptions({Options? base}) {
    final opts = base ?? Options();
    return opts.copyWith(
      sendTimeout: opts.sendTimeout ?? sendTimeout,
      receiveTimeout: opts.receiveTimeout ?? receiveTimeout,
    );
  }
}

class TypedCategory {
  final String id;
  final String code;
  final String titleAr;
  final String? descriptionAr;
  final String? icon;
  final int sortOrder;

  const TypedCategory({
    required this.id,
    required this.code,
    required this.titleAr,
    this.descriptionAr,
    this.icon,
    this.sortOrder = 0,
  });

  factory TypedCategory.fromJson(Map<String, dynamic> j) => TypedCategory(
    id: '${j['id'] ?? ''}',
    code: '${j['code'] ?? ''}',
    titleAr: '${j['title_ar'] ?? j['titleAr'] ?? ''}',
    descriptionAr: j['description_ar']?.toString(),
    icon: j['icon']?.toString(),
    sortOrder: (num.tryParse('${j['sort_order'] ?? 0}') ?? 0).toInt(),
  );
}

class TypedBeneficiary {
  final String id;
  final String displayName;
  final String relationship;
  final String? gender;
  final String? dateOfBirth;
  final String? emergencyContactPhone;

  const TypedBeneficiary({
    required this.id,
    required this.displayName,
    this.relationship = 'SELF',
    this.gender,
    this.dateOfBirth,
    this.emergencyContactPhone,
  });

  factory TypedBeneficiary.fromJson(Map<String, dynamic> j) => TypedBeneficiary(
    id: '${j['id'] ?? ''}',
    displayName: '${j['display_name'] ?? j['displayName'] ?? ''}',
    relationship: '${j['relationship'] ?? 'SELF'}',
    gender: j['gender']?.toString(),
    dateOfBirth: j['date_of_birth']?.toString(),
    emergencyContactPhone: j['emergency_contact_phone']?.toString(),
  );
}

class TypedCareRequestItem {
  final String id;
  final String serviceId;
  final String titleAr;
  final int quantity;
  final int performedQuantity;
  final int unitPrice;
  final int expectedMinutes;
  final int? actualMinutes;
  final String itemStatus;
  final bool requiresPrescription;
  final String? completionNote;
  final String? statusReason;

  const TypedCareRequestItem({
    required this.id,
    required this.serviceId,
    required this.titleAr,
    required this.quantity,
    this.performedQuantity = 0,
    this.unitPrice = 0,
    this.expectedMinutes = 30,
    this.actualMinutes,
    this.itemStatus = 'PENDING',
    this.requiresPrescription = false,
    this.completionNote,
    this.statusReason,
  });

  factory TypedCareRequestItem.fromJson(Map<String, dynamic> j) => TypedCareRequestItem(
    id: '${j['id'] ?? ''}',
    serviceId: '${j['service_id'] ?? j['serviceId'] ?? ''}',
    titleAr: '${j['title_ar'] ?? j['titleAr'] ?? j['service_title'] ?? ''}',
    quantity: (num.tryParse('${j['quantity'] ?? 1}') ?? 1).toInt(),
    performedQuantity: (num.tryParse('${j['performed_quantity'] ?? 0}') ?? 0).toInt(),
    unitPrice: _moneyMajor(j['unit_price'] ?? j['unitPrice']),
    expectedMinutes: (num.tryParse('${j['expected_minutes'] ?? j['expectedMinutes'] ?? 30}') ?? 30).toInt(),
    actualMinutes: j['actual_minutes'] != null ? (num.tryParse('${j['actual_minutes']}') ?? 0).toInt() : null,
    itemStatus: '${j['item_status'] ?? j['status'] ?? 'PENDING'}',
    requiresPrescription: j['requires_prescription'] == true,
    completionNote: j['completion_note']?.toString(),
    statusReason: j['status_reason']?.toString(),
  );
}

class TypedCareRequest {
  final String id;
  final String status;
  final int version;
  final int priceAmount;
  final MoneyAmount? exactPriceAmount, exactAmountDue, exactTipAmount;
  String get formattedTotal => (exactAmountDue ?? exactPriceAmount)?.formatted ??
      (currencyCode.isEmpty ? '—' : formatMoney(amountDue ?? priceAmount,currency:currencyCode));
  final String currencyCode;
  final String bookingMode;
  final String? marketplaceStatus;
  final String? clinicalApprovalStatus;
  final String? paymentStatus;
  final String? visitOutcome;
  final String? visitOutcomeReason;
  final int? amountDue;
  final int tipAmount;
  final String serviceTitle;
  final String beneficiaryName;
  final String? addressText;
  final String? assignedNurseId;
  final String? assignmentId;
  final String? nurseName;
  final int activeProposalsCount;
  final DateTime? createdAt;
  final DateTime? scheduledAt;
  final DateTime? openExpiresAt;
  final DateTime? searchExpiresAt;
  final double? patientLat;
  final double? patientLng;
  final double? nurseLat;
  final bool hasLocationSnapshot;
  final double? nurseLng;
  final List<TypedCareRequestItem> items;
  final List<String> allowedActions;
  final bool hasFullDetail;
  final bool departureReviewRequired;

  const TypedCareRequest({
    required this.id,
    required this.status,
    this.version = 1,
    this.priceAmount = 0,
    this.exactPriceAmount, this.exactAmountDue, this.exactTipAmount,
    this.currencyCode = 'SYP_NEW',
    this.bookingMode = 'INSTANT',
    this.marketplaceStatus,
    this.clinicalApprovalStatus,
    this.paymentStatus,
    this.visitOutcome,
    this.visitOutcomeReason,
    this.amountDue,
    this.tipAmount = 0,
    this.serviceTitle = '',
    this.beneficiaryName = '',
    this.addressText,
    this.assignedNurseId,
    this.assignmentId,
    this.nurseName,
    this.activeProposalsCount = 0,
    this.createdAt,
    this.scheduledAt,
    this.openExpiresAt,
    this.searchExpiresAt,
    this.patientLat,
    this.patientLng,
    this.nurseLat,
    this.hasLocationSnapshot = false,
    this.nurseLng,
    this.items = const [],
    this.allowedActions = const [],
    this.hasFullDetail = false,
    this.departureReviewRequired = false,
  });

  bool get isTerminal => const {'COMPLETED', 'CANCELLED', 'EXPIRED'}.contains(status);

  bool get isActive => const {
    'SCHEDULED',
    'OFFERING',
    'OPEN_FOR_PROPOSALS',
    'AWAITING_RECOVERY_CHOICE',
    'ASSIGNED',
    'EN_ROUTE',
    'ARRIVED',
    'IN_SERVICE',
    'ESCALATED',
  }.contains(status);

  bool get hasAssignedNurse => const {
    'ASSIGNED',
    'EN_ROUTE',
    'ARRIVED',
    'IN_SERVICE',
  }.contains(status);

  bool get isUnpaid =>
      status == 'COMPLETED' && (paymentStatus == 'DUE' || paymentStatus == 'PARTIAL');

  bool get isUnfulfilled => status == 'UNFULFILLED' || status == 'AWAITING_RECOVERY_CHOICE';

  /// Merges [incoming] without letting stale versions or summary rows overwrite richer details.
  TypedCareRequest mergePreferRicher(TypedCareRequest incoming) {
    if (incoming.version < version) return this;
    if (incoming.version == version && isTerminal && !incoming.isTerminal) return this;
    final incomingWinsDetail = incoming.hasFullDetail || !hasFullDetail;
    return TypedCareRequest(
      id: incoming.id.isNotEmpty ? incoming.id : id,
      status: incoming.status.isNotEmpty ? incoming.status : status,
      version: incoming.version,
      exactPriceAmount: incoming.exactPriceAmount ?? exactPriceAmount,
      exactAmountDue: incoming.exactAmountDue ?? exactAmountDue,
      exactTipAmount: incoming.exactTipAmount ?? exactTipAmount,
      priceAmount: incoming.priceAmount != 0 ? incoming.priceAmount : priceAmount,
      currencyCode: incoming.currencyCode.isNotEmpty ? incoming.currencyCode : currencyCode,
      bookingMode: incoming.bookingMode.isNotEmpty ? incoming.bookingMode : bookingMode,
      marketplaceStatus: incoming.marketplaceStatus ?? marketplaceStatus,
      clinicalApprovalStatus: incoming.clinicalApprovalStatus ?? clinicalApprovalStatus,
      paymentStatus: incoming.paymentStatus ?? paymentStatus,
      visitOutcome: incoming.visitOutcome ?? visitOutcome,
      visitOutcomeReason: incoming.visitOutcomeReason ?? visitOutcomeReason,
      amountDue: incoming.amountDue ?? amountDue,
      tipAmount: incoming.tipAmount != 0 ? incoming.tipAmount : tipAmount,
      serviceTitle: incoming.serviceTitle.isNotEmpty ? incoming.serviceTitle : serviceTitle,
      beneficiaryName: incoming.beneficiaryName.isNotEmpty ? incoming.beneficiaryName : beneficiaryName,
      addressText: incoming.addressText ?? addressText,
      assignedNurseId: incoming.assignedNurseId ?? assignedNurseId,
      assignmentId: incoming.assignmentId ?? assignmentId,
      nurseName: incoming.nurseName ?? nurseName,
      activeProposalsCount: incoming.activeProposalsCount > 0 ? incoming.activeProposalsCount : activeProposalsCount,
      createdAt: incoming.createdAt ?? createdAt,
      scheduledAt: incoming.scheduledAt ?? scheduledAt,
      openExpiresAt: incoming.openExpiresAt ?? openExpiresAt,
      searchExpiresAt: incoming.searchExpiresAt ?? searchExpiresAt,
      patientLat: incoming.patientLat ?? patientLat,
      patientLng: incoming.patientLng ?? patientLng,
      nurseLat: incoming.status != 'EN_ROUTE' && incoming.status.isNotEmpty
          ? null : incoming.hasLocationSnapshot ? incoming.nurseLat : nurseLat,
      nurseLng: incoming.status != 'EN_ROUTE' && incoming.status.isNotEmpty
          ? null : incoming.hasLocationSnapshot ? incoming.nurseLng : nurseLng,
      hasLocationSnapshot: incoming.hasLocationSnapshot || hasLocationSnapshot,
      items: (incoming.items.isNotEmpty && incomingWinsDetail)
          ? incoming.items
          : (items.isNotEmpty ? items : incoming.items),
      allowedActions: incoming.allowedActions.isNotEmpty ? incoming.allowedActions : allowedActions,
      hasFullDetail: hasFullDetail || incoming.hasFullDetail,
      departureReviewRequired: incomingWinsDetail ? incoming.departureReviewRequired : departureReviewRequired,
    );
  }

  factory TypedCareRequest.fromJson(Map<String, dynamic> j, {bool fullDetail = false}) {
    final parsedItems = j['items'] is List
        ? [
            for (final item in (j['items'] as List))
              if (item is Map) TypedCareRequestItem.fromJson(Map<String, dynamic>.from(item)),
          ]
        : const <TypedCareRequestItem>[];
    final hasRichFields = fullDetail ||
        j['address_text'] != null ||
        parsedItems.isNotEmpty ||
        j['assignment_id'] != null;
    return TypedCareRequest(
      id: '${j['id'] ?? j['request_id'] ?? ''}',
      status: '${j['status'] ?? j['request_status'] ?? ''}',
      version: (num.tryParse('${j['version'] ?? 1}') ?? 1).toInt(),
      priceAmount: _moneyMajor(j['price_amount']),
      exactPriceAmount: _moneyField(j['price_amount'],j['currency_code']),
      exactAmountDue: _moneyField(j['amount_due'],j['currency_code']),
      exactTipAmount: _moneyField(j['tip_amount'],j['currency_code']),
      currencyCode: '${j['currency_code'] ?? ''}',
      bookingMode: '${j['booking_mode'] ?? 'INSTANT'}',
      marketplaceStatus: j['marketplace_status']?.toString(),
      clinicalApprovalStatus: j['clinical_approval_status']?.toString(),
      paymentStatus: j['payment_status']?.toString(),
      visitOutcome: (j['visit_outcome'] ?? j['visitOutcome'])?.toString(),
      visitOutcomeReason: (j['visit_outcome_reason'] ?? j['visitOutcomeReason'])?.toString(),
      amountDue: j['amount_due'] != null ? _moneyMajor(j['amount_due']) : null,
      tipAmount: _moneyMajor(j['tip_amount']),
      serviceTitle: '${j['service_title'] ?? ''}',
      beneficiaryName: '${j['beneficiary_name'] ?? ''}',
      addressText: j['address_text']?.toString(),
      assignedNurseId: (j['assigned_nurse_id'] ?? j['nurse_id'])?.toString(),
      assignmentId: j['assignment_id']?.toString(),
      nurseName: j['nurse_name']?.toString(),
      activeProposalsCount: (num.tryParse('${j['active_proposals_count'] ?? 0}') ?? 0).toInt(),
      createdAt: DateTime.tryParse('${j['created_at'] ?? ''}'),
      scheduledAt: DateTime.tryParse('${j['scheduled_at'] ?? ''}'),
      openExpiresAt: DateTime.tryParse('${j['open_expires_at'] ?? ''}'),
      searchExpiresAt: DateTime.tryParse('${j['search_expires_at'] ?? ''}'),
      patientLat: double.tryParse('${j['patient_lat'] ?? ''}'),
      patientLng: double.tryParse('${j['patient_lng'] ?? ''}'),
      hasLocationSnapshot: j.containsKey('locationFreshness') || j.containsKey('location_freshness'),
      nurseLat: double.tryParse('${j['nurse_lat'] ?? ''}'),
      nurseLng: double.tryParse('${j['nurse_lng'] ?? ''}'),
      items: parsedItems,
      allowedActions: j['allowedActions'] is List
          ? (j['allowedActions'] as List).map((e) => e.toString()).toList()
          : const [],
      hasFullDetail: hasRichFields,
      departureReviewRequired: j['departure_review_required'] == true,
    );
  }
}

/// BUG-001: Strongly-typed nurse assignment recovery snapshot separating
/// `assignmentStatus` (ACTIVE/RESERVED/RELEASED) from `requestStatus` (visit phase).
class TypedAssignmentSnapshot {
  final String assignmentId;
  final String assignmentStatus;
  final String requestId;
  final String requestStatus;
  final int version;
  final bool departureWindowOpen;
  final bool exactLocationAuthorized;
  final String? visitOutcome;
  final String? visitOutcomeReason;
  final List<String> allowedActions;
  final String? serviceTitle;
  final String? beneficiaryName;
  final String? patientName;
  final String? addressText;
  final String? bookingMode;
  final double? patientLat;
  final double? patientLng;
  final DateTime? scheduledAt;
  final List<Map<String, dynamic>>? items;

  const TypedAssignmentSnapshot({
    required this.assignmentId,
    required this.assignmentStatus,
    required this.requestId,
    required this.requestStatus,
    this.version = 1,
    this.departureWindowOpen = false,
    this.exactLocationAuthorized = false,
    this.visitOutcome,
    this.visitOutcomeReason,
    this.allowedActions = const [],
    this.serviceTitle,
    this.beneficiaryName,
    this.patientName,
    this.addressText,
    this.bookingMode,
    this.patientLat,
    this.patientLng,
    this.scheduledAt,
    this.items,
  });

  factory TypedAssignmentSnapshot.fromJson(Map<String, dynamic> j) => TypedAssignmentSnapshot(
    assignmentId: '${j['assignment_id'] ?? j['id'] ?? ''}',
    assignmentStatus: '${j['assignment_status'] ?? ''}',
    requestId: '${j['request_id'] ?? j['requestId'] ?? ''}',
    requestStatus: '${j['request_status'] ?? j['status'] ?? ''}',
    version: (num.tryParse('${j['version'] ?? 1}') ?? 1).toInt(),
    departureWindowOpen: j['departure_window_open'] == true,
    exactLocationAuthorized: (j['exact_location_authorized'] ?? j['exactLocationAuthorized']) == true,
    visitOutcome: (j['visit_outcome'] ?? j['visitOutcome'])?.toString(),
    visitOutcomeReason: (j['visit_outcome_reason'] ?? j['visitOutcomeReason'])?.toString(),
    allowedActions: j['allowedActions'] is List
        ? (j['allowedActions'] as List).map((e) => e.toString()).toList()
        : const [],
    serviceTitle: j['service_title']?.toString(),
    beneficiaryName: j['beneficiary_name']?.toString(),
    patientName: j['patient_name']?.toString(),
    addressText: j['address_text']?.toString(),
    bookingMode: j['booking_mode']?.toString(),
    patientLat: double.tryParse('${j['patient_lat'] ?? j['latitude'] ?? ''}'),
    patientLng: double.tryParse('${j['patient_lng'] ?? j['longitude'] ?? ''}'),
    scheduledAt: DateTime.tryParse('${j['scheduled_at'] ?? ''}'),
    items: j['items'] is List
        ? (j['items'] as List).whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList()
        : null,
  );
}

/// BUG-003: Typed unpaid invoice record returned by nurse recovery without conflating
/// with an in-progress field visit.
class TypedUnpaidInvoice {
  final String requestId;
  final String assignmentId;
  final String invoiceId;
  final String status;
  final int remaining;
  final MoneyAmount? exactRemaining;
  String get formattedRemaining => exactRemaining?.formatted ??
      (currencyCode.isEmpty ? '—' : formatMoney(remaining,currency:currencyCode));
  final String currencyCode;
  final String? serviceTitle;
  final String? beneficiaryName;

  const TypedUnpaidInvoice({
    required this.requestId,
    required this.assignmentId,
    required this.invoiceId,
    required this.status,
    required this.remaining,
    this.exactRemaining,
    this.currencyCode = 'SYP_NEW',
    this.serviceTitle,
    this.beneficiaryName,
  });

  factory TypedUnpaidInvoice.fromJson(Map<String, dynamic> j) => TypedUnpaidInvoice(
    requestId: '${j['request_id'] ?? j['requestId'] ?? ''}',
    assignmentId: '${j['assignment_id'] ?? j['assignmentId'] ?? ''}',
    invoiceId: '${j['invoice_id'] ?? j['invoiceId'] ?? j['id'] ?? ''}',
    status: '${j['status'] ?? 'ISSUED'}',
    remaining: _moneyMajor(j['remaining']),
    exactRemaining: _moneyField(j['remaining'],j['currency_code']),
    currencyCode: '${j['currency_code'] ?? ''}',
    serviceTitle: j['service_title']?.toString(),
    beneficiaryName: j['beneficiary_name']?.toString(),
  );
}

class TypedNurseOffer {
  final String offerId;
  final String requestId;
  final String serviceTitle;
  final String area;
  final int? distanceMeters;
  final int expectedMinutes;
  final int priceAmount;
  final int nurseShare;
  final String currencyCode;
  final MoneyAmount? exactNurseShare;
  String get formattedNurseShare => exactNurseShare?.formatted ??
      (currencyCode.isEmpty || nurseShare < 0 ? '—' : formatMoney(nurseShare,currency:currencyCode));
  final int serviceCount;
  final int totalQuantity;
  final List<Map<String, dynamic>> serviceItems;
  final int? baseCommissionBps;
  final int? appliedCommissionBps;
  final MoneyAmount? estimatedCommission;
  final String? commissionPolicyVersion;
  final int waveNo;
  final DateTime expiresAt;
  final DateTime serverNow;

  const TypedNurseOffer({
    required this.offerId,
    required this.requestId,
    required this.serviceTitle,
    required this.area,
    required this.distanceMeters,
    required this.expectedMinutes,
    required this.priceAmount,
    required this.nurseShare,
    this.currencyCode = 'SYP_NEW',
    this.exactNurseShare,
    this.serviceCount = 1,
    this.totalQuantity = 1,
    this.serviceItems = const [],
    this.baseCommissionBps,
    this.appliedCommissionBps,
    this.estimatedCommission,
    this.commissionPolicyVersion,
    this.waveNo = 1,
    required this.expiresAt,
    required this.serverNow,
  });

  double? get distanceKm => distanceMeters==null?null:distanceMeters!/1000.0;

  Duration remainingFrom(DateTime localNow, Duration serverOffset) {
    final adjustedNow = localNow.add(serverOffset);
    final diff = expiresAt.difference(adjustedNow);
    return diff.isNegative ? Duration.zero : diff;
  }

  factory TypedNurseOffer.fromJson(Map<String, dynamic> j) {
    final serverNow = DateTime.tryParse('${j['server_now'] ?? ''}') ?? DateTime.now();
    final expiresAt = DateTime.tryParse('${j['expires_at'] ?? ''}') ??
        serverNow.add(const Duration(seconds: 30));
    final price = _moneyMajor(j['price_amount']);
    final share = j['estimatedNurseShare'] ?? j['nurse_share'];
    final currency = j['currencyCode'] ?? j['currency_code'];
    final items = j['serviceItems'];
    return TypedNurseOffer(
      offerId: '${j['id'] ?? j['offerId'] ?? ''}',
      requestId: '${j['request_id'] ?? j['requestId'] ?? ''}',
      serviceTitle: '${j['title_ar'] ?? j['service_title'] ?? 'طلب تمريض'}',
      area: '${j['area'] ?? j['approximate_area'] ?? 'ضمن نطاق الخدمة'}',
      distanceMeters: num.tryParse('${j['distanceMeters'] ?? j['distance_m'] ?? ''}')?.round(),
      expectedMinutes: int.tryParse('${j['totalExpectedMinutes'] ?? j['expected_minutes']}') ?? 30,
      priceAmount: price,
      nurseShare: share == null ? -1 : _moneyMajor(share),
      currencyCode: '${currency ?? ''}',
      exactNurseShare: _moneyField(share,currency),
      serviceCount: int.tryParse('${j['serviceCount']}') ?? 1,
      totalQuantity: int.tryParse('${j['totalQuantity']}') ?? 1,
      serviceItems: items is List ? items.whereType<Map>()
          .map((item) => Map<String,dynamic>.from(item)).toList(growable: false) : const [],
      baseCommissionBps: int.tryParse('${j['baseCommissionBps']}'),
      appliedCommissionBps: int.tryParse('${j['appliedCommissionBps']}'),
      estimatedCommission: _moneyField(j['estimatedCommission'],currency),
      commissionPolicyVersion: j['commissionPolicyVersion']?.toString(),
      waveNo: (num.tryParse('${j['wave_no'] ?? 1}') ?? 1).toInt(),
      expiresAt: expiresAt,
      serverNow: serverNow,
    );
  }
}

class TypedProposal {
  final String id;
  final String status;
  final String nurseId;
  final String nurseUserId;
  final String nurseName;
  final double nurseRating;
  final int completedOrdersCount;
  final String? licenseTail;
  final DateTime proposedArrivalAt;
  final int estimatedServiceMinutes;
  final String? note;
  final DateTime expiresAt;
  final int proposalVersion;

  const TypedProposal({
    required this.id,
    required this.status,
    required this.nurseId,
    required this.nurseUserId,
    required this.nurseName,
    required this.nurseRating,
    required this.completedOrdersCount,
    this.licenseTail,
    required this.proposedArrivalAt,
    required this.estimatedServiceMinutes,
    this.note,
    required this.expiresAt,
    this.proposalVersion = 1,
  });

  factory TypedProposal.fromJson(Map<String, dynamic> j) => TypedProposal(
    id: '${j['id'] ?? ''}',
    status: '${j['status'] ?? 'PENDING'}',
    nurseId: '${j['nurse_id'] ?? ''}',
    nurseUserId: '${j['nurse_user_id'] ?? ''}',
    nurseName: '${j['nurse_name'] ?? 'ممرض معتمد'}',
    nurseRating: double.tryParse('${j['nurse_rating'] ?? 5.0}') ?? 5.0,
    completedOrdersCount: (num.tryParse('${j['completed_orders_count'] ?? 0}') ?? 0).toInt(),
    licenseTail: j['license_tail']?.toString(),
    proposedArrivalAt: DateTime.tryParse('${j['proposed_arrival_at'] ?? ''}') ?? DateTime.now(),
    estimatedServiceMinutes: (num.tryParse('${j['estimated_service_minutes'] ?? 30}') ?? 30).toInt(),
    note: j['note']?.toString(),
    expiresAt: DateTime.tryParse('${j['expires_at'] ?? ''}') ?? DateTime.now(),
    proposalVersion: (num.tryParse('${j['proposal_version'] ?? 1}') ?? 1).toInt(),
  );
}
