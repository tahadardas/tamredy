import { CanActivate, ExecutionContext, Injectable, UnauthorizedException, ForbiddenException } from '@nestjs/common';
import { DbService } from '../db/db.service.js';
import { RequestIdentityService, type AuthRequest, type AuthUser, type Role } from './request-identity.service.js';
export type { AuthRequest, AuthUser, Role } from './request-identity.service.js';

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly identity: RequestIdentityService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthRequest>();
    request.user = await this.identity.resolve(request);
    return true;
  }
}
export async function requireActiveDeviceSession(
  db: DbService,
  userId: string,
  sessionId: unknown,
  sessionGeneration?: unknown,
): Promise<void> {
  if (sessionId === undefined || sessionId === null) {
    if (process.env.NODE_ENV === 'production' && process.env.ALLOW_LEGACY_UNBOUND_SESSIONS !== 'true') {
      throw new UnauthorizedException({ code: 'DEVICE_SESSION_REQUIRED' });
    }
    return;
  }
  if (typeof sessionId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sessionId)) {
    throw new UnauthorizedException({ code: 'SESSION_REVOKED' });
  }
  const result = await db.query(
    'SELECT session_generation FROM device_sessions WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL',
    [sessionId, userId],
  );
  if (!result.rows.length) throw new UnauthorizedException({ code: 'SESSION_REVOKED' });
  const dbGen = Number(result.rows[0].session_generation ?? 1);
  if (sessionGeneration !== undefined && sessionGeneration !== null) {
    if (Number(sessionGeneration) !== dbGen) {
      throw new UnauthorizedException({ code: 'SESSION_REVOKED' });
    }
  } else if (dbGen > 1) {
    throw new UnauthorizedException({ code: 'SESSION_REVOKED' });
  }
}
export function requireRole(user: AuthUser, role: Role): void {
  if (user.role !== role) throw new ForbiddenException({code:'ROLE_NOT_ALLOWED'});
}
export function requireAnyRole(user: AuthUser, roles: Role[]): void {
  if (!roles.includes(user.role)) throw new ForbiddenException({code:'ROLE_NOT_ALLOWED'});
}
