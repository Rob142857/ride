-- Ride import 01 (12 Dec 2026): one ALTER. Applied by scripts/apply-ride-import.mjs (skips when the column exists).
ALTER TABLE trips ADD COLUMN external_id TEXT;
