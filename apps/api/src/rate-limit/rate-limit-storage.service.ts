import { randomUUID } from 'node:crypto';
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Redis } from 'ioredis';

const consume = `
local clock = redis.call('TIME')
local now = clock[1]*1000 + math.floor(clock[2]/1000)
local limit, window = tonumber(ARGV[1]), tonumber(ARGV[2])
local previous = redis.call('HMGET', KEYS[1], 'tokens', 'time')
local tokens = math.min(limit, (tonumber(previous[1]) or limit)
  + math.max(0, now-(tonumber(previous[2]) or now))*limit/window)
if tokens < 1 then return math.max(1,math.ceil((1-tokens)*window/limit/1000)) end
redis.call('HSET', KEYS[1], 'tokens', tokens-1, 'time', now)
redis.call('PEXPIRE', KEYS[1], window)
return 0
`;

const strictWindow=`
local clock=redis.call('TIME')
local now=clock[1]*1000+math.floor(clock[2]/1000)
local limit,window=tonumber(ARGV[1]),tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',now-window)
if redis.call('ZCARD',KEYS[1])>=limit then
  local first=redis.call('ZRANGE',KEYS[1],0,0,'WITHSCORES')
  return math.max(1,math.ceil((tonumber(first[2])+window-now)/1000))
end
redis.call('ZADD',KEYS[1],now,ARGV[3])
redis.call('PEXPIRE',KEYS[1],window)
return 0
`;

@Injectable()
export class RateLimitStorageService implements OnModuleDestroy {
  private readonly buckets = new Map<string,{tokens:number; time:number; expires:number; history?:number[]}>();
  private readonly redis = process.env.REDIS_URL ? new Redis(process.env.REDIS_URL,{
    enableOfflineQueue:false,maxRetriesPerRequest:0,connectTimeout:500,commandTimeout:350,
  }) : null;

  constructor() {
    // The operation-level fallback controls behavior when a connection is interrupted.
    this.redis?.on('error',()=>undefined);
  }

  async take(key: string, limit: number, window: number, localFallback: boolean, strict=false): Promise<number|null> {
    if (this.redis) {
      try {
        return Number(await this.redis.eval(strict?strictWindow:consume,1,
          (strict?'tamreedy:rate:strict:v1:':'tamreedy:rate:v1:')+key,limit,window,...(strict?[randomUUID()]:[])));
      } catch {
        if (!localFallback) return null;
      }
    } else if (!localFallback && process.env.NODE_ENV==='production') return null;
    const now = Date.now();
    if (this.buckets.size>=12000 && !this.buckets.has(key)) {
      for (const [id,bucket] of this.buckets) if (bucket.expires<=now) this.buckets.delete(id);
      if (this.buckets.size>=12000) return null;
    }
    const previous = this.buckets.get(key);
    if (strict) {
      const history=(previous?.history??[]).filter(at=>at>now-window);
      if (history.length>=limit) return Math.max(1,Math.ceil((history[0]!+window-now)/1000));
      history.push(now);
      this.buckets.set(key,{tokens:0,time:now,expires:now+window,history});
      return 0;
    }
    const tokens = Math.min(limit,(previous?.tokens ?? limit)+Math.max(0,now-(previous?.time ?? now))*limit/window);
    if (tokens<1) return Math.max(1,Math.ceil((1-tokens)*window/limit/1000));
    this.buckets.set(key,{tokens:tokens-1,time:now,expires:now+window});
    return 0;
  }

  onModuleDestroy(): void { this.redis?.disconnect(); }
}
