-- Ride import 06 (12 Dec 2026): one ALTER. Applied by scripts/apply-ride-import.mjs (skips when the column exists).
ALTER TABLE ride_logs ADD COLUMN point_count INTEGER;
