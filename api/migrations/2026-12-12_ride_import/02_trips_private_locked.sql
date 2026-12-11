-- Ride import 02 (12 Dec 2026): one ALTER. Applied by scripts/apply-ride-import.mjs (skips when the column exists).
ALTER TABLE trips ADD COLUMN private_locked INTEGER NOT NULL DEFAULT 0;
