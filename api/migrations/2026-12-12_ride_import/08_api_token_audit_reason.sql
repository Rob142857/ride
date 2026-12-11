-- Ride import 08 (12 Dec 2026): one ALTER. Applied by scripts/apply-ride-import.mjs (skips when the column exists).
ALTER TABLE api_token_audit ADD COLUMN reason TEXT;
