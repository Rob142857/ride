-- Ride import 09 (12 Dec 2026): indexes and triggers. Every statement is IF NOT EXISTS, so a re-run changes nothing.
-- Run by scripts/apply-ride-import.mjs after files 01 to 08 (the triggers name columns those files add).
-- The design calls this "file 8".
CREATE UNIQUE INDEX IF NOT EXISTS idx_trips_user_external ON trips(user_id, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ride_logs_trip_end ON ride_logs(trip_id, track_end_ms);
CREATE TRIGGER IF NOT EXISTS trips_locked_never_public BEFORE UPDATE OF is_public ON trips
WHEN NEW.is_public = 1 AND NEW.private_locked = 1 BEGIN SELECT RAISE(ABORT,'trip_private_locked'); END;
CREATE TRIGGER IF NOT EXISTS trips_lock_bool BEFORE UPDATE OF private_locked ON trips
WHEN NEW.private_locked NOT IN (0,1) BEGIN SELECT RAISE(ABORT,'bad_private_locked'); END;
