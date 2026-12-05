import { HttpException, Injectable } from '@nestjs/common';
import type { Socket } from 'socket.io';
import { coalesce } from './coalesce.js';
import { identityUuid, RequestIdentityService, type VerifiedIdentity } from '../auth/request-identity.service.js';

export function appForRole(role:string) {
  return role==='PATIENT'?'PATIENT_APP':role==='NURSE'?'NURSE_APP':'ADMIN_WEB';
}

@Injectable()
export class SocketSessionAuthorizationService {
  constructor(private readonly identity:RequestIdentityService) {}

  // A burst of events shares one query; a single event keeps the single-recipient query.
  private readonly identityRows=coalesce(async (requests:{userId:string;sessionIds:string[]}[])=>
    requests.length===1 ? [await this.identity.loadIdentityRows(requests[0]!.userId,requests[0]!.sessionIds)]
      : this.identity.loadIdentityRowsBatch(requests));

  async eligible(userId:string,candidates:Socket[],role:string,app:string):Promise<Socket[]> {
    const sockets=candidates.filter(socket=>socket.data.auth?.sub===userId);
    if (!sockets.length) return [];
    const ids=[...new Set(sockets.flatMap(socket=>{
      const id:unknown=socket.data.auth.dsi;
      return typeof id==='string' && identityUuid.test(id)?[id]:[];
    }))];
    const rows=await this.identityRows({userId,sessionIds:ids});
    return sockets.filter(socket=>{
      try {
        const user=this.identity.validateIdentityRows(socket.data.auth as VerifiedIdentity,rows);
        return user.role===role && socket.data.role===role && socket.data.appType===app;
      } catch(error) {
        if (!(error instanceof HttpException)) throw error;
        socket.disconnect(true);
        return false;
      }
    });
  }
}
