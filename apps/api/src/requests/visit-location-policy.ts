import { BadRequestException } from '@nestjs/common';
import type { CreateRequestDto } from '../common/dto.js';
import { haversineDistanceMeters } from '../live-location/live-location-read.service.js';

export const confirmedVisitLocationsEnabled = () => process.env.REQUIRE_CONFIRMED_VISIT_LOCATION === 'true';

export function verifyVisitLocation(dto: CreateRequestDto, mode: string, now = Date.now()): boolean {
  const fail = (code: string): never => { throw new BadRequestException({code}); };
  if (!confirmedVisitLocationsEnabled() && !dto.visitLocation) return false;
  const confirmation = dto.visitLocation;
  if (!confirmation) return fail('VISIT_LOCATION_CONFIRMATION_REQUIRED');
  if (confirmation.kind === 'ADDRESS') {
    if (dto.locationSource !== 'MANUAL_PIN' || (confirmation.landmark?.trim().length ?? 0)<3) {
      return fail('VISIT_ADDRESS_LANDMARK_REQUIRED');
    }
    if (mode !== 'INSTANT') return false;
  } else if (dto.locationSource !== 'GPS_CONFIRMED') {
    return fail('VISIT_LOCATION_CONFIRMATION_REQUIRED');
  }

  const sample = confirmation.phoneFix;
  const timestamp = Date.parse(sample?.capturedAt ?? '');
  if (!sample || !Number.isFinite(timestamp) || now-timestamp>120_000 || timestamp>now+30_000 ||
      !Number.isFinite(sample.accuracyMeters) || sample.accuracyMeters<0 || sample.accuracyMeters>100) {
    return fail('VISIT_GPS_REFRESH_REQUIRED');
  }
  const distance = haversineDistanceMeters(dto.latitude,dto.longitude,sample.latitude,sample.longitude);
  if (confirmation.kind === 'PHONE' && distance>1) return fail('VISIT_GPS_MISMATCH');
  if (confirmation.kind === 'ADDRESS' && distance>500 && confirmation.confirmedFarAddress !== true) {
    return fail('VISIT_ADDRESS_DISTANCE_CONFIRMATION_REQUIRED');
  }
  return mode === 'INSTANT';
}
