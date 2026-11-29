CREATE TABLE nurse_offer_revisions (
  nurse_id uuid PRIMARY KEY REFERENCES nurses(id) ON DELETE CASCADE,
  revision bigint NOT NULL DEFAULT 0
);

CREATE FUNCTION bump_nurse_offer_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    INSERT INTO nurse_offer_revisions(nurse_id,revision)
    SELECT DISTINCT nurse_id,1 FROM new_offers ORDER BY nurse_id
    ON CONFLICT(nurse_id) DO UPDATE SET revision=nurse_offer_revisions.revision+1;
  ELSIF TG_OP='DELETE' THEN
    INSERT INTO nurse_offer_revisions(nurse_id,revision)
    SELECT DISTINCT o.nurse_id,1 FROM old_offers o JOIN nurses n ON n.id=o.nurse_id ORDER BY o.nurse_id
    ON CONFLICT(nurse_id) DO UPDATE SET revision=nurse_offer_revisions.revision+1;
  ELSE
    INSERT INTO nurse_offer_revisions(nurse_id,revision)
    SELECT nurse_id,1 FROM (
      SELECT n.nurse_id FROM new_offers n JOIN old_offers o USING(id) WHERE n IS DISTINCT FROM o
      UNION SELECT o.nurse_id FROM new_offers n JOIN old_offers o USING(id) WHERE n.nurse_id<>o.nurse_id
    ) affected ORDER BY nurse_id
    ON CONFLICT(nurse_id) DO UPDATE SET revision=nurse_offer_revisions.revision+1;
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER offer_revision_insert AFTER INSERT ON request_offers
  REFERENCING NEW TABLE AS new_offers FOR EACH STATEMENT EXECUTE FUNCTION bump_nurse_offer_revision();
CREATE TRIGGER offer_revision_update AFTER UPDATE ON request_offers
  REFERENCING NEW TABLE AS new_offers OLD TABLE AS old_offers FOR EACH STATEMENT EXECUTE FUNCTION bump_nurse_offer_revision();
CREATE TRIGGER offer_revision_delete AFTER DELETE ON request_offers
  REFERENCING OLD TABLE AS old_offers FOR EACH STATEMENT EXECUTE FUNCTION bump_nurse_offer_revision();

CREATE FUNCTION bump_offer_revision_on_request_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO nurse_offer_revisions(nurse_id,revision)
  SELECT DISTINCT offer.nurse_id,1 FROM changed_requests n JOIN previous_requests o USING(id)
  JOIN request_offers offer ON offer.request_id=n.id AND offer.status='OPEN'
  WHERE (n.status='OFFERING') IS DISTINCT FROM (o.status='OFFERING')
  ORDER BY offer.nurse_id
  ON CONFLICT(nurse_id) DO UPDATE SET revision=nurse_offer_revisions.revision+1;
  RETURN NULL;
END
$$;
CREATE TRIGGER request_offer_revision_update AFTER UPDATE ON care_requests
  REFERENCING NEW TABLE AS changed_requests OLD TABLE AS previous_requests
  FOR EACH STATEMENT EXECUTE FUNCTION bump_offer_revision_on_request_change();
