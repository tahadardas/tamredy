import { Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, Query, Request, UseGuards } from '@nestjs/common';
import { IsString, IsUUID, MaxLength } from 'class-validator';
import { AuthGuard, type AuthRequest, requireAnyRole, requireRole } from '../auth/auth.guard.js';
import { PatientSupportService } from './patient-support.service.js';

class SupportReplyDto {
  @IsString() @MaxLength(4000) content!: string;
  @IsUUID() clientMessageId!: string;
}

@Controller('v1') @UseGuards(AuthGuard)
export class PatientSupportController {
  constructor(private readonly support: PatientSupportService) {}

  @Post('conversations/support') open(@Request() r: AuthRequest) {
    requireAnyRole(r.user!, ['PATIENT','NURSE']);
    return this.support.open(r.user!.id);
  }

  @Get('admin/support/conversations') @Header('Cache-Control','private, no-store')
  inbox(@Request() r: AuthRequest, @Query('search') search?: string, @Query('page') page?: string) {
    requireRole(r.user!, 'ADMIN');
    return this.support.inbox(typeof search === 'string' ? search : '', Math.min(1000, Math.max(1, Number.parseInt(page??'',10)||1)));
  }

  @Get('admin/support/conversations/:id/messages') @Header('Cache-Control','private, no-store')
  messages(@Request() r: AuthRequest,
    @Param('id',ParseUUIDPipe) id: string,@Query('before',new ParseUUIDPipe({optional:true})) before?: string) {
    requireRole(r.user!, 'ADMIN');
    return this.support.messages(r.user!.id,id,before);
  }

  @Post('admin/support/conversations/:id/messages') reply(@Request() r: AuthRequest,
    @Param('id',ParseUUIDPipe) id: string,@Body() dto: SupportReplyDto) {
    requireRole(r.user!, 'ADMIN');
    return this.support.reply(r.user!.id,id,dto.content,dto.clientMessageId);
  }
}
