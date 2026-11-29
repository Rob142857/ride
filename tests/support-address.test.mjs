import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

// The ONE support address proven to land in Orbit (Owen, 29 Nov 2026: shared mailbox forwards to service.desk;
// REQ-2611-42QZRP on 27 Nov). ride.incitat.io has no mail route; desk@incitat.io is not proven.
const PROVEN = 'support@incitat.io';
const pages = readdirSync('public').filter(f => f.endsWith('.html'));
const text = (f) => readFileSync('public/' + f, 'utf8');

test('the legal pages (privacy, terms, deletion) print the proven address', () => {
  for (const f of ['privacy.html', 'terms.html', 'deletion.html']) assert.ok(text(f).includes(PROVEN), f);
});

test('no page prints the dead ride.incitat.io address or the unproven desk@ address', () => {
  for (const f of pages) {
    assert.ok(!/support@ride\.incitat\.io/i.test(text(f)), f + ' has the dead address');
    assert.ok(!/desk@incitat\.io/i.test(text(f)), f + ' has the unproven desk@ address');
  }
});

test('every incitat.io mail address on any page is the proven one', () => {
  for (const f of pages) {
    const found = (text(f).match(/[A-Za-z0-9._-]+@(?:[a-z0-9-]+\.)*incitat\.io/gi) || []).map(s => s.toLowerCase());
    for (const address of found) assert.equal(address, PROVEN, f);
  }
});

test('the Feedback links use the proven address with a [Feedback] Ride subject (Orbit reads the prefix)', () => {
  for (const f of ['index.html', 'about.html']) {
    assert.ok(text(f).includes('mailto:support@incitat.io?subject=%5BFeedback%5D%20Ride'), f);
  }
});

test('browser scripts do not carry another incitat.io mail address', () => {
  for (const f of readdirSync('public/js').filter(n => n.endsWith('.js'))) {
    const found = (readFileSync('public/js/' + f, 'utf8').match(/[A-Za-z0-9._-]+@(?:[a-z0-9-]+\.)*incitat\.io/gi) || []).map(s => s.toLowerCase());
    for (const address of found) assert.equal(address, PROVEN, f);
  }
});

test('admin bulk-mail link has no To address (a To of the support mailbox would open an Orbit ticket per bulk mail)', () => {
  const admin = text('admin.html');
  assert.ok(!/SUPPORT_EMAIL/.test(admin));
  assert.ok(admin.includes("'mailto:?bcc='"));
});

test('no page hides an address: no entity-encoded or [at] forms, no other incitat domain', () => {
  for (const f of pages) {
    const t = text(f);
    assert.ok(!/&#0*64;|&amp;#0*64;|&commat;|\[at\]|\(at\)/i.test(t), f + ' hides an @');
    assert.ok(!/@(?:[a-z0-9-]+\.)*incitat\.(?!io\b)[a-z]+/i.test(t), f + ' has another incitat domain');
  }
});
