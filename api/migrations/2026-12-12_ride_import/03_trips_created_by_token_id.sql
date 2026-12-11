-- Ride import 03 (12 Dec 2026): one ALTER. Applied by scripts/apply-ride-import.mjs (skips when the column exists).
ALTER TABLE trips ADD COLUMN created_by_token_id TEXT;
