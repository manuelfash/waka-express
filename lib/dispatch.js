const DEPARTURES = ['11:00 AM', '2:00 PM', '5:00 PM'];
const SIZES = ['Small', 'Medium', 'Large'];
const BASE_FEES = { Small: 1800, Medium: 2500, Large: 3400 };

function departureMinutes(value) {
  const match = /^(\d{1,2}):(\d{2}) (AM|PM)$/.exec(value);
  if (!match) return -1;
  let hour = Number(match[1]);
  if (match[3] === 'PM' && hour !== 12) hour += 12;
  if (match[3] === 'AM' && hour === 12) hour = 0;
  if (hour > 23 || Number(match[2]) > 59) return -1;
  return hour * 60 + Number(match[2]);
}

function departureFromInput(value) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value || ''));
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = match[2];
  const meridian = hour >= 12 ? 'PM' : 'AM';
  return `${hour % 12 || 12}:${minute} ${meridian}`;
}

function deliveryFee(size, parcelsAlreadyOnRun, routeFees = BASE_FEES) {
  const base = Number(routeFees?.[size]) || BASE_FEES[size];
  if (!base) throw new RangeError('Unsupported parcel size.');
  const count = Math.max(0, Number(parcelsAlreadyOnRun) || 0);
  const discount = count >= 5 ? 500 : count >= 2 ? 300 : count >= 1 ? 150 : 0;
  return Math.max(1200, base - discount);
}

function runSchedulesOverlap(first, second, turnaroundMinutes = 30) {
  const firstStart = Date.parse(`${first.serviceDate}T00:00:00Z`) / 60000 + departureMinutes(first.time);
  const secondStart = Date.parse(`${second.serviceDate}T00:00:00Z`) / 60000 + departureMinutes(second.time);
  if (!Number.isFinite(firstStart) || !Number.isFinite(secondStart) || departureMinutes(first.time) < 0 || departureMinutes(second.time) < 0) {
    throw new RangeError('Invalid service date or departure.');
  }
  const firstEnd = firstStart + Number(first.durationMinutes) + turnaroundMinutes;
  const secondEnd = secondStart + Number(second.durationMinutes) + turnaroundMinutes;
  return firstStart < secondEnd && secondStart < firstEnd;
}

module.exports = { DEPARTURES, SIZES, departureMinutes, departureFromInput, deliveryFee, runSchedulesOverlap };
