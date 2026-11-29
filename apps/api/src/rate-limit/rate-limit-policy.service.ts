import { OperationalMetricsService } from '../observability/operational-metrics.service.js';
import { createHmac } from 'node:crypto';
import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, Injectable, Optional } from '@nestjs/common';
import { RateLimitStorageService } from './rate-limit-storage.service.js';

const minute=60_000;
const policies = {
  AUTH_LOGIN:[5,minute],AUTH_OTP_REQUEST:[3,10*minute],AUTH_OTP_VERIFY:[8,10*minute],AUTH_REFRESH:[20,minute],
  NORMAL_READ:[120,minute],NORMAL_WRITE:[60,minute],LOCATION_UPDATE:[30,10_000],HEARTBEAT:[20,minute],
  OFFER_ACCEPT:[24,minute],PAYMENT_MUTATION:[20,minute],VOICE_SIGNAL:[120,minute],GUARDIAN_SOS:[10,minute],
  DOCUMENT_UPLOAD:[12,minute],UNVERIFIED:[120,minute],
  PREAUTH_HTTP:[4000,minute],PREAUTH_SUBJECT:[360,minute],WS_HANDSHAKE:[1600,minute],WS_HANDSHAKE_SUBJECT:[48,minute],
} as const;
export type RateOperation = keyof typeof policies;

export class RateLimitException extends HttpException {
  constructor(operation: RateOperation, readonly retryAfter: number, unavailable = false) {
    super({code:unavailable?'RATE_LIMIT_UNAVAILABLE':operation==='LOCATION_UPDATE'?'LOCATION_RATE_LIMITED':'RATE_LIMIT_EXCEEDED',
      operation,retryAfter},unavailable?503:429);
  }
}

@Catch(RateLimitException)
export class RateLimitResponseFilter implements ExceptionFilter<RateLimitException> {
  catch(error: RateLimitException, host: ArgumentsHost): void {
    const response=host.switchToHttp().getResponse();
    response.setHeader('Retry-After',String(error.retryAfter));
    response.status(error.getStatus()).json(error.getResponse());
  }
}

@Injectable()
export class RateLimitPolicyService {
  constructor(private readonly storage: RateLimitStorageService,
    @Optional() private readonly metrics: OperationalMetricsService = new OperationalMetricsService()) {}

  async enforce(operation:RateOperation, subject:string, scope='user', multiplier=1): Promise<void> {
    const auth=operation.startsWith('AUTH_');
    const [defaultLimit,window]=policies[operation];
    const configured=auth?defaultLimit:Number(process.env['RATE_LIMIT_'+operation] ?? defaultLimit);
    const limit=Number.isSafeInteger(configured) && configured>0 && configured<=10000 ? configured : defaultLimit;
    const local=operation==='GUARDIAN_SOS' || (operation==='LOCATION_UPDATE'
      ? process.env.RATE_LIMIT_GPS_LOCAL_FALLBACK==='true'
      : !auth && process.env.RATE_LIMIT_OPERATIONS_LOCAL_FALLBACK!=='false');
    // Hash every subject, including account identifiers, addresses and refresh token identifiers.
    const key=createHmac('sha256',process.env.JWT_SECRET ?? 'local-rate-limit').update(`${operation}:${scope}:${subject}`).digest('hex');
    const seconds=await this.metrics.time('rate_limit_duration',()=>this.storage.take(key,limit*multiplier,window,local,auth));
    if (seconds===null) throw new RateLimitException(operation,1,true);
    if (seconds>0) throw new RateLimitException(operation,seconds);
  }
}
