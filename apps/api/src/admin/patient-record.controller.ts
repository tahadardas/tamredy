import { Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, Query, Request, UseGuards } from '@nestjs/common';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { AuthGuard, type AuthRequest, requireRole } from '../auth/auth.guard.js';
import { PatientRecordService } from './patient-record.service.js';

class HealthAccessDto {
  @IsString() @MinLength(8) @MaxLength(300) purpose!: string;
  @IsOptional() @IsInt() @Min(1) @Max(10000) page?: number;
}

@Controller('v1/admin/patients') @UseGuards(AuthGuard)
export class PatientRecordController {
  constructor(private readonly records: PatientRecordService) {}

  @Get(':id') @Header('Cache-Control','private, no-store')
  summary(@Request() r: AuthRequest,@Param('id',ParseUUIDPipe) id: string) {
    requireRole(r.user!, 'ADMIN');
    return this.records.summary(r.user!.id,id);
  }

  @Get(':id/requests') @Header('Cache-Control','private, no-store')
  requests(@Request() r: AuthRequest,@Param('id',ParseUUIDPipe) id: string,
    @Query('before',new ParseUUIDPipe({optional:true})) before?: string) {
    requireRole(r.user!, 'ADMIN');
    return this.records.requests(r.user!.id,id,before);
  }

  @Post(':id/beneficiaries/:beneficiary/health-access') @Header('Cache-Control','private, no-store')
  health(@Request() r: AuthRequest,
    @Param('id',ParseUUIDPipe) id: string,@Param('beneficiary',ParseUUIDPipe) beneficiary: string,@Body() dto: HealthAccessDto) {
    requireRole(r.user!, 'ADMIN');
    return this.records.health(r.user!.id,id,beneficiary,dto.purpose,dto.page??1);
  }
}
