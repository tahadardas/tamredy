-- Compute the revision from committed offer membership. Dispatch and acceptance
-- never serialize over counters for unrelated offers owned by the same nurses.
-- The previous revision table remains intact for historical inspection.
DROP TRIGGER offer_revision_insert ON request_offers;
DROP TRIGGER offer_revision_update ON request_offers;
DROP TRIGGER offer_revision_delete ON request_offers;
DROP TRIGGER request_offer_revision_update ON care_requests;

CREATE FUNCTION nurse_open_offer_revision(p_nurse_id uuid,p_snapshot_at timestamptz)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT encode(sha256(convert_to(coalesce(string_agg(
    concat_ws(':',o.id,o.expires_at,r.version),',' ORDER BY o.id
  ),''),'UTF8')),'hex')
  FROM request_offers o JOIN care_requests r ON r.id=o.request_id
  WHERE o.nurse_id=p_nurse_id AND o.status='OPEN' AND o.expires_at>p_snapshot_at AND r.status='OFFERING'
$$;
