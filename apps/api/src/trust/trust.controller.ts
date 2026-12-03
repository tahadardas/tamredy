import { BadRequestException, Body, Controller, Delete, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Query, Request, UseGuards } from '@nestjs/common';
import { IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { AuthGuard, AuthRequest, requireAnyRole, requireRole } from '../auth/auth.guard.js';
import { reportStatuses, reportTypes, triageStatuses, TrustService } from './trust.service.js';

class BlockUserDto {
  @IsUUID()
  targetUserId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  reasonCode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  privateNote?: string;
}

class CreateReportDto {
  @IsOptional()
  @IsUUID()
  clientSubmissionId?: string;

  @IsOptional()
  @IsUUID()
  reportedUserId?: string;

  @IsOptional()
  @IsUUID()
  requestId?: string;

  @IsIn(['TECHNICAL_SUPPORT', 'FINANCIAL_DISPUTE', 'CLINICAL_COMPLAINT', 'SAFETY_INCIDENT', 'COMMITMENT_APPEAL'])
  reportType!: 'TECHNICAL_SUPPORT' | 'FINANCIAL_DISPUTE' | 'CLINICAL_COMPLAINT' | 'SAFETY_INCIDENT' | 'COMMITMENT_APPEAL';

  @IsOptional()
  @IsIn(['LOW', 'STANDARD', 'URGENT', 'CRITICAL_SAFETY'])
  severity?: 'LOW' | 'STANDARD' | 'URGENT' | 'CRITICAL_SAFETY';

  @IsString()
  @MaxLength(200)
  title!: string;

  @IsString()
  @MaxLength(3000)
  description!: string;
}

class TriageReportDto {
  @IsIn([...triageStatuses])
  status!: string;

  @IsOptional()
  @IsIn([...reportStatuses])
  expectedStatus?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  resolutionNote?: string;
}

function reportPage(value: string) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,5}$/.test(value)) {
    throw new BadRequestException({code:'INVALID_PAGE'});
  }
  return Number(value);
}

@Controller('v1')
@UseGuards(AuthGuard)
export class TrustController {
  constructor(private readonly trust: TrustService) {}

  @Post('blocks')
  @HttpCode(201)
  async block(@Request() r: AuthRequest, @Body() body: BlockUserDto) {
    return this.trust.blockUser(r.user!.id, body);
  }

  @Get('blocks')
  async listBlocks(@Request() r: AuthRequest) {
    return this.trust.listBlockedUsers(r.user!.id);
  }

  @Delete('blocks/:targetUserId')
  @HttpCode(200)
  async unblock(@Request() r: AuthRequest, @Param('targetUserId') targetUserId: string) {
    return this.trust.unblockUser(r.user!.id, targetUserId);
  }

  @Post('reports')
  @HttpCode(201)
  async submitReport(@Request() r: AuthRequest, @Body() body: CreateReportDto) {
    requireAnyRole(r.user!, ['PATIENT', 'NURSE']);
    return this.trust.createReport(r.user!.id, body);
  }

  @Get('reports/mine')
  @Header('Cache-Control', 'private, no-store')
  async myReports(@Request() r: AuthRequest, @Query('page') page = '1') {
    requireAnyRole(r.user!, ['PATIENT', 'NURSE']);
    return this.trust.myReports(r.user!.id, reportPage(page));
  }

  @Get('admin/support-reports')
  @Header('Cache-Control', 'private, no-store')
  async listReports(
    @Request() r: AuthRequest,
    @Query('status') status?: string,
    @Query('type') type?: string,
    @Query('q') q?: string,
    @Query('page') page?: string,
  ) {
    requireRole(r.user!, 'ADMIN');
    if ((status !== undefined && !(reportStatuses as readonly string[]).includes(status))
      || (type !== undefined && !(reportTypes as readonly string[]).includes(type))
      || (q !== undefined && typeof q !== 'string')) {
      throw new BadRequestException({code:'INVALID_REPORT_FILTER'});
    }
    return this.trust.listReports({status,type,q:q?.trim().slice(0,100),page:page===undefined?undefined:reportPage(page)},r.user!.id);
  }

  @Post('trust/reports/:id/triage')
  @HttpCode(200)
  async triageReport(
    @Request() r: AuthRequest,
    @Param('id', ParseUUIDPipe) reportId: string,
    @Body() body: TriageReportDto,
  ) {
    requireRole(r.user!, 'ADMIN');
    return this.trust.triageReport(reportId, r.user!.id, body.status, body.resolutionNote, body.expectedStatus);
  }
}
