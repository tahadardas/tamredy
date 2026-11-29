import { Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { validLocation } from '../../../../packages/backend-policy/live-location.mjs';
import { LiveLocationReadService } from '../live-location/live-location-read.service.js';
import { CASH_CURRENCY_CODE } from '../pricing/cash-currency.js';

@Injectable()
export class NurseWorkStatusDerivationService {
  constructor(@Optional() private readonly locations?: LiveLocationReadService) {}

  async restore(client: PoolClient,nurseId:string,pauseWhenIdle=false) {
    const {rows:[nurse]}=await client.query(`
      SELECT n.availability_intent,u.status,u.closure_requested_at,
        CASE WHEN a.id IS NULL THEN NULL WHEN r.status='IN_SERVICE' THEN 'IN_SERVICE'
          WHEN r.status IN ('EN_ROUTE','ARRIVED') THEN 'EN_ROUTE' ELSE 'RESERVED' END AS active_status,
        (n.verified AND EXISTS (SELECT 1 FROM nurse_credentials nc WHERE nc.nurse_id=n.id
          AND nc.approved AND nc.expires_at>statement_timestamp())) AS credentialed,
        n.last_heartbeat_at >= statement_timestamp()-coalesce((settings.value->>'maxHeartbeatAgeSeconds')::int,120)
          * interval '1 second' AS heartbeat_fresh,
        coalesce((settings.value->>'maxLocationAgeSeconds')::int,120) AS location_age,
        coalesce((settings.value->>'maxLocationAccuracyMeters')::int,100) AS location_accuracy,
        NOT EXISTS (SELECT 1 FROM safety_cases sc JOIN emergency_events e ON e.id=sc.emergency_event_id
          WHERE e.reporter_user_id=n.user_id AND sc.state<>'RESOLVED') AS safety_clear
      FROM nurses n JOIN users u ON u.id=n.user_id
      LEFT JOIN request_assignments a ON a.nurse_id=n.id AND a.status='ACTIVE'
      LEFT JOIN care_requests r ON r.id=a.request_id
      LEFT JOIN app_settings settings ON settings.key='dispatch' WHERE n.id=$1`,[nurseId]);
    if (!nurse) return;
    const pause=pauseWhenIdle && !nurse.active_status;
    let status=nurse.active_status as string|null;
    if (!status) {
      if (nurse.status==='SUSPENDED') status='SUSPENDED';
      else if (pause || nurse.availability_intent==='PAUSED') status='PAUSED';
      else if (nurse.status==='ACTIVE' && !nurse.closure_requested_at && nurse.availability_intent==='AVAILABLE'
        && nurse.credentialed && nurse.heartbeat_fresh && nurse.safety_clear) {
        const financial=await client.query<{blocked:boolean}>(
          'SELECT blocked FROM nurse_currency_financial_position($1,$2)',[nurseId,CASH_CURRENCY_CODE]);
        if (!financial.rows[0]?.blocked && this.locations) {
          let location;
          try {
            location=await this.locations.getNurseLocation(nurseId,client);
          } catch (error) {
            if (!(error instanceof ServiceUnavailableException)) throw error;
          }
          if (location && validLocation(location,nurse.location_age,nurse.location_accuracy)) status='AVAILABLE';
        }
      }
    }
    await client.query(`UPDATE nurses SET work_status=$2,updated_at=statement_timestamp(),
      availability_intent=CASE WHEN $3::boolean THEN 'PAUSED' ELSE availability_intent END
      WHERE id=$1`,[nurseId,status??'OFFLINE',pause]);
  }
}
