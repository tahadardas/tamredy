import type { PoolClient } from 'pg';

/** Queue privacy-safe notifications only for nurses eligible to browse the published request. */
export async function notifyMarketplaceNurses(client: PoolClient, requestId: string): Promise<void> {
  await client.query(`WITH candidates AS MATERIALIZED (
    SELECT r.id,r.version,r.open_expires_at,n.id AS nurse_id,n.user_id
    FROM care_requests r JOIN nurse_skills sk ON sk.service_id=r.service_id AND sk.approved
    JOIN nurses n ON n.id=sk.nurse_id AND n.verified JOIN users u ON u.id=n.user_id AND u.status='ACTIVE'
    WHERE r.id=$1 AND r.status='OPEN_FOR_PROPOSALS' AND r.open_expires_at>statement_timestamp()
      AND r.clinical_approval_status IN ('NOT_REQUIRED','APPROVED')
  ), rating AS MATERIALIZED (SELECT commission_global_mean() AS mean WHERE EXISTS(SELECT 1 FROM candidates))
  INSERT INTO outbox_events(event_type,aggregate_id,payload)
  SELECT 'marketplace.request.published',c.id,jsonb_build_object(
    'eventType','marketplace.request.published','requestId',c.id,'entityVersion',c.version,
    'recipientUserId',c.user_id,'recipientRole','NURSE','targetApp','NURSE_APP','priority','HIGH',
    'deepLink','tamreedy://nurse/marketplace/' || c.id::text,'expiresAt',c.open_expires_at,'createdAt',statement_timestamp())
  FROM candidates c CROSS JOIN rating
  WHERE cardinality(nurse_eligibility_reasons_with_mean(c.nurse_id,c.id,'BROWSE',NULL,NULL,NULL,NULL,false,rating.mean))=0`,[requestId]);
}
