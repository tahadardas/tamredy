import { ArrayMaxSize, IsArray, IsBoolean, IsISO8601, Matches, IsIn, IsInt, IsLatitude, IsLongitude, IsNumber, IsOptional, IsString, IsUUID, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

export class LocationDto {
  @IsLatitude() latitude!: number;
  @IsLongitude() longitude!: number;
  @IsNumber() @Min(0) @Max(1000) accuracyMeters!: number;
}

export class RequestItemInputDto {
  @IsUUID() serviceId!: string;
  @IsOptional() @IsInt() @Min(1) @Max(10) quantity?: number;
}

class VisitPhoneFixDto extends LocationDto {
  @IsISO8601({strict:true}) @Matches(/(?:Z|[+-]\d{2}:\d{2})$/i) capturedAt!: string;
}

class VisitLocationConfirmationDto {
  @IsIn(['PHONE','ADDRESS']) kind!: 'PHONE'|'ADDRESS';
  @IsOptional() @IsString() @MaxLength(300) landmark?: string;
  @IsOptional() @IsBoolean() confirmedFarAddress?: boolean;
  @IsOptional() @ValidateNested() @Type(() => VisitPhoneFixDto) phoneFix?: VisitPhoneFixDto;
}

export class CreateRequestDto extends LocationDto {
  @IsOptional() @IsISO8601({ strict: true }) @Matches(/(?:Z|[+-]\d{2}:\d{2})$/i) scheduledAt?: string;
  @IsOptional() @IsIn(['INSTANT', 'OPEN', 'SCHEDULED']) bookingMode?: 'INSTANT' | 'OPEN' | 'SCHEDULED';
  @IsOptional() @IsISO8601({ strict: true }) latestAcceptableArrivalAt?: string;
  @IsOptional() @IsNumber() @Min(15) @Max(1440) openDurationMinutes?: number;
  @IsUUID() beneficiaryId!: string;
  @IsOptional() @IsUUID() serviceId?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(10) @IsUUID('4', { each: true }) serviceIds?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(10) @ValidateNested({ each: true }) @Type(() => RequestItemInputDto) items?: RequestItemInputDto[];
  @IsIn(['GPS_CONFIRMED','MANUAL_PIN']) locationSource!: string;
  @IsOptional() @ValidateNested() @Type(() => VisitLocationConfirmationDto) visitLocation?: VisitLocationConfirmationDto;
  @IsString() @MaxLength(400) addressText!: string;
  @IsBoolean() nonEmergencyConfirmed!: boolean;
  @IsOptional() @IsBoolean() prescriptionConfirmed?: boolean;
  @IsOptional() @IsString() @MaxLength(40) promoCode?: string;
}
export class AvailabilityDto {
  @IsIn(['AVAILABLE','OFFLINE','PAUSED']) availability!: 'AVAILABLE'|'OFFLINE'|'PAUSED';
}
export class ReviewDto {
  @IsNumber() @Min(1) @Max(5) stars!: number;
  @IsOptional() @IsString() @MaxLength(1200) comment?: string;
  @IsOptional() @IsNumber() @Min(1) @Max(5) punctualityStars?: number;
  @IsOptional() @IsNumber() @Min(1) @Max(5) conductStars?: number;
  @IsOptional() @IsNumber() @Min(1) @Max(5) clinicalStars?: number;
  @IsOptional() @IsNumber() @Min(1) @Max(5) hygieneStars?: number;
  @IsOptional() @IsNumber() @Min(1) @Max(5) overallStars?: number;
}
export class NurseReportDto {
  @IsIn(['NORMAL','ADDRESS_INCORRECT','NO_SHOW','SAFETY_CONCERN','PAYMENT_DISPUTE']) category!: string;
  @IsOptional() @IsString() @MaxLength(1200) note?: string;
  /** The nurse rates the patient too (1-5). */
  @IsOptional() @IsNumber() @Min(1) @Max(5) stars?: number;
}
