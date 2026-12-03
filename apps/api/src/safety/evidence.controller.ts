import { Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, Query, Request, StreamableFile, UseGuards } from '@nestjs/common';
import { AuthGuard, AuthRequest, requireAnyRole } from '../auth/auth.guard.js';
import { EvidenceApprovalDto, EvidenceExportDto } from './evidence.dto.js';
import { EvidenceService } from './evidence.service.js';
import { invalid } from '../common/errors.js';

function pageNumber(input = '1') {
  const page = Number(input);
  if (typeof input!=='string' || !Number.isSafeInteger(page) || page<1 || page>100000) invalid('Invalid evidence page');
  return page;
}

function search(input = '') {
  if (typeof input!=='string' || input.trim().length>100) invalid('Invalid evidence search');
  return input.trim().replace(/^#/,'');
}

@Controller('v1/admin/safety')
@UseGuards(AuthGuard)
export class EvidenceController {
  constructor(private readonly evidence: EvidenceService) {}

  @Get('evidence/permissions')
  @Header('Cache-Control','private, no-store')
  permissions(@Request() req: AuthRequest) {
    requireAnyRole(req.user!, ['ADMIN','CLINICAL_REVIEWER']);
    return this.evidence.permissions(req.user!.id);
  }

  @Get('evidence/workspace')
  @Header('Cache-Control','private, no-store')
  workspace(@Request() req: AuthRequest, @Query('q') q?: string, @Query('state') state?: string, @Query('page') page?: string) {
    requireAnyRole(req.user!, ['ADMIN','CLINICAL_REVIEWER']);
    if (state && !['RECEIVED','ACKNOWLEDGED','ESCALATED','RESOLVED'].includes(state)) invalid('Invalid safety case state');
    return this.evidence.workspace(req.user!.id,{q:search(q),state:state||undefined,page:pageNumber(page)});
  }

  @Get('evidence/exporters')
  @Header('Cache-Control','private, no-store')
  candidates(@Request() req: AuthRequest, @Query('q') q?: string) {
    requireAnyRole(req.user!, ['ADMIN','CLINICAL_REVIEWER']);
    return this.evidence.candidates(req.user!.id,search(q));
  }

  @Get('events/:id/evidence')
  @Header('Cache-Control','private, no-store')
  caseWorkspace(@Request() req: AuthRequest, @Param('id',ParseUUIDPipe) id: string, @Query('page') page?: string) {
    requireAnyRole(req.user!, ['ADMIN','CLINICAL_REVIEWER']);
    return this.evidence.caseWorkspace(req.user!.id,id,pageNumber(page));
  }

  @Post('events/:id/export-approvals')
  approve(@Request() req: AuthRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: EvidenceApprovalDto) {
    requireAnyRole(req.user!, ['ADMIN','CLINICAL_REVIEWER']);
    return this.evidence.approve(req.user!.id,id,dto);
  }

  @Post('events/:id/export')
  generate(@Request() req: AuthRequest, @Param('id', ParseUUIDPipe) id: string, @Body() dto: EvidenceExportDto) {
    requireAnyRole(req.user!, ['ADMIN','CLINICAL_REVIEWER']);
    return this.evidence.generate(req.user!.id,id,dto.approvalId);
  }

  @Get('exports/:id')
  @Header('Cache-Control','no-store')
  async download(@Request() req: AuthRequest, @Param('id', ParseUUIDPipe) id: string) {
    requireAnyRole(req.user!, ['ADMIN','CLINICAL_REVIEWER']);
    return new StreamableFile(await this.evidence.download(req.user!.id,id), {
      type:'application/json',disposition:`attachment; filename="guardian-evidence-${id}.json"`,
    });
  }
}
