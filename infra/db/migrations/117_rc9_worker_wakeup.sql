-- Low-latency hints only. dispatch_jobs and outbox_events stay the durable queues and
-- workers keep polling, so a lost notification delays work but never drops it.
-- PostgreSQL delivers NOTIFY after COMMIT and discards it on ROLLBACK.
CREATE FUNCTION notify_dispatch_ready() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.next_run_at <= clock_timestamp() THEN
    PERFORM pg_notify('tamreedy_dispatch_ready', '');
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER trg_dispatch_ready
AFTER INSERT OR UPDATE OF next_run_at ON dispatch_jobs
FOR EACH ROW EXECUTE FUNCTION notify_dispatch_ready();

CREATE FUNCTION notify_outbox_ready() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('tamreedy_outbox_ready', '');
  RETURN NULL;
END $$;

CREATE TRIGGER trg_outbox_ready
AFTER INSERT ON outbox_events
FOR EACH STATEMENT EXECUTE FUNCTION notify_outbox_ready();
