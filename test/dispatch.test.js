const test = require('node:test');
const assert = require('node:assert/strict');
const { deliveryFee, departureFromInput, runSchedulesOverlap } = require('../lib/dispatch');

test('delivery fee applies pooled-run discounts without trusting a client amount', () => {
  assert.equal(deliveryFee('Small', 0), 1800);
  assert.equal(deliveryFee('Small', 1), 1650);
  assert.equal(deliveryFee('Medium', 3), 2200);
  assert.equal(deliveryFee('Large', 5), 2900);
  assert.equal(deliveryFee('Small', 20), 1300);
  assert.throws(() => deliveryFee('Oversize', 0), RangeError);
});

test('rider schedule check uses run duration and turnaround, including across dates', () => {
  const base = { serviceDate: '2026-12-15', durationMinutes: 150 };
  assert.equal(runSchedulesOverlap({ ...base, time: '11:00 AM' }, { ...base, time: '2:00 PM' }, 30), false);
  assert.equal(runSchedulesOverlap({ ...base, time: '11:00 AM' }, { ...base, time: '1:00 PM' }, 30), true);
  assert.equal(runSchedulesOverlap({ ...base, time: '5:00 PM' }, { ...base, time: '11:00 AM', serviceDate: '2026-12-16' }, 30), false);
});

test('custom departure times use a validated 24-hour schedule input', () => {
  assert.equal(departureFromInput('07:05'), '7:05 AM');
  assert.equal(departureFromInput('14:30'), '2:30 PM');
  assert.equal(departureFromInput('00:00'), '12:00 AM');
  assert.equal(departureFromInput('24:00'), null);
  assert.equal(departureFromInput('7:05 AM'), null);
});
