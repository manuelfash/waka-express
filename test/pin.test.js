const test = require('node:test');
const assert = require('node:assert');
const { deliveryPin, pinMatches } = require('../lib/pin');
const secret = 'x'.repeat(32);

test('PIN is stable, 4 digits and verifiable', () => {
  const pin = deliveryPin(secret, 'WE-2048');
  assert.match(pin, /^\d{4}$/);
  assert.equal(deliveryPin(secret, 'WE-2048'), pin);
  assert.ok(pinMatches(secret, 'WE-2048', pin));
  assert.ok(!pinMatches(secret, 'WE-2048', ''));
});

test('weak secret is rejected', () => {
  assert.throws(() => deliveryPin('short', 'WE-2048'));
});
