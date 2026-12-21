const crypto = require('node:crypto');

const MAX_ATTEMPTS = 5;

function deliveryPin(secret, trackingId) {
  if (!secret || secret.length < 32) throw new Error('DELIVERY_PIN_SECRET must be at least 32 characters.');
  const digest = crypto.createHmac('sha256', secret).update(trackingId).digest();
  return String(digest.readUInt32BE(0) % 10000).padStart(4, '0');
}

function pinMatches(secret, trackingId, input) {
  const given = Buffer.from(String(input ?? ''));
  const expected = Buffer.from(deliveryPin(secret, trackingId));
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

module.exports = { MAX_ATTEMPTS, deliveryPin, pinMatches };
