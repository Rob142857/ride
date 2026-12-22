// The track day maths (public/js/track-day.js). Invented points only.
import test from 'node:test';
import assert from 'node:assert/strict';
import '../public/js/track-day.js';

const T = globalThis.RideTrackDay;
const START = Date.parse('2026-10-17T21:00:00Z');
const KM = 1 / 111.195; // degrees of latitude in one kilometre
/** minutes, km north of the start, optional recorded speed */
const at = (minute, km, kmh) => ({ t: new Date(START + minute * 60000).toISOString(), lat: -33 + km * KM, lng: 149, ...(kmh === undefined ? {} : { kmh }) });
const day = (...track) => [{ track }];

test('speed comes from the points when none was recorded, and from kmh when it was', () => {
  const [, derived, measured] = T.points(day(at(0, 0), at(1, 1), at(2, 2, 72)));
  assert.equal(Math.round(derived.kmh), 60);
  assert.equal(derived.measured, false);
  assert.equal(measured.kmh, 72);
  assert.equal(measured.measured, true);
});

test('segments are joined in time order and a repeated time is dropped', () => {
  const points = T.points([{ track: [at(2, 2), at(3, 3)] }, { track: [at(0, 0), at(1, 1), at(2, 2)] }]);
  assert.deepEqual(points.map(p => (p.ms - START) / 60000), [0, 1, 2, 3]);
});

test('summary: km, moving time, average, top speed and stops of 8 minutes or more', () => {
  const s = T.summary(T.points(day(at(0, 0), at(1, 1), at(2, 2), at(12, 2), at(13, 3), at(16, 3), at(17, 4, 110))));
  assert.equal(Math.round(s.metres), 4000);
  assert.equal(s.movingMs, 4 * 60000);
  assert.equal(Math.round(s.average), 60);
  assert.equal(s.top, 110);
  assert.equal(s.stops.length, 1);
  assert.equal(s.stops[0].end - s.stops[0].start, 10 * 60000);
});

test('a parked tracker that goes quiet is a stop; a moving gap is missing data and not counted', () => {
  const parked = T.summary(T.points(day(at(0, 0), at(1, 1), at(61, 1), at(62, 2))));
  assert.equal(parked.stops.length, 1);
  assert.equal(parked.missing, 0);
  const moving = T.points(day(at(0, 0), at(1, 1), at(61, 81), at(62, 82)));
  const s = T.summary(moving);
  assert.equal(s.missing, 1);
  assert.equal(Math.round(s.metres), 2000);
  assert.equal(T.runs(moving).length, 2);
});

test('a long gap ending far away is missing data, however slow it works out', () => {
  const points = T.points(day(at(0, 0), at(1, 1), at(601, 46), at(602, 47)));
  const s = T.summary(points);
  assert.equal(s.missing, 1);
  assert.equal(s.stops.length, 0);
  assert.equal(Math.round(s.metres), 2000);
  assert.equal(T.runs(points).length, 2);
});

test('the day runs from the first move to the last; parked before and after is not a stop', () => {
  const s = T.summary(T.points(day(
    at(0, 0), at(200, 0.02), at(201, 0.12), at(400, 0), // parked overnight, with 6 km/h of GPS drift
    at(401, 1), at(402, 2), at(414, 2), at(415, 3),     // drive, a 12 minute stop, drive
    at(430, 3), at(431, 3.1), at(600, 3)                // parked again, with drift
  )));
  assert.equal(s.start, START + 400 * 60000);
  assert.equal(s.end, START + 415 * 60000);
  assert.equal(s.stops.length, 1);
  assert.equal(Math.round(s.metres), 3000);
});

test('a day that never leaves its first place is one long stop', () => {
  const s = T.summary(T.points(day(at(0, 0), at(60, 0.05), at(120, 0))));
  assert.equal(s.stops.length, 1);
  assert.equal(s.end - s.start, 120 * 60000);
});

test('a round trip that ends where it began is the whole drive', () => {
  const s = T.summary(T.points(day(at(0, 0), at(30, 0), at(31, 1), at(32, 2), at(33, 1), at(34, 0), at(90, 0))));
  assert.equal(s.end - s.start, 4 * 60000);
  assert.equal(Math.round(s.metres), 4000);
  assert.equal(s.stops.length, 0);
});

test('one wild fix is dropped; a lasting jump is accepted as a break', () => {
  assert.equal(T.points(day(at(0, 0), at(1, 1), at(2, 900), at(3, 3))).length, 3);
  const moved = T.points(day(at(0, 0), at(1, 900), at(2, 901), at(3, 902), at(4, 903), at(5, 904)));
  const s = T.summary(moved);
  assert.equal(s.missing, 1);
  assert.equal(Math.round(s.metres), 1000);
});

test('a recorded speed sets the colour; two points with only a break between them draw nothing', () => {
  const [run] = T.runs(T.points(day(at(0, 0, 104), at(1, 1.25, 104))));
  assert.equal(T.BANDS[run.band].label, '100+');
  assert.deepEqual(T.runs(T.points(day(at(0, 0), at(20, 20)))), []);
});

test('bad input is skipped and an empty day has no summary', () => {
  assert.deepEqual(T.points([null, {}, { track: [null, { lat: 1 }, { lat: 1, lng: 1, t: 'x' }] }]), []);
  assert.equal(T.summary([]), null);
  assert.equal(T.points(day(at(0, 0), at(1, 1, 999)))[1].measured, false);
});
