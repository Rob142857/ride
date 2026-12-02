/* global console, URL */
// Each leg between two stops as its own object (derived from the stops, nothing stored). Invented stops, real shapes:
// stop.leg = { distanceKm, fromWaypointId, toWaypointId } on the ARRIVAL stop (what the trip planner publishes).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const context = vm.createContext({ window: {}, console });
vm.runInContext(fs.readFileSync(new URL('../public/js/itinerary.js', import.meta.url), 'utf8'), context, { filename: 'itinerary.js' });
const raw = context.window.RideItinerary;
// results from the vm context are plain data but belong to another realm: copy them so deepEqual compares values
const model = { ...raw, buildLegs: (...args) => JSON.parse(JSON.stringify(raw.buildLegs(...args))), recalculate: (...args) => JSON.parse(JSON.stringify(raw.recalculate(...args))) };

const plan = () => ({
  version: 1, startDate: '2026-11-28', fuel: { pricePerLitre: 2.8, litresPer100Km: 10.5 },
  stops: [
    { id: 'p-start', name: 'Startville', plannedNights: 0, arrivalDate: '2026-11-28' },
    { id: 'p-berry', name: 'Berry', plannedNights: 1, arrivalDate: '2026-12-01', leg: { distanceKm: 158, fromWaypointId: 'w1', toWaypointId: 'w2' } },
    { id: 'p-home2', name: 'Colinroobie', plannedNights: 2, arrivalDate: '2026-12-02', leg: { distanceKm: 466, fromWaypointId: 'w2', toWaypointId: 'w3' } },
    { id: 'p-bb', name: 'Bayside', plannedNights: 1, arrivalDate: '2026-12-04', leg: { distanceKm: 342 } },
    { id: 'p-cc', name: 'Coastal Camp', plannedNights: 1, arrivalDate: '2026-12-05', leg: { distanceKm: 350, durationHours: 4.5 } },
    { id: 'p-end', name: 'The End', plannedNights: 0, arrivalDate: null, leg: { distanceKm: 354 } },
  ],
});

test('one leg per arrival stop that has a leg: from the previous stop, date from the arrival stop', () => {
  const legs = model.buildLegs(plan().stops, '2026-12-02');
  assert.deepEqual(legs.map((l) => [l.from, l.to, l.date, l.distanceKm]), [
    ['Startville', 'Berry', '2026-12-01', 158],
    ['Berry', 'Colinroobie', '2026-12-02', 466],
    ['Colinroobie', 'Bayside', '2026-12-04', 342],
    ['Bayside', 'Coastal Camp', '2026-12-05', 350],
    ['Coastal Camp', 'The End', null, 354],
  ]);
  assert.equal(legs[0].id, 'p-start>p-berry');
  assert.deepEqual(legs.map((l) => l.index), [1, 2, 3, 4, 5]);
  assert.equal(legs[1].fromStopId, 'p-berry');
  assert.equal(legs[1].toStopId, 'p-home2');
});

test('status: done before today, today, the first later one is next, the rest later, no date = unscheduled', () => {
  const legs = model.buildLegs(plan().stops, '2026-12-02');
  assert.deepEqual(legs.map((l) => l.status), ['done', 'today', 'next', 'later', 'unscheduled']);
  assert.deepEqual(model.buildLegs(plan().stops, '2026-12-03').map((l) => l.status), ['done', 'done', 'next', 'later', 'unscheduled']);
  assert.deepEqual(model.buildLegs(plan().stops, '2026-11-01').map((l) => l.status), ['next', 'later', 'later', 'later', 'unscheduled']);
  assert.deepEqual(model.buildLegs(plan().stops, '2027-01-01').map((l) => l.status), ['done', 'done', 'done', 'done', 'unscheduled']);
});

test('hours are optional: null when the plan has none (km only), a number when it does', () => {
  const legs = model.buildLegs(plan().stops, '2026-12-02');
  assert.equal(legs[0].durationHours, null);
  assert.equal(legs[3].durationHours, 4.5);
});

test('a stop without a leg, the first stop, bad numbers and bad input make no leg and never throw', () => {
  const stops = plan().stops;
  stops[2] = { ...stops[2], leg: undefined };
  stops[3] = { ...stops[3], leg: { distanceKm: 'abc' } };
  stops[4] = { ...stops[4], leg: { distanceKm: -5 } };
  const legs = model.buildLegs(stops, '2026-12-02');
  assert.deepEqual(legs.map((l) => l.to), ['Berry', 'The End']);
  assert.deepEqual(model.buildLegs(undefined, '2026-12-02'), []);
  assert.deepEqual(model.buildLegs([], '2026-12-02'), []);
  assert.deepEqual(model.buildLegs([{ id: 'a', name: 'A', leg: { distanceKm: 5 } }], '2026-12-02'), []); // the first stop has no previous stop
  assert.deepEqual(model.buildLegs([null, { id: 'b', name: 'B', leg: { distanceKm: 5 } }], '2026-12-02').length, 0);
});

test('a bad or missing today does not break it: no done/today/next, dated legs are "later"', () => {
  for (const bad of [undefined, null, '', 'tomorrow', '2026-13-45']) {
    const legs = model.buildLegs(plan().stops, bad);
    assert.deepEqual(legs.map((l) => l.status), ['later', 'later', 'later', 'later', 'unscheduled'], String(bad));
  }
});

test('a zero-km leg is kept (a day stop), the dates after a recalculation still line up', () => {
  const calculated = model.recalculate(plan()).itinerary;
  const legs = model.buildLegs(calculated.stops, '2026-12-02');
  assert.equal(legs.length, 5);
  assert.ok(legs.every((l) => l.from && l.to));
  // after recalculate each date is the arrival date of that leg's own arrival stop (start 28 Nov, nights as planned)
  const stopsAfter = calculated.stops;
  assert.deepEqual(legs.map((l) => l.date), stopsAfter.slice(1).map((s) => s.arrivalDate));
  assert.equal(legs[0].date, '2026-11-28');
  const zero = plan().stops;
  zero[1] = { ...zero[1], leg: { distanceKm: 0 } };
  assert.equal(model.buildLegs(zero, '2026-12-02')[0].distanceKm, 0);
});

test('the list is derived every time: the same stops give the same legs and the input is not changed', () => {
  const stops = plan().stops;
  const before = JSON.stringify(stops);
  const a = model.buildLegs(stops, '2026-12-02');
  const b = model.buildLegs(stops, '2026-12-02');
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(stops), before);
});

test('legs on the same future date (day stops) are all "next"; the following date is "later"', () => {
  const stops = [
    { id: 'a', name: 'A', arrivalDate: '2026-12-01' },
    { id: 'b', name: 'B', arrivalDate: '2026-12-05', leg: { distanceKm: 10 } },
    { id: 'c', name: 'C', arrivalDate: '2026-12-05', leg: { distanceKm: 20 } },
    { id: 'd', name: 'D', arrivalDate: '2026-12-06', leg: { distanceKm: 30 } },
  ];
  assert.deepEqual(model.buildLegs(stops, '2026-12-02').map((l) => l.status), ['next', 'next', 'later']);
});

test('null, empty or boolean distances and hours make no leg and no hours, never zero by accident', () => {
  const mk = (leg) => [{ id: 'a', name: 'A' }, { id: 'b', name: 'B', arrivalDate: '2026-12-05', leg }];
  for (const bad of [{ distanceKm: null }, { distanceKm: '' }, { distanceKm: '  ' }, { distanceKm: true }, { distanceKm: undefined }, { distanceKm: [] }]) {
    assert.deepEqual(model.buildLegs(mk(bad), '2026-12-02'), [], JSON.stringify(bad));
  }
  const ok = model.buildLegs(mk({ distanceKm: '12.5', durationHours: '' }), '2026-12-02');
  assert.equal(ok[0].distanceKm, 12.5);
  assert.equal(ok[0].durationHours, null);
  assert.equal(model.buildLegs(mk({ distanceKm: 5, durationHours: -2 }), '2026-12-02')[0].durationHours, null);
});

test('a stop with no leg is skipped: the next leg starts from the stop before it', () => {
  const stops = [
    { id: 'a', name: 'A' }, { id: 'b', name: 'B', arrivalDate: '2026-12-03' },
    { id: 'c', name: 'C', arrivalDate: '2026-12-05', leg: { distanceKm: 40 } },
  ];
  const legs = model.buildLegs(stops, '2026-12-02');
  assert.deepEqual(legs.map((l) => [l.from, l.to]), [['B', 'C']]);
});
