import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import jwt, { type JwtPayload } from 'jsonwebtoken';
import { perfStage } from '../../../../packages/backend-policy/perf-trace.mjs';
import { DbService } from '../db/db.service.js';

const { verify } = jwt;
export const identityUuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export type Role = 'PATIENT' | 'NURSE' | 'ADMIN' | 'CLINICAL_REVIEWER';
export interface AuthUser { id: string; role: Role; deviceSessionId?: string; sessionGeneration?: number; }
export interface AuthRequest { headers: { authorization?: string }; user?: AuthUser; url?: string }
export type VerifiedIdentity = JwtPayload & {sub:string;exp:number};
interface IdentityRow {
  id:string;role:Role;status:string;must_change_password:boolean;
  auth_version:string|null;temporary_password_expires_at:Date|null;
  active_session:string|null;session_generation:number|null;
}

@Injectable()
export class RequestIdentityService {
  constructor(private readonly db: DbService) {}
  private readonly cache = new WeakMap<AuthRequest, Promise<AuthUser>>();
  resolve(request: AuthRequest, beforeDatabase?:(identity:VerifiedIdentity)=>Promise<void>): Promise<AuthUser> {
    let result = this.cache.get(request);
    if (!result) {
      result = this.authenticate(request,beforeDatabase);
      this.cache.set(request,result);
    }
    return result;
  }

  private async authenticate(request:AuthRequest,beforeDatabase?:(identity:VerifiedIdentity)=>Promise<void>) {
    const token=/^Bearer ([^\s]+)$/i.exec(request.headers.authorization??'')?.[1];
    if (!token) throw new UnauthorizedException('AUTH_REQUIRED');
    const payload=this.verifySignedToken(token);
    await beforeDatabase?.(payload);
    const started=performance.now();
    const user=await this.authorizeVerifiedIdentity(payload,(request.url??'').startsWith('/v1/auth/'));
    perfStage('api.authentication',performance.now()-started);
    return user;
  }

  verifySignedToken(token:string):VerifiedIdentity {
    if (token.length>4096 || !/^[^\s]+$/.test(token)) throw new UnauthorizedException('INVALID_TOKEN');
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
    if (typeof payload.exp!=='number' || typeof payload.sub!=='string' || !identityUuid.test(payload.sub)) {
      throw new UnauthorizedException('INVALID_SUBJECT');
    }
    return payload as VerifiedIdentity;
  }

  async loadIdentityRows(userId:string, sessionIds:string[]):Promise<IdentityRow[]> {
    return (await this.db.query<IdentityRow>(`SELECT u.id,u.role,u.status,u.must_change_password,u.auth_version,
      u.temporary_password_expires_at,ds.session_generation,ds.id AS active_session
      FROM users u LEFT JOIN device_sessions ds ON ds.user_id=u.id AND ds.id=ANY($2::uuid[]) AND ds.revoked_at IS NULL
      WHERE u.id=$1`,[userId,sessionIds])).rows;
  }

  /** Same predicate as loadIdentityRows for several recipients at once; rows are matched back by user. */
  async loadIdentityRowsBatch(requests:{userId:string;sessionIds:string[]}[]):Promise<IdentityRow[][]> {
    const rows=(await this.db.query<IdentityRow>(`SELECT u.id,u.role,u.status,u.must_change_password,u.auth_version,
      u.temporary_password_expires_at,ds.session_generation,ds.id AS active_session
      FROM users u LEFT JOIN device_sessions ds ON ds.user_id=u.id AND ds.id=ANY($2::uuid[]) AND ds.revoked_at IS NULL
      WHERE u.id=ANY($1::uuid[])`,[[...new Set(requests.map(request=>request.userId))],
        [...new Set(requests.flatMap(request=>request.sessionIds))]])).rows;
    return requests.map(request=>rows.filter(row=>row.id===request.userId.toLowerCase()));
  }

  async authorizeVerifiedIdentity(payload:VerifiedIdentity,allowPasswordChange=false):Promise<AuthUser> {
    const ids=typeof payload.dsi==='string' && identityUuid.test(payload.dsi)?[payload.dsi]:[];
    return this.validateIdentityRows(payload,await this.loadIdentityRows(payload.sub,ids),allowPasswordChange);
  }

  validateIdentityRows(payload:VerifiedIdentity,rows:IdentityRow[],allowPasswordChange=false):AuthUser {
    if (payload.exp<=Date.now()/1000) throw new UnauthorizedException('INVALID_TOKEN');
    const row=rows[0];
    if (!row || row.status !== 'ACTIVE') throw new UnauthorizedException({code:'ACCOUNT_INACTIVE'});
    if ((payload.av ?? null) !== (row.auth_version ?? null) ||
        (row.temporary_password_expires_at && new Date(row.temporary_password_expires_at) <= new Date())) {
      throw new UnauthorizedException({code:'SESSION_REVOKED'});
    }
    const session=rows.find(candidate=>candidate.active_session===payload.dsi);
    if (payload.dsi != null && (!session ||
        (payload.sgen == null ? Number(session.session_generation) > 1 : payload.sgen !== Number(session.session_generation)))) {
      throw new UnauthorizedException({code:'SESSION_REVOKED'});
    }
    if (payload.dsi == null && process.env.NODE_ENV==='production' && process.env.ALLOW_LEGACY_UNBOUND_SESSIONS!=='true') {
      throw new UnauthorizedException({code:'DEVICE_SESSION_REQUIRED'});
    }
    if (row.must_change_password && !allowPasswordChange) {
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
