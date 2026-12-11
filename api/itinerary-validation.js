/** Validate planner structure at the account API boundary without logging contents. */
const validDate = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};

/**
 * Trip settings keys Ride accepts (design-v4 1.1). Found in the app and API
 * code on 12 Dec 2026, plus `routing` (B1 on live data, 12 Dec review: routing,
 * importState, itinerary, routingProfile, waypoint_order). track_feeds_live is session-only.
 */
export const SETTINGS_KEYS = Object.freeze(['itinerary', 'track_feeds_live', 'waypoint_order', 'importState', 'share', 'routing', 'routingProfile', 'fuelEnabled', 'fuelRate', 'fuelPrice']);

const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Settings keys check. Returns null, or { error: 'invalid_settings', key, message }.
 * - A key not on SETTINGS_KEYS is refused, except an unchanged copy of a key
 *   already stored on this trip (`stored`): the app sends the whole settings
 *   object back on every save, so an older key it cannot remove must not block
 *   the save. A new or changed unknown key is always refused.
 * - track_feeds_live is refused whenever a token makes the call (`apiToken`),
 *   and must be true or false.
 */
export function checkSettingsKeys(settings, { apiToken = null, stored = null } = {}) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return null;
  const refuse = (key, message) => ({ error: 'invalid_settings', key, message });
  const storedObject = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  for (const key of Object.keys(settings)) {
    if (key === 'track_feeds_live') {
      if (apiToken) return refuse(key, 'track_feeds_live can only be set from a signed-in Ride session');
      if (typeof settings[key] !== 'boolean') return refuse(key, 'track_feeds_live must be true or false');
      continue;
    }
    if (SETTINGS_KEYS.includes(key)) continue;
    if (Object.prototype.hasOwnProperty.call(storedObject, key) && sameJson(storedObject[key], settings[key])) continue;
    return refuse(key, `Unknown settings key: ${key.slice(0, 64)}`);
  }
  return null;
}

export function validateTripSettings(settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return 'Settings must be an object';
  const plan = settings.itinerary;
  if (plan === undefined) return null;
  if (!plan || typeof plan !== 'object' || Array.isArray(plan) || plan.version !== 1 || !Array.isArray(plan.stops) || !plan.stops.length) return 'A version 1 itinerary with stops is required';
  if (!validDate(plan.startDate)) return 'A valid itinerary departure date is required';
  if (plan.fuel && [plan.fuel.pricePerLitre, plan.fuel.litresPer100Km].some(value => !Number.isFinite(value) || value <= 0)) return 'Itinerary fuel values must be positive numbers';
  if (plan.dailyBudgetHours) {
    if (typeof plan.dailyBudgetHours !== 'object' || Array.isArray(plan.dailyBudgetHours)) return 'Daily time allocations must be an object';
    const hours = Object.values(plan.dailyBudgetHours);
    if (hours.some(value => !Number.isFinite(value) || value < 0) || hours.reduce((sum, value) => sum + value, 0) > 24) return 'Daily time allocations must be non-negative and total no more than 24 hours';
  }
  const ids = new Set();
  for (const stop of plan.stops) {
    if (!stop || typeof stop !== 'object' || typeof stop.id !== 'string' || !stop.id || ids.has(stop.id)) return 'Itinerary stop IDs must be unique strings';
    ids.add(stop.id);
    if (typeof stop.name !== 'string' || !stop.name) return 'Every itinerary stop needs a name';
    const nights = [stop.minNights, stop.plannedNights, stop.maxNights];
    if (nights.some(value => !Number.isInteger(value) || value < 0) || nights[0] > nights[1] || nights[1] > nights[2]) return 'Itinerary nights must be whole numbers within the permitted range';
    if (stop.fixedDate && (!validDate(stop.fixedDate) || !['arrival', 'departure', 'withinStay'].includes(stop.anchorMode || 'arrival'))) return 'Itinerary fixed-date anchor is invalid';
    if (stop.leg && [stop.leg.distanceKm, stop.leg.durationHours].some(value => value !== undefined && (!Number.isFinite(value) || value < 0))) return 'Itinerary leg distance and hours must be non-negative numbers';
    for (const key of ['work', 'outreach', 'appointments', 'privateJournalRefs']) if (stop[key] !== undefined && !Array.isArray(stop[key])) return `Itinerary ${key} must be an array`;
  }
  return null;
}
