import { BadRequestException, Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, Query, Request, UseGuards } from '@nestjs/common';
import { IsIn, IsString, IsUUID, MaxLength } from 'class-validator';
import { AuthGuard, type AuthRequest, requireRole } from '../auth/auth.guard.js';
import { parsePage } from '../common/pagination.js';
import { BILLING_EXCEPTIONS_SCOPE, BillingExceptionsService } from '../pricing/billing-exceptions.service.js';

class ResolveBillingExceptionDto {
  @IsIn(['VERIFIED_DISTANCE','WAIVE']) action!: 'VERIFIED_DISTANCE' | 'WAIVE';
  @IsString() @MaxLength(500) reason!: string;
  @IsUUID() idempotencyKey!: string;
}

@Controller('v1/admin/finance/billing-exceptions')
@UseGuards(AuthGuard)
export class AdminBillingExceptionsController {
  constructor(private readonly exceptions: BillingExceptionsService) {}

  @Get()
  @Header('Cache-Control','private, no-store')
  list(@Request() r: AuthRequest, @Query('limit') limit?: string, @Query('cursor') cursor?: string) {
    requireRole(r.user!, 'ADMIN');
    let page;
    try {
      page = parsePage(limit,cursor,BILLING_EXCEPTIONS_SCOPE);
    } catch (error) {
      throw new BadRequestException({code:(error as Error).message});
    }
    return this.exceptions.list(r.user!.id,page);
  }

  @Post(':id/resolve')
  resolve(@Request() r: AuthRequest, @Param('id',ParseUUIDPipe) id: string, @Body() input: ResolveBillingExceptionDto) {
    requireRole(r.user!, 'ADMIN');
    return this.exceptions.resolve(r.user!.id,id,input.action,input.reason,input.idempotencyKey);
  }
}
