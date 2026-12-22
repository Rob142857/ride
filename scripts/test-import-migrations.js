/* Test helper: apply the 12 Dec ride_import migrations (one ALTER per file, then indexes) to an in-memory test DB. Safe to call twice. */
const fs = require('node:fs');
const path = require('node:path');
const dir = path.join(__dirname, '..', 'api', 'migrations', '2026-12-12_ride_import');
module.exports = function applyImportMigrations(db) {
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
    try { db.exec(fs.readFileSync(path.join(dir, file), 'utf8')); }
    catch (error) { if (!/duplicate column/i.test(String(error.message))) throw error; }
  }
};
