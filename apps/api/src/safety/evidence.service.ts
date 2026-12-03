import { BadRequestException, Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { conflict, forbidden, missing } from '../common/errors.js';
import { buildEvidence, evidenceKeyConfigured, openEvidence, sealEvidence, sha256 } from './evidence-bundle.js';
import { EvidenceRepository } from './evidence.repository.js';
import { StaffCasesRepository } from './staff-cases.repository.js';
import type { EvidenceApprovalDto } from './evidence.dto.js';

@Injectable()
export class EvidenceService {
  constructor(private readonly exports: EvidenceRepository, private readonly cases: StaffCasesRepository) {}

  private async access(client: PoolClient, actor: string) {
    const supervisor = await this.cases.grant(client,actor) === 'SAFETY_SUPERVISOR';
    const canExport = await this.exports.exporter(client,actor);
    if (!supervisor && !canExport) forbidden();
    return {supervisor,canExport,exportConfigured:evidenceKeyConfigured()};
  }

  permissions(actor: string) {
    return this.exports.transaction(client => this.access(client,actor));
  }

  workspace(actor: string, query: {q: string; state?: string; page: number}) {
    return this.exports.transaction(async client => {
      const access = await this.access(client,actor);
      const cases = await this.exports.cases(client,actor,access.supervisor,query);
      await this.cases.audit(client,actor,'safety.evidence_queue_viewed',actor);
      return {...access, items:cases.slice(0,20),hasMore:cases.length>20};
    });
  }

  caseWorkspace(actor: string, caseId: string, page: number) {
    return this.exports.transaction(async client => {
      const access = await this.access(client,actor);
      const [report] = await this.exports.cases(client,actor,access.supervisor,{id:caseId});
      if (!report) missing();
      const rows = await this.exports.approvals(client,actor,caseId,access.supervisor,page);
      await this.cases.audit(client,actor,'safety.evidence_workspace_viewed',caseId);
      return {report,hasMore:rows.length>20,approvals:rows.slice(0,20).map(row => {
        const {exporter_id,current,exporter_active,...approval} = row;
        const actionable = access.canExport && access.exportConfigured && exporter_id===actor
          && current && exporter_active;
        return {...approval,current,exporter_active,canGenerate:actionable&&!row.bundle_id,
          canDownload:actionable&&Boolean(row.bundle_id)&&!row.purged_at};
      })};
    });
  }

  candidates(actor: string, q: string) {
    return this.exports.transaction(async client => {
      if (await this.cases.grant(client,actor) !== 'SAFETY_SUPERVISOR') forbidden();
      return this.exports.candidates(client,actor,q);
    });
  }

  approve(actor: string, caseId: string, dto: EvidenceApprovalDto) {
    return this.exports.transaction(async client => {
      if (await this.cases.grant(client,actor) !== 'SAFETY_SUPERVISOR') forbidden();
      if (actor === dto.exporterId) throw new BadRequestException({code:'SAFETY_EVIDENCE_SEPARATE_APPROVAL_REQUIRED'});
      if (!await this.exports.exporter(client,dto.exporterId)) {
        throw new BadRequestException({code:'SAFETY_EVIDENCE_EXPORTER_NOT_ELIGIBLE'});
      }
      if (!await this.cases.find(client,caseId)) missing();
      const approval = await this.exports.approve(client,caseId,actor,dto);
      await this.cases.audit(client,actor,'safety.evidence_approved',caseId);
      return approval;
    });
  }

  generate(actor: string, caseId: string, id: string) {
    return this.exports.transaction(async client => {
      if (!await this.exports.exporter(client,actor)) forbidden();
      const approval = await this.exports.lockApproval(client,id,actor,caseId);
      if (!approval || !approval.current) missing();
      const existing = await this.exports.existing(client,id);
      if (existing) return existing;
      if (!await this.cases.find(client,caseId)) missing();
      const {points,...data} = await this.exports.collect(client,caseId);
      if (points.length > 20_000 || data.custody.length > 10_000) {
        conflict('SAFETY_EVIDENCE_EXPORT_LIMIT');
      }
      const {manifest,envelope} = buildEvidence(caseId,{
        ...data,
        approval: {id,approvedBy:approval.approved_by,exportedBy:actor,
          purpose:approval.purpose,recipient:approval.recipient,caseReference:approval.case_reference},
      },points,new Date());
      const row = await this.exports.store(client,id,actor,manifest,sealEvidence(envelope,id),sha256(envelope));
      await this.cases.audit(client,actor,'safety.evidence_exported',caseId);
      return row;
    });
  }

  download(actor: string, id: string) {
    return this.exports.transaction(async client => {
      if (!await this.exports.exporter(client,actor)) forbidden();
      const row = await this.exports.download(client,actor,id);
      if (!row) missing();
      const bytes = openEvidence(row.sealed_bundle,row.approval_id);
      if (sha256(bytes) !== row.sha256) conflict('SAFETY_EVIDENCE_INTEGRITY_ERROR');
      await this.cases.audit(client,actor,'safety.evidence_downloaded',row.case_id);
      return bytes;
    });
  }
}
