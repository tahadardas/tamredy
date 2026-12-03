import { Body, Controller, Get, Header, Headers, HttpCode, Param, ParseUUIDPipe, Post, Request, UseGuards } from '@nestjs/common';
import { IsDateString, IsInt, IsString, Matches, MaxLength, Min } from 'class-validator';
import { AuthGuard, AuthRequest, requireRole } from '../auth/auth.guard.js';
import { RequestRecordService } from './request-record.service.js';
import { DispatchService } from '../dispatch/dispatch.service.js';

class CloseStalledRequestDto {
  @IsString() @MaxLength(500) reason!: string;
  @IsInt() @Min(1) expectedVersion!: number;
}
class CompleteDocumentedVisitDto extends CloseStalledRequestDto {
  @IsDateString({strict:true,strictSeparator:true})
  @Matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/)
  endedAtDamascus!: string;
}

@Controller('v1/admin/requests')
@UseGuards(AuthGuard)
export class RequestRecordController {
  constructor(private readonly records: RequestRecordService, private readonly dispatch: DispatchService) {}

  @Get(':id/visit-record')
  @Header('Cache-Control','private, no-store')
  get(@Request() req: AuthRequest, @Param('id',ParseUUIDPipe) request: string) {
    requireRole(req.user!, 'ADMIN');
    return this.records.get(req.user!.id,request);
  }

  @Post(':id/close-stalled')
  @HttpCode(200)
  closeStalled(@Request() req: AuthRequest, @Param('id',ParseUUIDPipe) request: string,
    @Body() dto: CloseStalledRequestDto, @Headers('idempotency-key') key?: string) {
    requireRole(req.user!, 'ADMIN');
    return this.records.closeStalled(req.user!.id, request, dto.reason, dto.expectedVersion, key ?? '');
  }

  @Post(':id/complete-documented-visit')
  @HttpCode(200)
  completeDocumentedVisit(@Request() req: AuthRequest, @Param('id',ParseUUIDPipe) request: string,
    @Body() dto: CompleteDocumentedVisitDto) {
    requireRole(req.user!, 'ADMIN');
    return this.dispatch.completeDocumentedVisit(req.user!.id,request,dto);
  }
}
