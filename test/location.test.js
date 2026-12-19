const test = require('node:test');
const assert = require('node:assert/strict');
const { parseLocation } = require('../lib/location');

test('location payload accepts coordinates within geographic bounds', () => {
  assert.deepEqual(parseLocation({ latitude: 6.5244, longitude: 3.3792, accuracy: 12 }), {
    latitude: 6.5244,
    longitude: 3.3792,
    accuracyMeters: 12
  });
  assert.equal(parseLocation({ latitude: 91, longitude: 0 }), null);
  assert.equal(parseLocation({ latitude: 0, longitude: -181 }), null);
  assert.equal(parseLocation({ latitude: '6.5', longitude: 3 }), null);
  assert.equal(parseLocation({ latitude: 0, longitude: 0, accuracy: -1 }), null);
});
