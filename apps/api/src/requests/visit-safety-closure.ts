import type { PoolClient } from 'pg';
import { conflict } from '../common/errors.js';

export async function closeVisitSafetySessions(client: PoolClient, requestId: string, assignmentId?: string|null) {
  const sessions = (await client.query<{id: string;assignment_id:string}>(`
    SELECT ss.id,ss.assignment_id FROM safety_sessions ss JOIN request_assignments a ON a.id=ss.assignment_id
    WHERE a.request_id=$1 ORDER BY ss.id FOR UPDATE OF ss
  `, [requestId])).rows;
  if ((await client.query(`
    SELECT 1 FROM emergency_events e LEFT JOIN safety_cases sc ON sc.emergency_event_id=e.id
    WHERE e.session_id=ANY($1::uuid[]) AND
      (e.state NOT IN ('RESOLVED','FALSE_ALARM','CLOSED') OR sc.state<>'RESOLVED')
    UNION ALL
    SELECT 1 FROM safety_alerts al LEFT JOIN safety_cases sc ON sc.alert_id=al.id
    WHERE al.session_id=ANY($1::uuid[]) AND sc.state IS DISTINCT FROM 'RESOLVED'
    UNION ALL
    SELECT 1 FROM safety_aborts sa JOIN request_assignments a ON a.id=sa.assignment_id
      JOIN emergency_events e ON e.id=sa.emergency_event_id
      LEFT JOIN safety_cases sc ON sc.emergency_event_id=e.id
    WHERE a.request_id=$2 AND
      (e.state NOT IN ('RESOLVED','FALSE_ALARM','CLOSED') OR sc.state<>'RESOLVED')
    UNION ALL
    SELECT 1 FROM incidents i WHERE i.request_id=$2 AND i.status<>'RESOLVED'
      AND i.severity IN ('HIGH','CRITICAL')
      AND NOT EXISTS (SELECT 1 FROM safety_aborts sa JOIN safety_cases sc
        ON sc.emergency_event_id=sa.emergency_event_id WHERE sa.incident_id=i.id AND sc.state='RESOLVED')
    LIMIT 1
  `, [sessions.map(session=>session.id),requestId])).rowCount) conflict('STALLED_REQUEST_SAFETY_CASE_OPEN');

  const current=sessions.filter(session=>session.assignment_id===assignmentId).map(session=>session.id);
  if (!current.length) return;
  await client.query(`UPDATE safety_checkins SET state='CANCELLED'
    WHERE session_id=ANY($1::uuid[]) AND state='PENDING'`, [current]);
  await client.query(`UPDATE safety_sessions SET checked_out_at=now(),next_checkin_at=NULL
    WHERE id=ANY($1::uuid[]) AND checked_out_at IS NULL`, [current]);
}
