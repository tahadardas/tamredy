import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import jwt, { type JwtPayload } from 'jsonwebtoken';
import { DbService } from '../db/db.service.js';

const { verify } = jwt;
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export type Role = 'PATIENT' | 'NURSE' | 'ADMIN' | 'CLINICAL_REVIEWER';
export interface AuthUser { id: string; role: Role; deviceSessionId?: string; sessionGeneration?: number; }
export interface AuthRequest { headers: { authorization?: string }; user?: AuthUser; url?: string }
@Injectable()
export class RequestIdentityService {
  constructor(private readonly db: DbService) {}
  private readonly cache = new WeakMap<AuthRequest, Promise<AuthUser>>();
  resolve(request: AuthRequest): Promise<AuthUser> {
    let result = this.cache.get(request);
    if (!result) {
      result = this.authenticate(request);
      this.cache.set(request,result);
    }
    return result;
  }

  private async authenticate(request: AuthRequest): Promise<AuthUser> {
    const token = /^Bearer (.+)$/i.exec(request.headers.authorization ?? '')?.[1];
    if (!token) throw new UnauthorizedException('AUTH_REQUIRED');
    if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) throw new Error('JWT_SECRET must be >=32 characters');
    let payload: JwtPayload;
    try {
      const decoded = verify(token, process.env.JWT_SECRET, {
        algorithms: ['HS256'], issuer: process.env.JWT_ISSUER ?? 'tamreedy-api',
        audience: process.env.JWT_AUDIENCE ?? 'tamreedy-mobile',
      });
      if (typeof decoded === 'string') throw new Error('invalid JWT');
      payload = decoded;
    } catch { throw new UnauthorizedException('INVALID_TOKEN'); }
    if (typeof payload.exp !== 'number' || typeof payload.sub !== 'string' || !uuid.test(payload.sub)) throw new UnauthorizedException('INVALID_SUBJECT');
    const result = await this.db.query(`SELECT u.id,u.role,u.status,u.must_change_password,u.auth_version,
      u.temporary_password_expires_at,ds.session_generation,ds.id AS active_session
      FROM users u LEFT JOIN device_sessions ds ON ds.user_id=u.id AND ds.id=$2::uuid AND ds.revoked_at IS NULL
      WHERE u.id=$1`,[payload.sub,typeof payload.dsi==='string' && uuid.test(payload.dsi) ? payload.dsi : null]);
    const row = result.rows[0];
    if (!row || row.status !== 'ACTIVE') throw new UnauthorizedException({code:'ACCOUNT_INACTIVE'});
    if ((payload.av ?? null) !== (row.auth_version ?? null) ||
        (row.temporary_password_expires_at && new Date(row.temporary_password_expires_at) <= new Date())) {
      throw new UnauthorizedException({code:'SESSION_REVOKED'});
    }
    if (payload.dsi != null && (!row.active_session ||
        (payload.sgen == null ? Number(row.session_generation) > 1 : payload.sgen !== Number(row.session_generation)))) {
      throw new UnauthorizedException({code:'SESSION_REVOKED'});
    }
    if (payload.dsi == null && process.env.NODE_ENV==='production' && process.env.ALLOW_LEGACY_UNBOUND_SESSIONS!=='true') {
      throw new UnauthorizedException({code:'DEVICE_SESSION_REQUIRED'});
    }
    if (row.must_change_password && !(request.url ?? '').startsWith('/v1/auth/')) {
      throw new ForbiddenException({code:'PASSWORD_CHANGE_REQUIRED'});
    }
    return {
      id: row.id,
      role: row.role as Role,
      deviceSessionId: typeof payload.dsi==='string' ? payload.dsi : undefined,
      sessionGeneration: typeof payload.sgen === 'number' ? payload.sgen : undefined,
    };
  }
}
