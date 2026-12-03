import type { DbService } from '../db/db.service.js';

export async function nurseLicenseStatus(db: Pick<DbService, 'query'>, nurseId: string) {
  const result = await db.query<{ valid: boolean; hasApproval: boolean }>(`
    SELECT coalesce(bool_or(approved AND expires_at > now()), false) AS valid,
      coalesce(bool_or(approved), false) AS "hasApproval"
    FROM nurse_credentials WHERE nurse_id=$1`, [nurseId]);
  const license = result.rows[0];
  if (license?.valid) return 'VALID';
  return license?.hasApproval ? 'EXPIRED' : 'UNVERIFIED';
}
