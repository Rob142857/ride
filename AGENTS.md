# Ride: start here

Open-source trip planner (AGPL): waypoints, routes, journal, photos, live ride mode, share links, GPS track days, and an MCP server for agents. Live at ride.incitat.io.

## Layout
- `api/`: one Cloudflare Worker. `worker.js` routes; each handler file is one subject. D1 for data, KV for sessions, R2 for photos.
- `public/`: plain browser scripts, no build step. `app-core.js` makes `App`; the `*-controller.js` files add to it. `map.js` is the Leaflet map.
- A new script goes in both `public/index.html` and the list in `public/sw.js`, or it is missing offline.
- `tests/`: API and logic, run against the real router with SQLite. `e2e/mobile/`: phone tests with every network call stubbed.

## Two kinds of trip
- **Planned trip:** has waypoints. May be shared.
- **Track trip:** GPS points and no waypoints. Made by a token through `POST /api/track-trips`, locked private. Points go in through `POST /api/trips/:id/track` as `{ t, lat, lng, kmh? }`, oldest first. Sending the same points again is safe. "0 waypoints" is normal for one. `public/js/track-day.js` draws it.

## Check, change, ship
1. pnpm only: `pnpm install --frozen-lockfile`. There is no package-lock.json. Install scripts are blocked except esbuild and workerd (`allowBuilds` in pnpm-workspace.yaml).
2. `pnpm run lint` (0 errors), `pnpm run test:api`, `pnpm run test:mobile`.
3. Get a review. Note the live version (`pnpm exec wrangler deployments list`): that is the rollback.
4. `pnpm run deploy` stamps the build id and the `?v=` on assets, then deploys. Commit the stamp.
5. Undo: `pnpm exec wrangler rollback <version-id>`.
Restore a database export: docs/restore.md. MCP: docs/mcp.md. Ride recording: docs/ride-recording.md.

## Red lines
- Location is private. No real coordinates, trips or names in tests, screenshots, logs or commits.
- A shared page never carries track points, private notes, check-ins or live position.
- App pages allow no inline scripts or handlers (`api/csp.js`). Put user text in with `textContent` or `UI.escapeHtml`.
- Read a trip only through its owner check. Someone else's trip answers 404.
- Database changes need the owner's yes. Rows reach 1.7 MB, so use `scripts/restore-d1.mjs` and not `d1 execute --file`.
