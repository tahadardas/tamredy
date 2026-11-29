ALTER TABLE care_requests ADD COLUMN travel_distance_snapshot jsonb;
ALTER TABLE care_requests ADD CONSTRAINT chk_travel_distance_snapshot CHECK (
  travel_distance_snapshot IS NULL OR
  (jsonb_typeof(travel_distance_snapshot)='object' AND travel_distance_m IS NOT NULL)
);
