ALTER TABLE dispatch_jobs
  ADD COLUMN wave_started_at timestamptz,
  ADD COLUMN wave_deadline_at timestamptz,
  ADD COLUMN wave_radius_m integer,
  ADD CONSTRAINT dispatch_job_wave_window CHECK (
    num_nonnulls(wave_started_at,wave_deadline_at,wave_radius_m)=0 OR
    (num_nonnulls(wave_started_at,wave_deadline_at,wave_radius_m)=3
      AND wave_deadline_at>wave_started_at AND wave_radius_m>0)
  );
