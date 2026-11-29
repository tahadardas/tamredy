import { HttpException, Injectable } from '@nestjs/common';
import type { Socket } from 'socket.io';
import { identityUuid, RequestIdentityService, type VerifiedIdentity } from '../auth/request-identity.service.js';

export function appForRole(role:string) {
  return role==='PATIENT'?'PATIENT_APP':role==='NURSE'?'NURSE_APP':'ADMIN_WEB';
}

@Injectable()
export class SocketSessionAuthorizationService {
  constructor(private readonly identity:RequestIdentityService) {}

  async eligible(userId:string,candidates:Socket[],role:string,app:string):Promise<Socket[]> {
    const sockets=candidates.filter(socket=>socket.data.auth?.sub===userId);
    if (!sockets.length) return [];
    const ids=[...new Set(sockets.flatMap(socket=>{
      const id:unknown=socket.data.auth.dsi;
      return typeof id==='string' && identityUuid.test(id)?[id]:[];
    }))];
    const rows=await this.identity.loadIdentityRows(userId,ids);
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
