-- Revision rows are derived from already constrained request_offers.
-- Avoid key-share locks on other nurses while an assignment owns its nurse row.
ALTER TABLE nurse_offer_revisions DROP CONSTRAINT nurse_offer_revisions_nurse_id_fkey;

CREATE FUNCTION remove_revision_for_deleted_nurse() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM nurse_offer_revisions WHERE nurse_id=OLD.id;
  RETURN OLD;
END
$$;
CREATE TRIGGER delete_nurse_offer_revision AFTER DELETE ON nurses
  FOR EACH ROW EXECUTE FUNCTION remove_revision_for_deleted_nurse();
