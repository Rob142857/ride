# Restoring ride-db from an export

Why a script: Ride rows reach 1.7 MB (route geometry). `wrangler d1 execute --file` fails with SQLITE_TOOBIG on them, so use `scripts/restore-d1.mjs`.

1. Export (blocks the database for about 15 s, so not at a busy hour): `npx wrangler d1 export ride-db --remote --output <folder>/ride.sql`
2. Make a NEW empty database: `npx wrangler d1 create ride-restore-<date>`
3. Restore (about 5 minutes for 21 MB; needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in the environment):
   `node scripts/restore-d1.mjs <folder>/ride.sql ride-restore-<date>`
   It refuses `ride-db` and any database that is not empty. It ends with PASS (every table: row count + SHA-256 match; index and trigger counts match) or FAIL with the table named.
4. Putting it in service is a separate change with Rob's yes: point `database_id` in wrangler.toml at the new database, deploy, smoke-test. The old database stays untouched as the rollback.
5. Delete the export file and any scratch database when done (the export holds real data).

Proven 30 Nov 2026: real ride-db export into a scratch database, 22 tables, 2009 rows, 72 split values, PASS. Not covered: BLOB columns (the script stops with a message), R2 attachments, D1 Time Travel (the first choice for a recent mistake).
