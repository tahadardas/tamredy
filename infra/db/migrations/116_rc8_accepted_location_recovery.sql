-- Match the sweep's chronological keyset and the fallback dispatch radius query.
CREATE INDEX nurse_locations_accepted_received
  ON nurse_locations (accepted_received_at, nurse_id)
  WHERE accepted_received_at IS NOT NULL;

CREATE INDEX nurse_locations_accepted_geo
  ON nurse_locations USING gist (
    (ST_SetSRID(ST_MakePoint(accepted_longitude,accepted_latitude),4326)::geography)
  )
  WHERE accepted_location_source='GPS' AND accepted_received_at IS NOT NULL;
