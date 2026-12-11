/** The track import (design-v4 Phase 1) routes and MCP tools are off unless API_IMPORT_ENABLED is "true". */
export function importEnabled(env) {
  return String(env?.API_IMPORT_ENABLED ?? '').trim().toLowerCase() === 'true';
}
