import { CanActivate, ExecutionContext, HttpException, Injectable, UnauthorizedException } from '@nestjs/common';
import { RequestIdentityService, type AuthRequest } from '../auth/request-identity.service.js';
import { OperationalMetricsService } from '../observability/operational-metrics.service.js';
import { RateLimitException, RateLimitPolicyService, type RateOperation } from './rate-limit-policy.service.js';

const authOperations = new Map<string,RateOperation>([
  ['/v1/auth/login','AUTH_LOGIN'],['/v1/auth/otp/request','AUTH_OTP_REQUEST'],
  ['/v1/auth/otp/verify','AUTH_OTP_VERIFY'],['/v1/auth/refresh','AUTH_REFRESH'],
]);

interface HttpRequest extends AuthRequest {
  path:string;
  method:string;
  ip?:string;
  socket:{remoteAddress?:string};
  body?:Record<string,unknown>;
  is(contentType:string): string|false|null;
}

interface HttpResponse {
  setHeader(name:string,value:string):void;
}

function operationFor(request: HttpRequest): RateOperation {
  const path=request.path.toLowerCase().replace(/\/+$/,'');
  const credential=authOperations.get(path);
  if (request.method==='POST' && credential) return credential;
  if (request.method==='PUT' && path==='/v1/nurse/me/location') return 'LOCATION_UPDATE';
  if (path==='/v1/nurse/me/heartbeat') return 'HEARTBEAT';
  if (/\/offers\/[^/]+\/accept\/?$/.test(path) || /\/proposals\/[^/]+\/accept\/?$/.test(path)) return 'OFFER_ACCEPT';
  if (/\/(collect|settle|tip)\/?$/.test(path)) return 'PAYMENT_MUTATION';
  if (/\/signal\/?$/.test(path)) return 'VOICE_SIGNAL';
  if (/\/safety\/sos\/?$/.test(path)) return 'GUARDIAN_SOS';
  if (request.method==='POST' && request.is('multipart/form-data')) return 'DOCUMENT_UPLOAD';
  return request.method==='GET' || request.method==='HEAD' ? 'NORMAL_READ' : 'NORMAL_WRITE';
}

@Injectable()
export class AuthenticatedRateLimitGuard implements CanActivate {
  constructor(private readonly identity:RequestIdentityService, private readonly policy:RateLimitPolicyService,
    private readonly metrics:OperationalMetricsService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType()!=='http') return true;
    const req=context.switchToHttp().getRequest<HttpRequest>();
    const res=context.switchToHttp().getResponse<HttpResponse>();
    const operation=operationFor(req);
    const ip=req.ip ?? req.socket.remoteAddress ?? 'unknown';
    try {
      const authorization=req.headers.authorization;
      if (authorization!==undefined && (typeof authorization!=='string' || authorization.length>4096 ||
        !/^Bearer [^\s]+$/i.test(authorization))) {
        await this.policy.enforce('UNVERIFIED',ip,'ip');
        throw new UnauthorizedException('INVALID_TOKEN');
      }
      await this.policy.enforce('PREAUTH_HTTP',ip,'ip');
      if (operation.startsWith('AUTH_')) {
        await this.policy.enforce(operation,ip,'ip',4);
        const raw=operation==='AUTH_REFRESH'?req.body?.refreshToken:req.body?.phone;
        if (typeof raw==='string' && raw.length<=200) {
          const normalized=operation==='AUTH_REFRESH'?raw.trim():raw.normalize('NFKC').replace(/[^\d]/g,'');
          if (normalized) await this.policy.enforce(operation,normalized,'account');
        }
        return true;
      }
      if (!req.headers.authorization) {
        await this.policy.enforce(operation,ip,'ip');
        return true;
      }
      const authStart=performance.now();
      let id: string;
      try {
        id=(await this.identity.resolve(req, identity=>this.policy.enforce('PREAUTH_SUBJECT',identity.sub))).id;
      } catch(error) {
        if (error instanceof RateLimitException || !(error instanceof HttpException)) throw error;
        await this.policy.enforce('UNVERIFIED',ip,'ip');
        // Public routes can still handle an expired token as anonymous.
        await this.policy.enforce(operation,ip,'ip');
        return true;
      } finally { this.metrics.observe('auth_duration',performance.now()-authStart); }
      // The ingestion service consumes this quota for both transports.
      if (operation!=='LOCATION_UPDATE') await this.policy.enforce(operation,id);
      return true;
    } catch(error) {
      if (error instanceof RateLimitException) res.setHeader('Retry-After',String(error.retryAfter));
      throw error;
    }
  }
}
