import { assertAccountCanSuspend, lockAccountAdministration, removeAccount, revokeAccountSessions } from './account-removal.js';
import { BadRequestException, Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Query, Request, UseGuards } from '@nestjs/common';
import { IsDateString, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { AuthGuard, AuthRequest, requireRole } from '../auth/auth.guard.js';
import { generatePassword, hashPassword } from '../auth/auth.service.js';
import { issueManualRecoveryPassword } from '../auth/manual-password-recovery.js';
import { DbService } from '../db/db.service.js';
import { conflict, missing } from '../common/errors.js';

class CreateUserDto {
  @Matches(/^\+[1-9]\d{7,14}$/) phone!: string;
  @IsIn(['PATIENT', 'NURSE', 'ADMIN', 'CLINICAL_REVIEWER']) role!: 'PATIENT' | 'NURSE' | 'ADMIN' | 'CLINICAL_REVIEWER';
  @IsString() @MinLength(2) @MaxLength(80) displayName!: string;
  @IsOptional() @IsString() @MinLength(8) @MaxLength(128) password?: string;
  /** PATIENT: first beneficiary, created with consent confirmed by staff. */
  @IsOptional() @IsString() @MaxLength(80) beneficiaryName?: string;
  /** NURSE: licence submitted for the normal approval queue (never auto-approved). */
  @IsOptional() @IsString() @MaxLength(80) licenseRef?: string;
  @IsOptional() @IsDateString() licenseExpiresAt?: string;
}
class StatusDto { @IsIn(['ACTIVE', 'SUSPENDED']) status!: 'ACTIVE' | 'SUSPENDED'; }

/** Manual account provisioning by an administrator (interim until SMS/OTP onboarding exists).
 *  Passwords are shown exactly once in the response and stored only as scrypt hashes. */
@Controller('v1/admin/users') @UseGuards(AuthGuard)
export class AdminUsersController {
  constructor(private readonly db: DbService) {}

  @Post() async create(@Request() r: AuthRequest, @Body() dto: CreateUserDto) {
    requireRole(r.user!, 'ADMIN');
    if (dto.role === 'NURSE' && !!dto.licenseRef !== !!dto.licenseExpiresAt) throw new BadRequestException({ code: 'LICENSE_FIELDS_TOGETHER' });
    const password = dto.password ?? generatePassword(20);
    return this.db.transaction(async c => {
      const exists = await c.query('SELECT 1 FROM users WHERE phone_e164=$1', [dto.phone]);
      if (exists.rowCount) conflict('PHONE_ALREADY_REGISTERED');
      const u = (await c.query(`INSERT INTO users(phone_e164,role,display_name,password_hash,must_change_password,created_by,temporary_password_expires_at)
        VALUES($1,$2,$3,$4,true,$5,statement_timestamp()+interval '30 minutes') RETURNING id`, [dto.phone, dto.role, dto.displayName, hashPassword(password), r.user!.id])).rows[0];
      if (dto.role === 'PATIENT' && dto.beneficiaryName)
        await c.query(`INSERT INTO beneficiaries(owner_user_id,display_name,consent_status) VALUES($1,$2,'GRANTED')`, [u.id, dto.beneficiaryName]);
      if (dto.role === 'NURSE') {
        const n = (await c.query('INSERT INTO nurses(user_id) VALUES($1) RETURNING id', [u.id])).rows[0];
        if (dto.licenseRef) await c.query(`INSERT INTO nurse_credentials(nurse_id,license_ref,expires_at) VALUES($1,$2,$3)`, [n.id, dto.licenseRef, dto.licenseExpiresAt]);
      }
      await c.query(`INSERT INTO audit_log(actor_user_id,action,target_type,target_id,detail) VALUES($1,'user.created','user',$2,$3::jsonb)`,
        [r.user!.id, u.id, JSON.stringify({ role: dto.role, consentConfirmedByStaff: !!dto.beneficiaryName })]);
      return { id: u.id, phone: dto.phone, role: dto.role, temporaryPassword: password, note: 'Shown once. Share securely; the user should change it.' };
    });
  }

  @Get() async list(@Request() r: AuthRequest, @Query('role') role?: string, @Query('page') pageValue = '1', @Query('q') search?: string) {
    requireRole(r.user!, 'ADMIN');
    if (role && !['PATIENT', 'NURSE', 'ADMIN', 'CLINICAL_REVIEWER', 'STAFF'].includes(role)) throw new BadRequestException({ code: 'INVALID_ROLE' });
    const page = Number(pageValue);
    if (!Number.isSafeInteger(page) || page < 1 || page > 1000000) throw new BadRequestException({ code: 'INVALID_PAGINATION' });
    const normalizedSearch = search?.trim().slice(0, 80) || null;
    const digits = normalizedSearch
      ?.replace(/[٠-٩]/g, digit => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit)))
      .replace(/[۰-۹]/g, digit => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(digit)));
    const phone = digits && /^\+?[\d\s()-]+$/.test(digits)
      ? digits.replace(/[^\d+]/g, '').replace(/^00/, '+').replace(/^0(?=9)/, '+963')
      : null;
    const namePattern = normalizedSearch?.replace(/[!%_]/g, value => `!${value}`) ?? null;
    const q = await this.db.query(`SELECT id,phone_e164,role,status,display_name,created_at,locked_until FROM users
      WHERE status<>'DELETED' AND ($1::text IS NULL OR role=$1 OR ($1='STAFF' AND role IN ('ADMIN','CLINICAL_REVIEWER')))
        AND ($3::text IS NULL OR tamreedy_ar_normalize(display_name) % tamreedy_ar_normalize($3)
          OR tamreedy_ar_normalize(display_name) LIKE '%'||tamreedy_ar_normalize($4)||'%' ESCAPE '!'
          OR ($5::text ~ '[0-9]' AND strpos(phone_e164,$5)>0))
      ORDER BY CASE WHEN $3::text IS NULL THEN 0 ELSE similarity(tamreedy_ar_normalize(display_name),tamreedy_ar_normalize($3)) END DESC,
        created_at DESC,id DESC LIMIT 51 OFFSET $2`, [role ?? null,(page - 1)*50,normalizedSearch,namePattern,phone]);
    return { items: q.rows.slice(0,50), hasMore: q.rows.length > 50 };
  }

  @Delete(':id') async remove(@Request() r: AuthRequest, @Param('id', ParseUUIDPipe) id: string) {
    requireRole(r.user!, 'ADMIN');
    return this.db.transaction(c => removeAccount(c,r.user!.id,id));
  }

  @Post(':id/status') async status(@Request() r: AuthRequest, @Param('id') id: string, @Body() dto: StatusDto) {
    requireRole(r.user!, 'ADMIN');
    if (id === r.user!.id) conflict('CANNOT_CHANGE_OWN_STATUS');
    return this.db.transaction(async c => {
      await lockAccountAdministration(c,r.user!.id);
      const nurse=await c.query('SELECT id FROM nurses WHERE user_id=$1 FOR UPDATE', [id]);
      if (dto.status === 'SUSPENDED') await assertAccountCanSuspend(c,id,nurse.rows[0]?.id);
      const u = await c.query(`UPDATE users SET status=$2 WHERE id=$1 AND status<>'DELETED' RETURNING id,status`, [id, dto.status]);
      if (!u.rowCount) missing();
      if (dto.status === 'SUSPENDED') {
        await revokeAccountSessions(c,id);
        await c.query(`UPDATE nurses SET work_status='SUSPENDED',availability_intent='OFFLINE' WHERE user_id=$1`, [id]);
      } else {
        await c.query(`UPDATE nurses SET work_status='OFFLINE',updated_at=now()
          WHERE user_id=$1 AND work_status='SUSPENDED'`, [id]);
      }
      await c.query(`INSERT INTO audit_log(actor_user_id,action,target_type,target_id) VALUES($1,$2,'user',$3)`, [r.user!.id, `user.${dto.status.toLowerCase()}`, id]);
      return u.rows[0];
    });
  }

  @Post(':id/reset-password') async reset(@Request() r: AuthRequest, @Param('id') id: string) {
    requireRole(r.user!, 'ADMIN');
    return this.db.transaction(async c => {
      const target = await c.query("SELECT id FROM users WHERE id=$1 AND status='ACTIVE' FOR UPDATE", [id]);
      if (!target.rowCount) missing();
      const password = await issueManualRecoveryPassword(c, id);
      await c.query(`INSERT INTO audit_log(actor_user_id,action,target_type,target_id) VALUES($1,'user.password_reset','user',$2)`, [r.user!.id, id]);
      return { id, temporaryPassword: password };
    });
  }
}
