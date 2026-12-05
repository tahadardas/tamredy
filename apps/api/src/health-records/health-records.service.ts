import { Injectable, ForbiddenException, NotFoundException, BadRequestException } from '@nestjs/common';
import { DbService } from '../db/db.service.js';
import { isISO8601 } from 'class-validator';
import { conflict } from '../common/errors.js';
import { ClinicalExecutionAuthorizationService, type ClinicalExecutionContext } from './clinical-execution-authorization.service.js';
import { clinicalExecutionOperation } from './clinical-execution-operation.js';

export interface ObservationInputDto {
  observationType: string;
  numericValue: number;
  measuredAt?: string;
  notes?: string;
  textValue?: string;
  unit?: string;
  source?: 'NURSE_VISIT' | 'PATIENT_SELF_REPORT' | 'CLINICAL_VERIFIED';
}

export interface VisitNoteInputDto {
  assignmentId: string;
  operationId: string;
  expectedVersion: number;
  servicesPerformed?: Array<{ serviceId: string; titleAr?: string; quantity?: number; status: 'COMPLETED' | 'SKIPPED' | 'CANCELLED'; reason?: string; skipReason?: string }>;
  clinicalNotes: string;
  materialsUsed?: Array<{ name: string; quantity: number }>;
  patientResponse?: string;
  followupRecommendations?: string;
  amendmentReason?: string;
}

export interface UpdateBeneficiaryProfileDto {
  displayName?: string;
  relationship?: string;
  dateOfBirth?: string;
  gender?: 'MALE' | 'FEMALE';
  knownAllergies?: string[];
  chronicConditions?: string[];
  currentMedications?: Array<{ name: string; dosage?: string; frequency?: string }>;
  careNotes?: string;
  emergencyContactPhone?: string;
}

@Injectable()
export class HealthRecordsService {
  constructor(
    private readonly db: DbService,
    private readonly clinicalAuthorization: ClinicalExecutionAuthorizationService = new ClinicalExecutionAuthorizationService(),
  ) {}

  /** Asserts actor is allowed to access beneficiary health record and logs audit */
  async assertBeneficiaryAccess(
    actorUserId: string,
    beneficiaryId: string,
    action: string,
    requestId?: string,
  ): Promise<{ isOwner: boolean; isAssignedNurse: boolean; isClinicalReviewer: boolean; actorRole: string }> {
    const actor = (await this.db.query(`SELECT id, role FROM users WHERE id = $1`, [actorUserId])).rows[0];
    if (!actor) throw new ForbiddenException({ code: 'USER_NOT_FOUND' });

    const ben = (await this.db.query(`SELECT owner_user_id,consent_status FROM beneficiaries WHERE id = $1`, [beneficiaryId])).rows[0];
    if (!ben) throw new NotFoundException({ code: 'BENEFICIARY_NOT_FOUND' });

    const isOwner = ben.owner_user_id === actorUserId;
    if (!isOwner && ben.consent_status !== 'GRANTED') {
      throw new ForbiddenException({ code: 'BENEFICIARY_CONSENT_REQUIRED' });
    }
    if (requestId) {
      const context = await this.db.query('SELECT 1 FROM care_requests WHERE id=$1 AND beneficiary_id=$2', [requestId,beneficiaryId]);
      if (!context.rowCount) throw new ForbiddenException({ code: 'VISIT_CONTEXT_INVALID' });
    }
    let isClinicalReviewer = false;

    let isAssignedNurse = false;
    if (actor.role === 'NURSE') {
      if (!requestId) throw new ForbiddenException({ code: 'VISIT_CONTEXT_REQUIRED' });
      const activeVisit = await this.db.query(`
        SELECT cr.id FROM care_requests cr
        JOIN request_assignments ra ON ra.request_id = cr.id
        JOIN nurses n ON n.id = ra.nurse_id
        WHERE cr.beneficiary_id = $1
          AND n.user_id = $2
          AND ra.status = 'ACTIVE'
          AND cr.status IN ('ASSIGNED', 'EN_ROUTE', 'ARRIVED', 'IN_SERVICE', 'COMPLETED')
          AND ($3::uuid IS NULL OR cr.id = $3::uuid)
        LIMIT 1
      `, [beneficiaryId, actorUserId, requestId ?? null]);

      isAssignedNurse = (activeVisit.rowCount ?? 0) > 0;
    }

    if (actor.role === 'CLINICAL_REVIEWER' && requestId) {
      const review = await this.db.query(`SELECT 1 FROM request_clinical_reviews r
        JOIN care_requests cr ON cr.id=r.request_id
        WHERE r.request_id=$1 AND cr.beneficiary_id=$2 AND r.status='PENDING'`, [requestId,beneficiaryId]);
      isClinicalReviewer = !!review.rowCount;
    }

    if (!isOwner && !isAssignedNurse && !isClinicalReviewer) {
      throw new ForbiddenException({ code: 'HEALTH_RECORD_ACCESS_DENIED' });
    }

    // Record audit trail
    await this.db.query(`
      INSERT INTO health_record_access_audit(actor_user_id, beneficiary_id, request_id, action)
      VALUES($1, $2, $3, $4)
    `, [actorUserId, beneficiaryId, requestId ?? null, action]);

    return { isOwner, isAssignedNurse, isClinicalReviewer, actorRole: actor.role };
  }

  /** Gets health profile of beneficiary */
  async getBeneficiaryProfile(actorUserId: string, beneficiaryId: string, requestId?: string) {
    await this.assertBeneficiaryAccess(actorUserId, beneficiaryId, 'VIEW_PROFILE', requestId);

    const res = await this.db.query(`
      SELECT b.id, b.owner_user_id, b.display_name, b.relationship, b.date_of_birth,
             b.gender, b.known_allergies, b.chronic_conditions, b.current_medications,
             b.care_notes, b.emergency_contact_phone, b.consent_status, b.created_at, b.updated_at
      FROM beneficiaries b
      WHERE b.id = $1
    `, [beneficiaryId]);

    const latestVitals = await this.db.query(`
      SELECT DISTINCT ON (observation_type)
             observation_type, numeric_value, unit, measured_at, verification_status
      FROM clinical_observations
      WHERE beneficiary_id = $1
      ORDER BY observation_type, measured_at DESC
    `, [beneficiaryId]);

    return {
      profile: res.rows[0],
      latestObservations: latestVitals.rows,
    };
  }

  /** Updates patient profile */
  async updateBeneficiaryProfile(patientUserId: string, beneficiaryId: string, dto: UpdateBeneficiaryProfileDto) {
    const ben = await this.db.query(`SELECT owner_user_id FROM beneficiaries WHERE id = $1`, [beneficiaryId]);
    if (!ben.rowCount) throw new NotFoundException({ code: 'BENEFICIARY_NOT_FOUND' });
    if (ben.rows[0].owner_user_id !== patientUserId) throw new ForbiddenException({ code: 'NOT_BENEFICIARY_OWNER' });

    const res = await this.db.query(`
      UPDATE beneficiaries
      SET display_name = coalesce($2, display_name),
          relationship = coalesce($3, relationship),
          date_of_birth = coalesce($4::date, date_of_birth),
          gender = coalesce($5, gender),
          known_allergies = coalesce($6, known_allergies),
          chronic_conditions = coalesce($7, chronic_conditions),
          current_medications = coalesce($8::jsonb, current_medications),
          care_notes = coalesce($9, care_notes),
          emergency_contact_phone = coalesce($10, emergency_contact_phone),
          updated_at = now()
      WHERE id = $1
      RETURNING *
    `, [
      beneficiaryId,
      dto.displayName ?? null,
      dto.relationship ?? null,
      dto.dateOfBirth ?? null,
      dto.gender ?? null,
      dto.knownAllergies ?? null,
      dto.chronicConditions ?? null,
      dto.currentMedications ? JSON.stringify(dto.currentMedications) : null,
      dto.careNotes ?? null,
      dto.emergencyContactPhone ?? null,
    ]);

    return res.rows[0];
  }

  /** Records measurements using the authenticated actor's source and exact execution context. */
  async recordObservations(
    actorUserId: string,
    beneficiaryId: string | undefined,
    requestId: string | undefined,
    observations: ObservationInputDto[],
    assignmentId?: string,
    operationId?: string,
  ) {
    if (!Array.isArray(observations) || observations.length===0 || observations.length>20) {
      throw new BadRequestException({code:'INVALID_OBSERVATIONS'});
    }

    return this.db.transaction(async client => {
      const actor=(await client.query<{role:string}>("SELECT role FROM users WHERE id=$1 AND status='ACTIVE'",
        [actorUserId])).rows[0];
      if (!actor || !['PATIENT','NURSE'].includes(actor.role)) {
        throw new ForbiddenException({code:'OBSERVATION_SOURCE_NOT_ALLOWED'});
      }
      const source=actor.role==='PATIENT' ? 'PATIENT_SELF_REPORT' : 'NURSE_VISIT';
      for (const obs of observations) {
        if (obs.source && obs.source!==source) {
          throw new ForbiddenException({code:'OBSERVATION_SOURCE_NOT_ALLOWED'});
        }
        if (obs.measuredAt !== undefined && (!isISO8601(obs.measuredAt,{strict:true,strictSeparator:true}) ||
            !Number.isFinite(Date.parse(obs.measuredAt)))) {
          throw new BadRequestException({code:'INVALID_OBSERVATION_TIMESTAMP'});
        }
      }

      let targetBeneficiary=beneficiaryId;
      let operation: Awaited<ReturnType<typeof clinicalExecutionOperation>>|undefined;
      if (actor.role==='NURSE') {
        if (!requestId || !assignmentId || !operationId) conflict('ASSIGNMENT_CONTEXT_CHANGED');
        const context: ClinicalExecutionContext={requestId,assignmentId,nurseUserId:actorUserId,operation:'OBSERVATION'};
        const access=await this.clinicalAuthorization.lock(client,context);
        if (targetBeneficiary && targetBeneficiary!==access.beneficiaryId) conflict('ASSIGNMENT_CONTEXT_CHANGED');
        targetBeneficiary=access.beneficiaryId;
        operation=await clinicalExecutionOperation(client,context,operationId,observations.map(obs=>[
          obs.observationType,obs.numericValue,obs.measuredAt??null,obs.notes??null,obs.unit??null,obs.textValue??null,source,
        ]));
        if (operation.previous) {
          return (await client.query(`SELECT o.* FROM unnest($1::uuid[]) WITH ORDINALITY AS r(id,position)
            JOIN clinical_observations o ON o.id=r.id ORDER BY r.position`,[operation.previous.target_ids])).rows;
        }
        if (!access.writable) conflict('ASSIGNMENT_CONTEXT_CHANGED');
      } else {
        if (assignmentId) throw new BadRequestException({code:'OBSERVATION_ASSIGNMENT_NOT_ALLOWED'});
        if (requestId) {
          const request=(await client.query<{beneficiary_id:string}>('SELECT beneficiary_id FROM care_requests WHERE id=$1',
            [requestId])).rows[0];
          if (!request || (targetBeneficiary && targetBeneficiary!==request.beneficiary_id)) {
            throw new ForbiddenException({code:'VISIT_CONTEXT_INVALID'});
          }
          targetBeneficiary=request.beneficiary_id;
        }
        if (!targetBeneficiary) throw new BadRequestException({code:'BENEFICIARY_REQUIRED'});
        const owner=(await client.query<{owner_user_id:string}>(
          'SELECT owner_user_id FROM beneficiaries WHERE id=$1 FOR SHARE',[targetBeneficiary],
        )).rows[0];
        if (owner?.owner_user_id!==actorUserId) throw new ForbiddenException({code:'HEALTH_RECORD_ACCESS_DENIED'});
      }

      const types=(await client.query<{code:string;unit:string;min_value:string;max_value:string}>(`
        SELECT code,unit,min_value,max_value FROM clinical_observation_types WHERE code=ANY($1::text[])
      `,[[...new Set(observations.map(obs=>obs.observationType))]])).rows;
      const typeMap=new Map(types.map(type=>[type.code,type]));
      const recorded=[];
      for (const obs of observations) {
        const type=typeMap.get(obs.observationType);
        if (!type) throw new BadRequestException({code:'INVALID_OBSERVATION_TYPE'});
        if (!Number.isFinite(obs.numericValue) || obs.numericValue<Number(type.min_value) || obs.numericValue>Number(type.max_value)) {
          throw new BadRequestException({code:'OBSERVATION_OUT_OF_RANGE'});
        }
        const row=(await client.query(`
          INSERT INTO clinical_observations(beneficiary_id,request_id,assignment_id,recorded_by_user_id,
            observation_type,numeric_value,unit,source,notes,measured_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,coalesce($10::timestamptz,statement_timestamp())) RETURNING *
        `,[targetBeneficiary,requestId??null,assignmentId??null,actorUserId,obs.observationType,obs.numericValue,
          type.unit,source,obs.notes??null,obs.measuredAt?new Date(obs.measuredAt).toISOString():null])).rows[0];
        recorded.push(row);
      }
      await operation?.complete(recorded.map(row=>row.id as string));
      await client.query(`INSERT INTO health_record_access_audit(actor_user_id,beneficiary_id,request_id,action)
        VALUES($1,$2,$3,'RECORD_OBSERVATIONS')`,[actorUserId,targetBeneficiary,requestId??null]);
      return recorded;
    });
  }

  /** Time-series trends for charts */
  async getObservationTimeline(actorUserId: string, beneficiaryId: string, type?: string, limit = 50, requestId?: string) {
    await this.assertBeneficiaryAccess(actorUserId, beneficiaryId, 'VIEW_OBSERVATIONS', requestId);
    const clampedLimit = Math.min(Math.max(1, limit), 100);

    let query = `
      SELECT o.id, o.observation_type, t.name_ar, t.name_en, o.numeric_value,
             o.unit, o.source, o.measured_at, o.notes, o.request_id
      FROM clinical_observations o
      JOIN clinical_observation_types t ON t.code = o.observation_type
      WHERE o.beneficiary_id = $1
    `;
    const params: unknown[] = [beneficiaryId];

    if (type) {
      params.push(type);
      query += ` AND o.observation_type = $2`;
    }
    params.push(clampedLimit);
    query += ` ORDER BY o.measured_at DESC LIMIT $${params.length}`;

    const res = await this.db.query(query, params);
    return res.rows;
  }

  /** Field-tailored form configuration for nurse during visit */
  async getNurseFormConfig(requestId: string, nurseUserId: string) {
    const reqRes = await this.db.query(`
      SELECT cr.id, cr.beneficiary_id, cr.service_id, s.code AS primary_code, s.title_ar AS primary_title
      FROM care_requests cr
      JOIN services s ON s.id = cr.service_id
      JOIN request_assignments ra ON ra.request_id=cr.id AND ra.status='ACTIVE'
      JOIN nurses n ON n.id=ra.nurse_id
      WHERE cr.id = $1 AND n.user_id=$2 AND cr.status IN ('ASSIGNED','EN_ROUTE','ARRIVED','IN_SERVICE')
    `, [requestId,nurseUserId]);

    if (!reqRes.rowCount) throw new NotFoundException({ code: 'REQUEST_NOT_FOUND' });
    const req = reqRes.rows[0];

    const items = await this.db.query(`
      SELECT s.id, s.code, s.title_ar, s.requires_prescription, s.category_id,
             sc.code AS category_code
      FROM care_request_items cri
      JOIN services s ON s.id = cri.service_id
      LEFT JOIN service_categories sc ON sc.id = s.category_id
      WHERE cri.request_id = $1
    `, [requestId]);

    const serviceCodes = items.rowCount
      ? items.rows.map(r => r.code)
      : [req.primary_code];

    const requiredFields: Array<{ code: string; nameAr: string; unit: string; required: boolean }> = [];
    const showVitals = serviceCodes.some(c => ['VITAL_SIGNS', 'BP_GLUCOSE_CHECK', 'ELDERLY_NURSING', 'CHRONIC_CARE_VISIT', 'IV_INFUSION'].includes(c));
    const showWound = serviceCodes.some(c => c.startsWith('WOUND_') || c.startsWith('SUTURE_'));
    const showGlucose = serviceCodes.some(c => ['BP_GLUCOSE_CHECK', 'VITAL_SIGNS', 'INJ_SC', 'CHRONIC_CARE_VISIT'].includes(c));

    if (showVitals) {
      requiredFields.push({ code: 'SYSTOLIC_BP', nameAr: 'ضغط الدم الانقباضي', unit: 'mmHg', required: true });
      requiredFields.push({ code: 'DIASTOLIC_BP', nameAr: 'ضغط الدم الانبساطي', unit: 'mmHg', required: true });
      requiredFields.push({ code: 'HEART_RATE', nameAr: 'معدل النبض', unit: 'bpm', required: true });
      requiredFields.push({ code: 'TEMPERATURE', nameAr: 'حرارة الجسم', unit: '°C', required: false });
      requiredFields.push({ code: 'O2_SATURATION', nameAr: 'تشبع الأكسجين', unit: '%', required: false });
    }

    if (showGlucose) {
      requiredFields.push({ code: 'BLOOD_GLUCOSE', nameAr: 'سكر الدم', unit: 'mg/dL', required: true });
    }

    if (showWound) {
      requiredFields.push({ code: 'PAIN_SCORE', nameAr: 'مستوى الألم (0-10)', unit: 'scale_0_10', required: false });
    }

    return {
      requestId,
      beneficiaryId: req.beneficiary_id,
      services: items.rows.length ? items.rows : [{ code: req.primary_code, titleAr: req.primary_title }],
      suggestedFields: requiredFields,
      hasWoundAssessment: showWound,
    };
  }

  /** Saves a note in its original assignment with a stable mutation receipt. */
  async saveVisitNote(nurseUserId: string, requestId: string, dto: VisitNoteInputDto, isDraft = false) {
    if (!dto.assignmentId || !dto.operationId || !Number.isSafeInteger(dto.expectedVersion) || dto.expectedVersion<0) {
      conflict('ASSIGNMENT_CONTEXT_CHANGED');
    }
    const notes=dto.clinicalNotes.trim();
    const reason=dto.amendmentReason?.trim()||null;
    const materials=(dto.materialsUsed??[]).map(item=>({name:item.name,quantity:item.quantity}));
    const aftercare=dto.followupRecommendations??null;
    const patientResponse=dto.patientResponse??null;
    if (!isDraft && !notes) throw new BadRequestException({code:'CLINICAL_VISIT_NOTE_REQUIRED'});

    return this.db.transaction(async client=>{
      const context: ClinicalExecutionContext={requestId,assignmentId:dto.assignmentId,nurseUserId,operation:'VISIT_NOTE'};
      const access=await this.clinicalAuthorization.lock(client,context);
      const operation=await clinicalExecutionOperation(client,context,dto.operationId,
        [dto.expectedVersion,notes,materials,patientResponse,aftercare,reason,isDraft,(dto.servicesPerformed??[]).map(service=>[
          service.serviceId,service.titleAr??null,service.quantity??null,service.status,
          service.reason??null,service.skipReason??null,
        ])]);
      if (operation.previous) {
        const receipt=operation.previous;
        const replay=(await client.query(`
          SELECT to_jsonb(n) AS snapshot FROM clinical_visit_notes n WHERE n.id=$1 AND n.version=$2
          UNION ALL
          SELECT snapshot FROM clinical_note_versions WHERE note_id=$1 AND version_number=$2
          LIMIT 1
        `,[receipt.target_ids[0],receipt.note_version])).rows[0];
        if (!replay) conflict('CLINICAL_NOTE_VERSION_CONFLICT');
        return replay.snapshot;
      }
      if (!access.writable) conflict('ASSIGNMENT_CONTEXT_CHANGED');
      const current=(await client.query(`SELECT n.id,n.status,n.version,n.submitted_at,to_jsonb(n) AS snapshot,
        submitted_at < statement_timestamp()-interval '24 hours' AS amendment_expired
        FROM clinical_visit_notes n WHERE assignment_id=$1 AND nurse_user_id=$2 FOR UPDATE`,
      [dto.assignmentId,nurseUserId])).rows[0];
      if ((current?.version??0)!==dto.expectedVersion) conflict('CLINICAL_NOTE_VERSION_CONFLICT');

      const submitted=current && current.status!=='DRAFT';
      if (submitted) {
        if (current.status==='FINALIZED' || current.amendment_expired || !current.submitted_at) {
          conflict('CLINICAL_NOTE_AMENDMENT_WINDOW_EXPIRED');
        }
        if (isDraft) conflict('CLINICAL_NOTE_ALREADY_SUBMITTED');
        if (!reason) throw new BadRequestException({code:'AMENDMENT_REASON_MANDATORY'});
      }

      // Execution outcomes come from the request items, never the description sent by a device.
      const services=(await client.query(`
        SELECT i.service_id AS "serviceId",s.title_ar AS "titleAr",i.item_status AS status,
          i.performed_quantity AS quantity,i.status_reason AS reason
        FROM care_request_items i JOIN services s ON s.id=i.service_id
        WHERE i.request_id=$1 AND i.outcome_assignment_id=$2 ORDER BY i.created_at,i.id
      `,[requestId,dto.assignmentId])).rows;
      const values=[JSON.stringify(services),notes,JSON.stringify(materials),patientResponse,aftercare];
      const nextStatus=submitted?'AMENDED':isDraft?'DRAFT':'SUBMITTED';
      let saved;
      if (current) {
        await client.query(`INSERT INTO clinical_note_versions(note_id,version_number,snapshot,amended_by,amendment_reason)
          VALUES($1,$2,$3::jsonb,$4,$5)`,[current.id,current.version,JSON.stringify(current.snapshot),nurseUserId,reason??'DRAFT_UPDATED']);
        saved=(await client.query(`UPDATE clinical_visit_notes SET services_performed=$2::jsonb,clinical_notes=$3,
          materials_used=$4::jsonb,patient_response=$5,followup_recommendations=$6,amendment_reason=$7,status=$8,
          version=version+1,updated_at=statement_timestamp(),
          submitted_at=CASE WHEN $8='DRAFT' THEN submitted_at ELSE coalesce(submitted_at,statement_timestamp()) END
          WHERE id=$1 AND version=$9 RETURNING to_jsonb(clinical_visit_notes) AS snapshot`,
        [current.id,...values,reason,nextStatus,dto.expectedVersion])).rows[0]?.snapshot;
      } else {
        saved=(await client.query(`INSERT INTO clinical_visit_notes(request_id,beneficiary_id,nurse_user_id,assignment_id,
          status,services_performed,clinical_notes,materials_used,patient_response,followup_recommendations,submitted_at)
          VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8::jsonb,$9,$10,
            CASE WHEN $5='DRAFT' THEN NULL ELSE statement_timestamp() END)
          RETURNING to_jsonb(clinical_visit_notes) AS snapshot`,
        [requestId,access.beneficiaryId,nurseUserId,dto.assignmentId,nextStatus,...values])).rows[0]?.snapshot;
      }
      if (!saved) conflict('CLINICAL_NOTE_VERSION_CONFLICT');
      await operation.complete([saved.id],saved.version);
      await client.query(`INSERT INTO health_record_access_audit(
        actor_user_id,beneficiary_id,request_id,action,context_reason) VALUES($1,$2,$3,$4,$5)`,
      [nurseUserId,access.beneficiaryId,requestId,current?'AMEND_VISIT_NOTE':'SUBMIT_VISIT_NOTE','ASSIGNED_VISIT']);
      return saved;
    });
  }

  /** Gets visit clinical note and its version history */
  async getVisitNote(actorUserId: string, requestId: string, assignmentId?: string) {
    const request=(await this.db.query<{beneficiary_id:string}>(
      'SELECT beneficiary_id FROM care_requests WHERE id=$1',[requestId],
    )).rows[0];
    if (!request) throw new NotFoundException({code:'CLINICAL_NOTE_NOT_FOUND'});
    const access=await this.assertBeneficiaryAccess(actorUserId,request.beneficiary_id,'VIEW_VISIT_NOTE',requestId);
    const noteRes = await this.db.query(`
      SELECT n.*
      FROM clinical_visit_notes n
      LEFT JOIN request_assignments a ON a.id=n.assignment_id AND a.request_id=n.request_id
      WHERE n.request_id=$1
        AND (NOT $2::boolean OR (n.nurse_user_id=$3 AND a.status='ACTIVE'))
        AND ($4::uuid IS NULL OR n.assignment_id=$4)
      ORDER BY (a.status='ACTIVE') DESC NULLS LAST,a.accepted_at DESC NULLS LAST,n.created_at DESC,n.id
      LIMIT 1
    `, [requestId,access.isAssignedNurse,actorUserId,assignmentId??null]);

    if (!noteRes.rowCount) throw new NotFoundException({ code: 'CLINICAL_NOTE_NOT_FOUND' });
    const note = noteRes.rows[0];

    const versions = await this.db.query(`
      SELECT id, version_number, amended_by, amendment_reason, amended_at
      FROM clinical_note_versions
      WHERE note_id = $1
      ORDER BY version_number DESC
    `, [note.id]);

    return {
      ...note,
      versionHistory: versions.rows,
    };
  }

  /** Lists all beneficiaries owned by user with their health profile summary */
  async listBeneficiaries(ownerUserId: string) {
    const res = await this.db.query(`
      SELECT b.id, b.display_name, b.consent_status, b.created_at,
             p.relationship, p.date_of_birth, p.gender, p.blood_type,
             p.known_allergies, p.chronic_conditions
      FROM beneficiaries b
      LEFT JOIN beneficiary_profiles p ON p.beneficiary_id = b.id
      WHERE b.owner_user_id = $1
      ORDER BY b.created_at ASC
    `, [ownerUserId]);
    return res.rows;
  }
}
