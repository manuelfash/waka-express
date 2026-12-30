const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { Pool } = require('pg');
const { hashPassword, verifyPassword } = require('./lib/security');
const { SIZES, departureMinutes, departureFromInput, deliveryFee, runSchedulesOverlap } = require('./lib/dispatch');
const { MAX_ATTEMPTS, deliveryPin, pinMatches } = require('./lib/pin');
const { parseLocation } = require('./lib/location');

const root = __dirname;
const port = Number(process.env.PORT) || 4173;
const host = process.env.HOST || (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');
const sessionHours = 12;
const runDurationMinutes = Number(process.env.RUN_DURATION_MINUTES) || 150;
const turnaroundMinutes = Number(process.env.RUN_TURNAROUND_MINUTES) || 30;
const scheduleLookaheadDays = 30;
const RIDE_PLAN_NAMES = { 50: 'Waka Starter', 100: 'Waka Plus', 200: 'Waka Pro' };
const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL must be set. See README.md for local setup.');
  process.exit(1);
}

function validPhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 8 && digits.length <= 15;
}

function normalizeWhatsAppPhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0') && digits.length === 11) digits = `234${digits.slice(1)}`;
  else if (digits.length === 10) digits = `234${digits}`;
  return digits;
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function assert(condition, message, code = 'invalid_input') {
  if (!condition) throw new HttpError(400, code, message);
}

function requiredText(value, label, max = 180) {
  const text = String(value ?? '').trim();
  assert(text.length > 0 && text.length <= max, `${label} is required and must be at most ${max} characters.`);
  return text;
}

function localDateISO() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Lagos',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

function timeOrder(value) {
  return departureMinutes(value);
}

function toSqlTime(value) {
  const minutes = timeOrder(value);
  assert(minutes >= 0, 'Choose a valid departure time.');
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}:00`;
}

function toDisplayTime(value) {
  const [hourText, minute] = String(value).slice(0, 5).split(':');
  const hour = Number(hourText);
  return `${hour % 12 || 12}:${minute} ${hour >= 12 ? 'PM' : 'AM'}`;
}

function weekdayForDate(value) {
  return new Date(`${value}T00:00:00Z`).getUTCDay();
}

function dateOffset(value, days) {
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function dateStringIsValid(value) {
  const parsed = new Date(`${value}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

async function assertRunHasNoConflict(client, riderId, run) {
  const conflict = await client.query(
    `SELECT id, service_date, zone, departure_time FROM runs
     WHERE rider_id = $1
       AND NOT (service_date = $2::date AND zone = $3 AND departure_time = $4::time)
       AND status <> 'Completed'
       AND ($2::date + $4::time) < (service_date::timestamp + departure_time + make_interval(mins => $5))
       AND (service_date::timestamp + departure_time) < ($2::date + $4::time + make_interval(mins => $6 + $5))
     LIMIT 1`,
    [riderId, run.serviceDate, run.zone, toSqlTime(run.time), turnaroundMinutes, runDurationMinutes]
  );
  if (conflict.rowCount) {
    const other = conflict.rows[0];
    throw new HttpError(409, 'rider_schedule_conflict', `Rider is already assigned to ${other.zone} at ${toDisplayTime(other.departure_time)} on ${dateValue(other.service_date)}.`);
  }
}

async function assertNoRecurringScheduleConflict(client, riderId, run, excludedAreaId) {
  const schedules = await client.query(
    `SELECT schedule.service_area_id, schedule.weekday, schedule.departure_time, area.name AS zone
     FROM service_area_run_schedules schedule
     JOIN service_areas area ON area.id = schedule.service_area_id
     WHERE schedule.rider_id = $1`,
    [riderId]
  );
  for (const schedule of schedules.rows) {
    const scheduleTime = toDisplayTime(schedule.departure_time);
    for (let offset = -7; offset <= 7; offset += 1) {
      const candidateDate = dateOffset(run.serviceDate, offset);
      if (weekdayForDate(candidateDate) !== Number(schedule.weekday)) continue;
      if (schedule.service_area_id === excludedAreaId && candidateDate === run.serviceDate && scheduleTime === run.time) continue;
      if (runSchedulesOverlap(
        { serviceDate: run.serviceDate, time: run.time, durationMinutes: runDurationMinutes },
        { serviceDate: candidateDate, time: scheduleTime, durationMinutes: runDurationMinutes },
        turnaroundMinutes
      )) {
        throw new HttpError(409, 'rider_schedule_conflict', `This time overlaps ${schedule.zone} at ${scheduleTime} on the rider’s weekly schedule.`);
      }
    }
  }
}

async function materializeScheduledRuns(client, startDate = dateOffset(localDateISO(), 1)) {
  await client.query(
    `INSERT INTO runs
       (id, service_date, zone, departure_time, rider_id, rider_assignment_source, status, duration_minutes)
     SELECT to_char(calendar.day::date, 'YYYY-MM-DD') || '::' || area.name || '::' || to_char(schedule.departure_time, 'FMHH12:MI AM'),
            calendar.day::date, area.name, schedule.departure_time, schedule.rider_id, 'weekly', 'Assigned', $3
     FROM service_area_run_schedules schedule
     JOIN service_areas area ON area.id = schedule.service_area_id AND area.active = true
     CROSS JOIN generate_series($1::date::timestamp, ($1::date + $2::integer)::timestamp, interval '1 day') AS calendar(day)
     WHERE schedule.rider_id IS NOT NULL
       AND schedule.weekday = EXTRACT(DOW FROM calendar.day)::integer
     ON CONFLICT (service_date, zone, departure_time) DO UPDATE
       SET rider_id = EXCLUDED.rider_id,
           rider_assignment_source = 'weekly',
           status = 'Assigned',
           duration_minutes = EXCLUDED.duration_minutes
       WHERE runs.status IN ('Open', 'Assigned')
         AND (runs.rider_assignment_source = 'weekly'
          OR (runs.rider_assignment_source = 'manual' AND runs.rider_id IS NULL))`,
    [startDate, scheduleLookaheadDays, runDurationMinutes]
  );
}

async function syncWeeklyRunAssignments(client, startDate = dateOffset(localDateISO(), 1)) {
  await client.query(
    `UPDATE deliveries delivery
     SET rider_id = run.rider_id,
         status = CASE
           WHEN (delivery.payment_status = 'Paid' OR delivery.payer = 'recipient') AND delivery.status IN ('Scheduled', 'Awaiting pickup', 'At dispatch hub')
             THEN 'Rider assigned'
           ELSE delivery.status
         END
     FROM runs run
     WHERE run.id = delivery.run_id AND run.rider_assignment_source = 'weekly'
       AND run.rider_id IS NOT NULL AND run.service_date >= $1::date
       AND (delivery.rider_id IS DISTINCT FROM run.rider_id
         OR (delivery.payment_status = 'Paid' OR delivery.payer = 'recipient') AND delivery.status IN ('Scheduled', 'Awaiting pickup', 'At dispatch hub'))`,
    [startDate]
  );
}

async function createOrderForStore(client, storeId, body, createdVia = 'app') {
  const recipient = requiredText(body.recipient, 'Recipient name', 120);
  const phone = requiredText(body.phone, 'Recipient phone', 32);
  assert(validPhone(phone), 'Enter a valid recipient phone number.');
  const address = requiredText(body.address, 'Drop-off address', 240);
  const item = requiredText(body.item, 'Parcel description', 180);
  const serviceDate = String(body.serviceDate || '');
  assert(dateStringIsValid(serviceDate), 'Choose a valid service date.');
  assert(serviceDate >= localDateISO(), 'Service date cannot be in the past.');
  const zone = String(body.zone || '');
  const time = String(body.time || '');
  assert(departureMinutes(time) >= 0, 'Choose a valid departure time.');
  if (serviceDate === localDateISO()) {
    const now = new Date();
    const lagosTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
    const [hour, minute] = lagosTime.split(':').map(Number);
    assert(timeOrder(time) > hour * 60 + minute, 'This departure has already passed.');
  }
  const size = String(body.size || '');
  assert(SIZES.includes(size), 'Choose a supported parcel size.');
  const pickupMethod = body.pickupMethod === 'Self drop-off' ? 'Self drop-off' : 'Rider pickup';
  const pickupAddress = pickupMethod === 'Self drop-off'
    ? 'Wakatrón dispatch hub, Computer Village, Ikeja'
    : requiredText(body.pickupAddress, 'Pickup address', 240);
  const payer = body.payer === 'recipient' ? 'recipient' : 'business';
  const initialStatus = pickupMethod === 'Self drop-off' ? 'Awaiting hub drop-off' : 'Awaiting pickup';
  const runId = `${serviceDate}::${zone}::${time}`;
  const serviceArea = await client.query(
    'SELECT id, fee_small, fee_medium, fee_large FROM service_areas WHERE name = $1 AND active = true FOR SHARE',
    [zone]
  );
  if (!serviceArea.rowCount) throw new HttpError(400, 'invalid_service_area', 'Choose an available delivery area.');
  const timeSql = toSqlTime(time);
  const weekday = weekdayForDate(serviceDate);
  const weeklySchedule = await client.query(
    `SELECT rider_id FROM service_area_run_schedules
     WHERE service_area_id = $1 AND weekday = $2 AND departure_time = $3`,
    [serviceArea.rows[0].id, weekday, timeSql]
  );
  const dateOverride = await client.query(
    `SELECT id FROM runs
     WHERE service_date = $1 AND zone = $2 AND departure_time = $3
       AND rider_assignment_source = 'date'`,
    [serviceDate, zone, timeSql]
  );
  if (!weeklySchedule.rowCount && !dateOverride.rowCount) {
    throw new HttpError(400, 'departure_not_scheduled', 'No departure is scheduled for this area and date.');
  }
  const store = await client.query('SELECT id FROM stores WHERE id = $1 FOR SHARE', [storeId]);
  if (!store.rowCount) throw new HttpError(400, 'invalid_store', 'Choose an existing business customer.');
  const insertedRun = await client.query(
    `INSERT INTO runs
       (id, service_date, zone, departure_time, rider_id, rider_assignment_source, status, duration_minutes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (service_date, zone, departure_time) DO NOTHING
     RETURNING id`,
    [runId, serviceDate, zone, timeSql, weeklySchedule.rows[0]?.rider_id || null,
      dateOverride.rowCount ? 'date' : 'weekly', weeklySchedule.rows[0]?.rider_id ? 'Assigned' : 'Open', runDurationMinutes]
  );
  const existingRun = insertedRun.rowCount
    ? insertedRun
    : await client.query('SELECT id FROM runs WHERE service_date = $1 AND zone = $2 AND departure_time = $3 FOR UPDATE', [serviceDate, zone, timeSql]);
  const savedRunId = existingRun.rows[0].id;
  await client.query('SELECT id FROM runs WHERE id = $1 FOR UPDATE', [savedRunId]);
  const count = await client.query("SELECT count(*)::int AS count FROM deliveries WHERE run_id = $1 AND status <> 'Cancelled'", [savedRunId]);
  const areaFees = { Small: serviceArea.rows[0].fee_small, Medium: serviceArea.rows[0].fee_medium, Large: serviceArea.rows[0].fee_large };
  const fee = deliveryFee(size, count.rows[0].count, areaFees);
  const next = await client.query("SELECT nextval('tracking_seq') AS id");
  const trackingId = `WE-${next.rows[0].id}`;
  await client.query(
    `INSERT INTO deliveries
     (tracking_id, run_id, store_id, recipient, phone, pickup_address, pickup_method, address, item, size, fee, status, payment_status, payer, created_via)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'Pending', $13, $14)`,
    [trackingId, savedRunId, storeId, recipient, phone, pickupAddress, pickupMethod, address, item, size, fee, initialStatus, payer, createdVia]
  );
  const joined = await client.query(
    `SELECT d.*, COALESCE(r.rider_id, d.rider_id) AS assigned_rider_id, r.service_date, r.zone, r.departure_time,
            rider.name AS rider_name
     FROM deliveries d JOIN runs r ON r.id = d.run_id
     LEFT JOIN riders rider ON rider.id = COALESCE(r.rider_id, d.rider_id)
     WHERE d.tracking_id = $1`,
    [trackingId]
  );
  return mapOrder(joined.rows[0]);
}

async function removeEmptyWeeklyRuns(client, areaName, weekday, departureTime, startDate = localDateISO()) {
  await client.query(
    `UPDATE runs
     SET rider_assignment_source = 'manual'
     WHERE rider_assignment_source = 'weekly' AND zone = $1
       AND EXTRACT(DOW FROM service_date)::integer = $2 AND departure_time = $3
       AND service_date >= $4
       AND EXISTS (SELECT 1 FROM deliveries WHERE deliveries.run_id = runs.id)`,
    [areaName, weekday, departureTime, startDate]
  );
  await client.query(
    `DELETE FROM runs
     WHERE rider_assignment_source = 'weekly' AND zone = $1
       AND EXTRACT(DOW FROM service_date)::integer = $2 AND departure_time = $3
       AND service_date >= $4
       AND NOT EXISTS (SELECT 1 FROM deliveries WHERE deliveries.run_id = runs.id)`,
    [areaName, weekday, departureTime, startDate]
  );
}

function dateValue(value) {
  if (!(value instanceof Date)) return String(value).slice(0, 10);
  const pad = part => String(part).padStart(2, '0');
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

function dateMillis(value) {
  return new Date(value).getTime();
}

function cookieMap(header = '') {
  return Object.fromEntries(header.split(';').map(part => {
    const index = part.indexOf('=');
    return index < 0 ? ['', ''] : [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())];
  }).filter(([key]) => key));
}

function sessionCookie(token, secure) {
  return `waka_session=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${sessionHours * 60 * 60}${secure ? '; Secure' : ''}`;
}

function clearSessionCookie(secure) {
  return `waka_session=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;
}

function sendJson(res, status, data, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers
  });
  res.end(JSON.stringify(data));
}

async function readJson(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (Buffer.byteLength(body) > 64 * 1024) throw new HttpError(413, 'body_too_large', 'Request body is too large.');
  }
  try {
    const data = JSON.parse(body || '{}');
    assert(data && typeof data === 'object' && !Array.isArray(data), 'Request body must be a JSON object.');
    return data;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'invalid_json', 'Request body must contain valid JSON.');
  }
}

async function readRawBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'body_too_large', 'Request body is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function sendWhatsAppText(to, body) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (!token || !phoneNumberId) throw new HttpError(503, 'whatsapp_not_configured', 'WhatsApp messaging is not configured.');
  const version = String(process.env.WHATSAPP_GRAPH_VERSION || 'v27.0').replace(/^v?/, 'v');
  const response = await fetch(`https://graph.facebook.com/${version}/${encodeURIComponent(phoneNumberId)}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { preview_url: false, body } }),
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new HttpError(502, 'whatsapp_send_failed', `WhatsApp returned HTTP ${response.status}.`);
}

function whatsappMessageText(message) {
  if (message.text?.body) return String(message.text.body).trim();
  if (message.interactive?.button_reply?.title) return String(message.interactive.button_reply.title).trim();
  if (message.interactive?.list_reply?.title) return String(message.interactive.list_reply.title).trim();
  return '';
}

function whatsappPhoneCandidates(waId) {
  const normalized = normalizeWhatsAppPhone(waId);
  const candidates = new Set([normalized]);
  if (normalized.startsWith('234')) candidates.add(`0${normalized.slice(3)}`);
  return [...candidates].filter(Boolean);
}

async function availableWhatsAppTimes(client, draft) {
  const serviceArea = await client.query('SELECT id FROM service_areas WHERE lower(name) = lower($1) AND active = true', [draft.zone]);
  if (!serviceArea.rowCount) return [];
  const result = await client.query(
    `SELECT departure_time FROM service_area_run_schedules
     WHERE service_area_id = $1 AND weekday = $2
     UNION
     SELECT departure_time FROM runs
     WHERE service_date = $3 AND zone = $4 AND rider_assignment_source = 'date'
     ORDER BY departure_time`,
    [serviceArea.rows[0].id, weekdayForDate(draft.serviceDate), draft.serviceDate, draft.zone]
  );
  const times = result.rows.map(row => toDisplayTime(row.departure_time));
  if (draft.serviceDate !== localDateISO()) return times;
  const now = new Date();
  const lagosTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
  const [hour, minute] = lagosTime.split(':').map(Number);
  return times.filter(time => timeOrder(time) > hour * 60 + minute);
}

async function whatsappTrackingReply(client, sender, linkedStoreId, trackingId) {
  const candidates = whatsappPhoneCandidates(sender);
  const result = await client.query(
    `SELECT d.tracking_id, d.status, d.recipient, d.item, r.zone, r.service_date, r.departure_time,
            rider.name AS rider_name, location.latitude, location.longitude, location.updated_at AS location_updated_at
     FROM deliveries d JOIN runs r ON r.id = d.run_id
     LEFT JOIN riders rider ON rider.id = COALESCE(r.rider_id, d.rider_id)
     LEFT JOIN rider_locations location
       ON location.rider_id = COALESCE(r.rider_id, d.rider_id) AND location.run_id = r.id
     WHERE (($1::text IS NOT NULL AND d.store_id = $1)
       OR regexp_replace(d.phone, '[^0-9]', '', 'g') = ANY($2::text[]))
       AND ($3::text IS NULL OR d.tracking_id = upper($3))
     ORDER BY d.created_at DESC LIMIT 6`,
    [linkedStoreId || null, candidates, trackingId || null]
  );
  if (!result.rowCount) return trackingId
    ? `I couldn't find ${trackingId} for this WhatsApp number. Check the tracking ID or message your Waka Express contact.`
    : 'I couldn’t find a package linked to this WhatsApp number. Send the tracking ID, or contact Waka Express to link your number.';
  if (!trackingId && result.rowCount > 1) {
    return `I found these packages:\n${result.rows.map(row => `• ${row.tracking_id} · ${row.status} · ${row.zone}`).join('\n')}\nReply “track” followed by the ID, for example: track ${result.rows[0].tracking_id}.`;
  }
  const order = result.rows[0];
  let locationLine = 'Live rider location is not available right now.';
  if (order.latitude !== null && order.longitude !== null && order.location_updated_at) {
    const ageMs = Date.now() - new Date(order.location_updated_at).getTime();
    const updated = new Date(order.location_updated_at).toLocaleTimeString('en-NG', { timeZone: 'Africa/Lagos', hour: 'numeric', minute: '2-digit' });
    const mapLink = `https://maps.google.com/?q=${encodeURIComponent(`${order.latitude},${order.longitude}`)}`;
    locationLine = ageMs <= 120000
      ? `Rider location (updated ${updated}): ${mapLink}`
      : `Last rider location was updated at ${updated}: ${mapLink}`;
  }
  return `${order.tracking_id} · ${order.status}\nRoute: ${order.zone} · ${toDisplayTime(order.departure_time)}\n${locationLine}`;
}

async function createWhatsAppReply(client, sender, rawText) {
  const text = String(rawText || '').trim();
  const lower = text.toLowerCase();
  const sessionResult = await client.query('SELECT * FROM whatsapp_sessions WHERE wa_id = $1 FOR UPDATE', [sender]);
  const session = sessionResult.rows[0];
  const linked = await client.query('SELECT id, name FROM stores WHERE whatsapp_phone = $1 LIMIT 1', [sender]);
  const linkedStoreId = linked.rows[0]?.id || null;

  if (/^(cancel|stop|quit)$/i.test(text)) {
    await client.query('DELETE FROM whatsapp_sessions WHERE wa_id = $1', [sender]);
    return 'The current Waka Express request has been cancelled. Reply “order” to book or “track” to check a package.';
  }

  if (!session && /^(hi|hello|hey|menu|start|help)$/i.test(text)) {
    return 'Welcome to Waka Express.\nReply “order” to book a delivery, or “track” followed by your tracking ID to check a package.';
  }

  if (!session && /\b(order|book|send|delivery)\b/i.test(text)) {
    if (!linkedStoreId) return 'This WhatsApp number is not linked to a Waka Express business account yet. Ask your Waka Express administrator to add it to your business profile.';
    await client.query(
      `INSERT INTO whatsapp_sessions (wa_id, store_id, step, draft)
       VALUES ($1, $2, 'recipient', '{}'::jsonb)
       ON CONFLICT (wa_id) DO UPDATE SET store_id = EXCLUDED.store_id, step = EXCLUDED.step, draft = '{}'::jsonb, updated_at = now()`,
      [sender, linkedStoreId]
    );
    return `Booking for ${linked.rows[0].name}. What is the recipient’s full name? Reply “cancel” at any time to stop.`;
  }

  if (!session && /\b(track|tracking|where|status|package|parcel)\b/i.test(text)) {
    const trackingId = text.match(/\bWE-\d+\b/i)?.[0] || null;
    return whatsappTrackingReply(client, sender, linkedStoreId, trackingId);
  }

  if (!session) return 'Reply “order” to book a delivery or “track WE-2048” to check a package.';

  const draft = typeof session.draft === 'string' ? JSON.parse(session.draft) : session.draft;
  let step = session.step;
  const update = async (nextStep, nextDraft, reply) => {
    await client.query('UPDATE whatsapp_sessions SET step = $2, draft = $3::jsonb, updated_at = now() WHERE wa_id = $1', [sender, nextStep, JSON.stringify(nextDraft)]);
    return reply;
  };
  if (step === 'recipient') {
    draft.recipient = requiredText(text, 'Recipient name', 120);
    return update('phone', draft, 'What is the recipient’s phone number? Include the country code if you have it.');
  }
  if (step === 'phone') {
    if (!validPhone(text)) return 'Please send a valid recipient phone number.';
    draft.phone = text;
    return update('pickupMethod', draft, 'How should the parcel reach us? Reply 1 for rider pickup or 2 for drop-off at our hub.');
  }
  if (step === 'pickupMethod') {
    const choice = lower;
    if (/^(1|pickup|rider pickup)$/.test(choice)) {
      draft.pickupMethod = 'Rider pickup';
      return update('pickupAddress', draft, 'Send the pickup address and a nearby landmark.');
    }
    if (/^(2|hub|drop.?off|self drop.?off)$/.test(choice)) {
      draft.pickupMethod = 'Self drop-off';
      return update('address', draft, 'Send the recipient’s full drop-off address and a nearby landmark.');
    }
    return 'Reply 1 for rider pickup or 2 for hub drop-off.';
  }
  if (step === 'pickupAddress') {
    draft.pickupAddress = requiredText(text, 'Pickup address', 240);
    return update('address', draft, 'Send the recipient’s full drop-off address and a nearby landmark.');
  }
  if (step === 'address') {
    draft.address = requiredText(text, 'Drop-off address', 240);
    const areas = await client.query('SELECT name FROM service_areas WHERE active = true ORDER BY name');
    draft.areaOptions = areas.rows.map(row => row.name);
    return update('zone', draft, `Which delivery area is closest to the recipient?\n${draft.areaOptions.map((area, index) => `${index + 1}. ${area}`).join('\n')}`);
  }
  if (step === 'zone') {
    const area = draft.areaOptions.find(name => name.toLowerCase() === lower || draft.areaOptions.indexOf(name) + 1 === Number(text));
    if (!area) return `Please choose one of these areas: ${draft.areaOptions.join(', ')}.`;
    draft.zone = area;
    delete draft.areaOptions;
    return update('serviceDate', draft, 'What date should it leave? Reply “today”, “tomorrow”, or use YYYY-MM-DD.');
  }
  if (step === 'serviceDate') {
    const today = localDateISO();
    const serviceDate = lower === 'today' ? today : lower === 'tomorrow' ? dateOffset(today, 1) : text;
    if (!dateStringIsValid(serviceDate) || serviceDate < today) return 'Please use today, tomorrow, or a future date in YYYY-MM-DD format.';
    draft.serviceDate = serviceDate;
    const times = await availableWhatsAppTimes(client, draft);
    if (!times.length) return 'There are no departures scheduled for that area and date. Send another date, or reply “cancel”.';
    draft.timeOptions = times;
    return update('time', draft, `Choose a departure time:\n${times.map((time, index) => `${index + 1}. ${time}`).join('\n')}`);
  }
  if (step === 'time') {
    const selectedTime = draft.timeOptions.find(time => time.toLowerCase() === lower || draft.timeOptions.indexOf(time) + 1 === Number(text));
    if (!selectedTime) return `Please choose one of these times: ${draft.timeOptions.join(', ')}.`;
    draft.time = selectedTime;
    delete draft.timeOptions;
    return update('item', draft, 'What is in the parcel? Add a short description.');
  }
  if (step === 'item') {
    draft.item = requiredText(text, 'Parcel description', 180);
    return update('size', draft, 'Choose parcel size: small, medium, or large.');
  }
  if (step === 'size') {
    const size = ['small', 'medium', 'large'].find(item => item === lower);
    if (!size) return 'Please reply small, medium, or large.';
    draft.size = size[0].toUpperCase() + size.slice(1);
    return update('payer', draft, 'Who pays the delivery fee? Reply “business” for Paystack or “recipient” for payment on delivery.');
  }
  if (step === 'payer') {
    if (!/^(business|recipient)$/.test(lower)) return 'Please reply “business” or “recipient”.';
    draft.payer = lower;
    const pickup = draft.pickupMethod === 'Self drop-off' ? 'Wakatrón dispatch hub' : draft.pickupAddress;
    return update('confirm', draft, `Please confirm this delivery:\nTo: ${draft.recipient} (${draft.phone})\nFrom: ${pickup}\nDrop-off: ${draft.address}\nArea: ${draft.zone}\nDate/time: ${draft.serviceDate} · ${draft.time}\nParcel: ${draft.item} · ${draft.size}\nPayer: ${draft.payer}\nReply “yes” to create the order or “cancel” to stop.`);
  }
  if (step === 'confirm') {
    if (!/^(yes|y|confirm|1)$/i.test(text)) return 'Reply “yes” to create this order, or “cancel” to stop.';
    let order;
    try {
      order = await createOrderForStore(client, session.store_id, draft, 'whatsapp');
    } catch (error) {
      if (!(error instanceof HttpError) || error.status >= 500) throw error;
      delete draft.time;
      delete draft.timeOptions;
      return update('serviceDate', draft, `${error.message}\nSend another date (today, tomorrow, or YYYY-MM-DD).`);
    }
    await client.query('DELETE FROM whatsapp_sessions WHERE wa_id = $1', [sender]);
    const paymentNote = order.payer === 'recipient'
      ? 'The recipient pays the fee on delivery.'
      : 'Business payment is required before dispatch. Open Waka Express to pay this order.';
    return `Order created: ${order.id}\n${order.zone} · ${order.serviceDate} · ${order.time}\nDelivery fee: ${formatMoney(order.fee)}\n${paymentNote}\nReply “track ${order.id}” for updates.`;
  }
  await client.query('DELETE FROM whatsapp_sessions WHERE wa_id = $1', [sender]);
  return 'I reset that booking. Reply “order” to start again.';
}

async function processWhatsAppMessage(message) {
  const waId = normalizeWhatsAppPhone(message.from);
  const messageId = String(message.id || '');
  const text = whatsappMessageText(message);
  if (!waId || !messageId) return;
  const client = await pool.connect();
  let reply;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`whatsapp:${waId}`]);
    const prior = await client.query('SELECT response_text FROM whatsapp_incoming_messages WHERE message_id = $1 FOR UPDATE', [messageId]);
    if (prior.rowCount) {
      reply = prior.rows[0].response_text;
      await client.query('COMMIT');
    } else {
      try {
        reply = await createWhatsAppReply(client, waId, text);
      } catch (error) {
        if (error instanceof HttpError && error.status < 500) reply = error.message;
        else throw error;
      }
      await client.query('INSERT INTO whatsapp_incoming_messages (message_id, wa_id, response_text) VALUES ($1, $2, $3)', [messageId, waId, reply]);
      await client.query('COMMIT');
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  if (reply) await sendWhatsAppText(waId, reply);
}

async function sendDeliveryPin(trackingId) {
  const { TERMII_API_KEY, TERMII_BASE_URL, TERMII_SENDER_ID, DELIVERY_PIN_SECRET } = process.env;
  if (!TERMII_API_KEY || !TERMII_BASE_URL || !TERMII_SENDER_ID) throw new HttpError(503, 'sms_not_configured', 'SMS is not configured.');
  const pin = deliveryPin(DELIVERY_PIN_SECRET, trackingId);
  const claimed = await pool.query(
    `UPDATE deliveries SET pin_sends = pin_sends + 1, pin_sent_at = now()
     WHERE tracking_id = $1 AND status = 'In transit' AND pin_sends < 4
       AND (pin_sent_at IS NULL OR pin_sent_at < now() - interval '60 seconds')
     RETURNING phone`,
    [trackingId]
  );
  if (!claimed.rowCount) throw new HttpError(429, 'pin_send_blocked', 'Wait 60 seconds, or the resend limit has been reached.');
  const response = await fetch(`${TERMII_BASE_URL}/api/sms/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key: TERMII_API_KEY, from: TERMII_SENDER_ID, to: normalizeWhatsAppPhone(claimed.rows[0].phone),
      type: 'plain', channel: 'dnd',
      sms: `Waka Express: parcel ${trackingId} is on the way. PIN ${pin}. Give it to the rider only after you receive the parcel.`
    }),
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new HttpError(502, 'sms_send_failed', 'The PIN SMS could not be sent.');
}

async function paystackVerify(reference) {
  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (!secret) throw new HttpError(503, 'payments_unavailable', 'Online payment is not configured yet.');
  const response = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
    headers: { Authorization: `Bearer ${secret}` }
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.status !== true || !payload.data) {
    throw new HttpError(502, 'payment_verification_failed', 'Paystack could not verify this payment right now.');
  }
  return payload.data;
}

async function recordVerifiedPayment(reference, transaction) {
  const saved = await pool.query(
    `SELECT payment.reference, payment.tracking_id, payment.amount_kobo,
            delivery.fee, delivery.payment_status
     FROM payment_transactions payment
     JOIN deliveries delivery ON delivery.tracking_id = payment.tracking_id
     WHERE payment.reference = $1`,
    [reference]
  );
  const payment = saved.rows[0];
  if (!payment) return recordVerifiedSubscriptionPayment(reference, transaction);
  if (transaction.status !== 'success'
      || transaction.reference !== reference
      || Number(transaction.amount) !== Number(payment.amount_kobo)
      || transaction.currency !== 'NGN'
      || Number(payment.fee) * 100 !== Number(payment.amount_kobo)) {
    await pool.query("UPDATE payment_transactions SET status = 'failed' WHERE reference = $1 AND status <> 'success'", [reference]);
    return false;
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("UPDATE payment_transactions SET status = 'success', verified_at = COALESCE(verified_at, now()) WHERE reference = $1", [reference]);
    await client.query(
      `UPDATE deliveries SET payment_status = 'Paid',
         status = CASE WHEN status IN ('Scheduled', 'Awaiting pickup') AND COALESCE(runs.rider_id, deliveries.rider_id) IS NOT NULL
                       THEN 'Rider assigned' ELSE status END
       FROM runs WHERE deliveries.run_id = runs.id AND deliveries.tracking_id = $1`,
      [payment.tracking_id]
    );
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function recordVerifiedSubscriptionPayment(reference, transaction) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      'SELECT * FROM subscription_payments WHERE reference = $1 FOR UPDATE', [reference]
    );
    const payment = result.rows[0];
    if (!payment) { await client.query('ROLLBACK'); return false; }
    if (transaction.status !== 'success' || transaction.reference !== reference
        || Number(transaction.amount) !== Number(payment.amount_kobo) || transaction.currency !== 'NGN') {
      await client.query("UPDATE subscription_payments SET status = 'failed' WHERE reference = $1 AND status <> 'success'", [reference]);
      await client.query('COMMIT');
      return false;
    }
    if (payment.status !== 'success') {
      await client.query("UPDATE subscription_payments SET status = 'success', verified_at = now() WHERE reference = $1", [reference]);
      await client.query(
        `INSERT INTO store_ride_subscriptions (id, store_id, ride_count, rides_remaining, amount_paid, payment_reference, source, expires_at)
         VALUES ($1, $2, $3, $3, $4, $5, 'purchase', now() + interval '30 days')
         ON CONFLICT (payment_reference) DO NOTHING`,
        [crypto.randomUUID(), payment.store_id, payment.ride_count, Number(payment.amount_kobo) / 100, reference]
      );
    }
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function requireUser(req, roles = []) {
  const token = cookieMap(req.headers.cookie).waka_session;
  if (!token) throw new HttpError(401, 'unauthenticated', 'Sign in to continue.');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const result = await pool.query(
    `SELECT u.id, u.email, u.role, u.store_id, u.full_name, u.password_reset_required
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active = true`,
    [tokenHash]
  );
  const user = result.rows[0];
  if (!user) throw new HttpError(401, 'session_expired', 'Your session has expired. Sign in again.');
  if (roles.length && !roles.includes(user.role)) throw new HttpError(403, 'forbidden', 'You do not have permission to perform this action.');
  if (user.password_reset_required && !['/api/auth/me', '/api/auth/password-change', '/api/auth/logout'].includes(new URL(req.url, 'http://localhost').pathname)) {
    throw new HttpError(403, 'password_reset_required', 'Change your temporary password before continuing.');
  }
  req.user = user;
  return user;
}

function requireSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    throw new HttpError(403, 'invalid_origin', 'Request origin is not allowed.');
  }
  if (parsed.host !== req.headers.host) throw new HttpError(403, 'invalid_origin', 'Cross-origin requests are not allowed.');
}

function mapStore(row) {
  return { id: row.id, name: row.name, short: row.short, category: row.category, color: row.color, whatsappPhone: row.whatsapp_phone || '', accountEmail: row.account_email || '', rideCredits: Number(row.ride_credit_balance || 0) };
}

function mapServiceArea(row) {
  return { id: row.id, name: row.name, active: row.active, fees: { Small: row.fee_small, Medium: row.fee_medium, Large: row.fee_large } };
}

function mapRidePlan(row) {
  return { rideCount: Number(row.ride_count), name: RIDE_PLAN_NAMES[row.ride_count], price: Number(row.price), active: Boolean(row.active) };
}

function mapRider(row) {
  return {
    id: row.id,
    name: row.name,
    initials: row.initials,
    phone: row.phone,
    bikeRegistration: row.bike_registration,
    location: row.location,
    active: row.active,
    accountEmail: row.account_email || ''
  };
}

function mapOrder(row) {
  return {
    id: row.tracking_id,
    runId: row.run_id,
    serviceDate: dateValue(row.service_date),
    storeId: row.store_id,
    recipient: row.recipient,
    phone: row.phone,
    pickupAddress: row.pickup_address,
    pickupMethod: row.pickup_method,
    address: row.address,
    zone: row.zone,
    time: toDisplayTime(row.departure_time),
    item: row.item,
    size: row.size,
    fee: row.fee,
    status: row.status,
    closedAt: row.closed_at ? dateMillis(row.closed_at) : null,
    closeReason: row.close_reason || null,
    paymentStatus: row.payment_status,
    subscriptionId: row.subscription_id || null,
    rideCreditUsed: Boolean(row.ride_credit_used),
    payer: row.payer,
    createdVia: row.created_via || 'app',
    recipientPaymentCollected: Boolean(row.recipient_payment_collected),
    riderId: row.assigned_rider_id || row.rider_id,
    riderName: row.rider_name || undefined,
    riderLocation: row.rider_location || undefined,
    createdAt: dateMillis(row.created_at)
  };
}

function mapRun(row, orders = []) {
  return {
    id: row.id,
    serviceDate: dateValue(row.service_date),
    zone: row.zone,
    time: toDisplayTime(row.departure_time),
    riderId: row.rider_id,
    assignmentSource: row.rider_assignment_source || 'manual',
    status: row.status,
    durationMinutes: row.duration_minutes,
    createdAt: dateMillis(row.created_at),
    orders
  };
}

async function loadState(user) {
  await pool.query(
    `UPDATE deliveries delivery
     SET status = 'Cancelled', closed_at = now(), close_reason = 'Payment was not completed within 24 hours.'
     WHERE delivery.status IN ('Scheduled', 'Awaiting pickup')
       AND delivery.payment_status = 'Pending' AND delivery.payer = 'business'
       AND delivery.created_at < now() - interval '24 hours'
       AND delivery.closed_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM payment_transactions payment
         WHERE payment.tracking_id = delivery.tracking_id AND payment.status = 'success'
       )`
  );
  await materializeScheduledRuns(pool);
  await syncWeeklyRunAssignments(pool);
  let storeRows;
  let riderRows;
  let deliveryRows;
  let runRows;

  if (user.role === 'admin') {
    [storeRows, riderRows, deliveryRows, runRows] = await Promise.all([
      pool.query(`SELECT store.*, account.email AS account_email, COALESCE(credits.balance, 0) AS ride_credit_balance
                  FROM stores store LEFT JOIN users account ON account.store_id = store.id AND account.role = 'customer'
                  LEFT JOIN store_ride_credit_accounts credits ON credits.store_id = store.id ORDER BY store.name`),
      pool.query(`SELECT rider.*, account.email AS account_email FROM riders rider LEFT JOIN users account ON account.id = rider.user_id ORDER BY rider.name`),
      pool.query(
        `SELECT d.*, COALESCE(r.rider_id, d.rider_id) AS assigned_rider_id,
                r.service_date, r.zone, r.departure_time, rider.name AS rider_name, rider.location AS rider_location
         FROM deliveries d JOIN runs r ON r.id = d.run_id
         LEFT JOIN riders rider ON rider.id = COALESCE(r.rider_id, d.rider_id) ORDER BY d.created_at DESC`
      ),
      pool.query('SELECT * FROM runs ORDER BY service_date DESC, departure_time, zone')
    ]);
  } else if (user.role === 'customer') {
    [storeRows, deliveryRows, runRows] = await Promise.all([
      pool.query(`SELECT store.*, account.email AS account_email, COALESCE(credits.balance, 0) AS ride_credit_balance
                  FROM stores store LEFT JOIN users account ON account.store_id = store.id AND account.role = 'customer'
                  LEFT JOIN store_ride_credit_accounts credits ON credits.store_id = store.id WHERE store.id = $1`, [user.store_id]),
      pool.query(
        `SELECT d.*, COALESCE(r.rider_id, d.rider_id) AS assigned_rider_id,
                r.service_date, r.zone, r.departure_time, rider.name AS rider_name, rider.location AS rider_location
         FROM deliveries d JOIN runs r ON r.id = d.run_id
         LEFT JOIN riders rider ON rider.id = COALESCE(r.rider_id, d.rider_id)
         WHERE d.store_id = $1 ORDER BY d.created_at DESC`,
        [user.store_id]
      ),
      pool.query(
        `SELECT DISTINCT r.* FROM runs r JOIN deliveries d ON d.run_id = r.id
         WHERE d.store_id = $1 ORDER BY r.service_date DESC, r.departure_time, r.zone`,
        [user.store_id]
      )
    ]);
    riderRows = { rows: [] };
  } else {
    [riderRows, deliveryRows, runRows] = await Promise.all([
      pool.query('SELECT rider.*, account.email AS account_email FROM riders rider LEFT JOIN users account ON account.id = rider.user_id WHERE rider.user_id = $1', [user.id]),
      pool.query(
        `SELECT d.*, COALESCE(r.rider_id, d.rider_id) AS assigned_rider_id,
                r.service_date, r.zone, r.departure_time, rider.name AS rider_name, rider.location AS rider_location
         FROM deliveries d JOIN runs r ON r.id = d.run_id
         JOIN riders rider ON rider.id = COALESCE(r.rider_id, d.rider_id)
         WHERE rider.user_id = $1 ORDER BY d.created_at DESC`,
        [user.id]
      ),
      pool.query(
        `SELECT DISTINCT r.* FROM runs r JOIN deliveries d ON d.run_id = r.id
         JOIN riders rider ON rider.id = COALESCE(r.rider_id, d.rider_id)
         WHERE rider.user_id = $1
         UNION
         SELECT r.* FROM runs r JOIN riders rider ON rider.id = r.rider_id
         WHERE rider.user_id = $1
         ORDER BY service_date DESC, departure_time, zone`,
        [user.id]
      )
    ]);
    storeRows = { rows: [] };
  }

  const orders = deliveryRows.rows.map(mapOrder);
  // The sending business can pass the PIN to its recipient. Riders never receive it.
  if (user.role === 'customer' && String(process.env.DELIVERY_PIN_SECRET || '').length >= 32) {
    orders.filter(order => order.status !== 'Delivered')
      .forEach(order => { order.deliveryPin = deliveryPin(process.env.DELIVERY_PIN_SECRET, order.id); });
  }
  const orderGroups = new Map();
  orders.forEach(order => {
    if (!orderGroups.has(order.runId)) orderGroups.set(order.runId, []);
    orderGroups.get(order.runId).push(order);
  });
  const runs = runRows.rows.map(row => mapRun(row, orderGroups.get(row.id) || []));
  const serviceAreaRows = await pool.query(
    user.role === 'admin'
      ? 'SELECT * FROM service_areas ORDER BY name'
      : 'SELECT * FROM service_areas WHERE active = true ORDER BY name'
  );
  const subscriptionPlans = await pool.query('SELECT ride_count, price, active FROM subscription_plans ORDER BY ride_count');
  const adminSubscriptions = user.role === 'admin'
    ? await pool.query(
      `SELECT subscription.*, store.name AS store_name, assigner.full_name AS assigned_by_name
       FROM store_ride_subscriptions subscription
       JOIN stores store ON store.id = subscription.store_id
       LEFT JOIN users assigner ON assigner.id = subscription.assigned_by
       ORDER BY subscription.created_at DESC`
    )
    : { rows: [] };
  let rideSubscription = null;
  let subscriptionHistory = [];
  let pendingPlanPayments = [];
  if (user.role === 'customer') {
    const subscriptions = await pool.query(
      `SELECT id, ride_count, rides_remaining, amount_paid, source, expires_at, created_at
       FROM store_ride_subscriptions
       WHERE store_id = $1 ORDER BY created_at DESC LIMIT 8`, [user.store_id]
    );
    subscriptionHistory = subscriptions.rows.map(row => ({
      id: row.id, rideCount: row.ride_count, planName: RIDE_PLAN_NAMES[row.ride_count], source: row.source,
      ridesRemaining: row.rides_remaining, amountPaid: row.amount_paid, expiresAt: row.expires_at,
      purchasedAt: row.created_at,
      status: row.expires_at <= new Date() ? 'Expired' : row.rides_remaining === 0 ? 'Used up' : 'Active'
    }));
    rideSubscription = subscriptionHistory.find(plan => plan.status === 'Active') || null;
    const pendingPayments = await pool.query(
      `SELECT reference, ride_count, amount_kobo, created_at FROM subscription_payments
       WHERE store_id = $1 AND status = 'initialized' ORDER BY created_at DESC LIMIT 8`, [user.store_id]
    );
    pendingPlanPayments = pendingPayments.rows.map(row => ({
      reference: row.reference, rideCount: row.ride_count, planName: RIDE_PLAN_NAMES[row.ride_count],
      amount: Number(row.amount_kobo) / 100, createdAt: row.created_at
    }));
  }
  const scheduleRows = await pool.query(
    `SELECT schedule.service_area_id, area.name AS zone, schedule.weekday, schedule.departure_time,
            schedule.rider_id, rider.name AS rider_name
     FROM service_area_run_schedules schedule
     JOIN service_areas area ON area.id = schedule.service_area_id
     LEFT JOIN riders rider ON rider.id = schedule.rider_id
     WHERE $1::text = 'admin' OR area.active = true
     ORDER BY area.name, schedule.weekday, schedule.departure_time`,
    [user.role]
  );
  const dateRunSlots = await pool.query(
    `SELECT service_date, zone, departure_time
     FROM runs
     WHERE rider_assignment_source = 'date' AND service_date >= $1::date`,
    [localDateISO()]
  );
  return {
    stores: storeRows.rows.map(mapStore),
    serviceAreas: serviceAreaRows.rows.map(mapServiceArea),
    subscriptionPlans: subscriptionPlans.rows.map(mapRidePlan),
    adminSubscriptions: adminSubscriptions.rows.map(row => ({
      id: row.id,
      storeId: row.store_id,
      storeName: row.store_name,
      rideCount: Number(row.ride_count),
      planName: RIDE_PLAN_NAMES[row.ride_count],
      ridesRemaining: Number(row.rides_remaining),
      amountPaid: Number(row.amount_paid),
      source: row.source,
      assignedBy: row.assigned_by_name || null,
      assignmentReason: row.assignment_reason || null,
      startsAt: row.starts_at,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      status: row.expires_at <= new Date() ? 'Expired' : row.rides_remaining === 0 ? 'Used up' : 'Active'
    })),
    rideSubscription,
    subscriptionHistory,
    pendingPlanPayments,
    riders: riderRows.rows.map(mapRider),
    orders,
    runs,
    serviceAreaSchedules: scheduleRows.rows.map(row => ({
      serviceAreaId: row.service_area_id,
      zone: row.zone,
      weekday: Number(row.weekday),
      time: toDisplayTime(row.departure_time),
      riderId: user.role === 'admin' ? row.rider_id : null,
      riderName: user.role === 'admin' ? row.rider_name : null
    })),
    dateRunSlots: dateRunSlots.rows.map(row => ({
      serviceDate: dateValue(row.service_date),
      zone: row.zone,
      time: toDisplayTime(row.departure_time)
    })),
    dispatchConfig: {
      runDurationMinutes,
      turnaroundMinutes
    }
  };
}

function initials(name) {
  return name.split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase();
}

function mapDbError(error) {
  if (error.code === '23505') return new HttpError(409, 'duplicate_record', 'An account or record with those details already exists.');
  if (error.code === '23503') return new HttpError(400, 'invalid_reference', 'The selected business, rider, or run does not exist.');
  if (error.code === '23514') return new HttpError(400, 'constraint_violation', 'The submitted data does not meet the database rules.');
  return error;
}

async function handleApi(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/api/maps-config') {
    return sendJson(res, 200, {
      googleMapsApiKey: process.env.GOOGLE_MAPS_API_KEY || '',
      googleMapsMapId: process.env.GOOGLE_MAPS_MAP_ID || 'DEMO_MAP_ID'
    });
  }
  if (req.method === 'GET' && url.pathname === '/api/auth/config') {
    return sendJson(res, 200, { googleClientId: process.env.GOOGLE_CLIENT_ID || '' });
  }
  const pathname = url.pathname;
  const method = req.method;
  const secure = process.env.NODE_ENV === 'production';

  if (method === 'GET' && pathname === '/api/health') {
    await pool.query('SELECT 1');
    return sendJson(res, 200, { status: 'ok', database: 'connected' });
  }

  if (method === 'GET' && pathname === '/api/whatsapp/webhook') {
    const mode = url.searchParams.get('hub.mode');
    const token = url.searchParams.get('hub.verify_token');
    const challenge = url.searchParams.get('hub.challenge');
    if (!process.env.WHATSAPP_VERIFY_TOKEN) return sendJson(res, 503, { error: { code: 'whatsapp_not_configured', message: 'WhatsApp webhook verification is not configured.' } });
    if (mode !== 'subscribe' || !challenge || token !== process.env.WHATSAPP_VERIFY_TOKEN) {
      return sendJson(res, 403, { error: { code: 'whatsapp_verification_failed', message: 'WhatsApp webhook verification failed.' } });
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(challenge);
  }

  if (method === 'POST' && pathname === '/api/whatsapp/webhook') {
    const appSecret = process.env.WHATSAPP_APP_SECRET;
    if (!appSecret) return sendJson(res, 503, { error: { code: 'whatsapp_not_configured', message: 'WhatsApp webhook signature checking is not configured.' } });
    const raw = await readRawBody(req);
    const signature = String(req.headers['x-hub-signature-256'] || '').replace(/^sha256=/, '');
    const expected = crypto.createHmac('sha256', appSecret).update(raw).digest();
    const signatureValid = /^[a-f0-9]{64}$/i.test(signature)
      && crypto.timingSafeEqual(expected, Buffer.from(signature, 'hex'));
    if (!signatureValid) throw new HttpError(401, 'invalid_webhook_signature', 'WhatsApp webhook signature is invalid.');
    let event;
    try { event = JSON.parse(raw.toString('utf8')); }
    catch { throw new HttpError(400, 'invalid_webhook', 'WhatsApp webhook body is invalid.'); }
    const messages = (event.entry || []).flatMap(entry => entry.changes || [])
      .flatMap(change => change.value?.messages || []);
    for (const message of messages) await processWhatsAppMessage(message);
    return sendJson(res, 200, { received: true });
  }

  if (method === 'POST' && pathname === '/api/payments/paystack/webhook') {
    const secret = process.env.PAYSTACK_SECRET_KEY;
    if (!secret) return sendJson(res, 503, { error: { code: 'payments_unavailable', message: 'Payment webhook is not configured.' } });
    const raw = await readRawBody(req);
    const modernHeader = String(req.headers['paystack-signature'] || '');
    let valid = false;
    if (modernHeader && process.env.PAYSTACK_WEBHOOK_SECRET) {
      let timestamp = null;
      const signatures = [];
      for (const part of modernHeader.split(',')) {
        const index = part.indexOf('=');
        if (index < 0) continue;
        const key = part.slice(0, index).trim();
        const value = part.slice(index + 1).trim();
        if (key === 't') timestamp = value;
        if (key === 'v1') signatures.push(value.split(':').at(-1));
      }
      const now = Math.floor(Date.now() / 1000);
      if (/^\d+$/.test(timestamp || '') && Math.abs(now - Number(timestamp)) <= 300) {
        const secrets = [process.env.PAYSTACK_WEBHOOK_SECRET, ...(process.env.PAYSTACK_WEBHOOK_SECRET_PREVIOUS || '').split(',')].filter(Boolean);
        valid = secrets.some(key => {
          const expected = crypto.createHmac('sha512', key).update(`${timestamp}.`).update(raw).digest();
          return signatures.some(value => /^[a-f0-9]{128}$/.test(value)
            && crypto.timingSafeEqual(expected, Buffer.from(value, 'hex')));
        });
      }
    } else {
      const signature = String(req.headers['x-paystack-signature'] || '');
      const expected = crypto.createHmac('sha512', secret).update(raw).digest();
      valid = /^[a-f0-9]{128}$/i.test(signature)
        && crypto.timingSafeEqual(expected, Buffer.from(signature, 'hex'));
    }
    if (!valid) {
      throw new HttpError(401, 'invalid_webhook_signature', 'Paystack webhook signature is invalid.');
    }
    let event;
    try { event = JSON.parse(raw.toString('utf8')); }
    catch { throw new HttpError(400, 'invalid_webhook', 'Paystack webhook body is invalid.'); }
    if (event.event === 'charge.success' && event.data?.reference) {
      const transaction = await paystackVerify(String(event.data.reference));
      await recordVerifiedPayment(String(event.data.reference), transaction);
    }
    return sendJson(res, 200, { received: true });
  }

  const paymentInitMatch = /^\/api\/orders\/([^/]+)\/payment$/.exec(pathname);
  if (method === 'POST' && pathname === '/api/subscriptions/payment') {
    requireSameOrigin(req);
    const user = await requireUser(req, ['customer']);
    const body = await readJson(req);
    const rideCount = Number(body.rideCount);
    assert([50, 100, 200].includes(rideCount), 'Choose a valid ride plan.');
    const secret = process.env.PAYSTACK_SECRET_KEY;
    if (!secret) throw new HttpError(503, 'payments_unavailable', 'Online payment is not configured yet.');
    const plan = await pool.query('SELECT price FROM subscription_plans WHERE ride_count = $1 AND active = true', [rideCount]);
    if (!plan.rowCount) throw new HttpError(404, 'subscription_plan_unavailable', 'That ride plan is unavailable.');
    const remainingPlan = await pool.query(
      'SELECT 1 FROM store_ride_subscriptions WHERE store_id = $1 AND expires_at > now() AND rides_remaining > 0 LIMIT 1',
      [user.store_id]
    );
    if (remainingPlan.rowCount) throw new HttpError(409, 'ride_plan_active', 'Use your remaining plan rides before buying another monthly plan.');
    const reference = `waka-plan-${crypto.randomUUID()}`;
    const amountKobo = Number(plan.rows[0].price) * 100;
    const forwardedProtocol = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const callbackProtocol = ['http', 'https'].includes(forwardedProtocol)
      ? forwardedProtocol
      : secure ? 'https' : 'http';
    const callbackUrl = new URL('/', `${callbackProtocol}://${req.headers.host}`);
    callbackUrl.searchParams.set('subscription_reference', reference);
    await pool.query(
      `INSERT INTO subscription_payments (reference, store_id, ride_count, amount_kobo)
       VALUES ($1, $2, $3, $4)`, [reference, user.store_id, rideCount, amountKobo]
    );
    const response = await fetch('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: user.email, amount: amountKobo, currency: 'NGN', reference,
        callback_url: callbackUrl.toString(),
        metadata: { type: 'ride_subscription', storeId: user.store_id, rideCount } }),
      signal: AbortSignal.timeout(10000)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload.status !== true || !payload.data?.authorization_url) {
      await pool.query("UPDATE subscription_payments SET status = 'failed' WHERE reference = $1", [reference]);
      throw new HttpError(502, 'payment_initialization_failed', payload.message || 'Paystack could not start checkout.');
    }
    return sendJson(res, 200, { authorizationUrl: payload.data.authorization_url, reference });
  }

  if (method === 'POST' && pathname === '/api/subscriptions/verify') {
    requireSameOrigin(req);
    const user = await requireUser(req, ['customer']);
    const body = await readJson(req);
    const reference = requiredText(body.reference, 'Payment reference', 120);
    const ownedPayment = await pool.query('SELECT 1 FROM subscription_payments WHERE reference = $1 AND store_id = $2', [reference, user.store_id]);
    if (!ownedPayment.rowCount) throw new HttpError(404, 'subscription_payment_not_found', 'That plan payment was not found.');
    const transaction = await paystackVerify(reference);
    const activated = await recordVerifiedSubscriptionPayment(reference, transaction);
    if (!activated) throw new HttpError(402, 'subscription_payment_unverified', 'We could not confirm that plan payment. Please check Paystack and try again.');
    return sendJson(res, 200, { activated: true });
  }

  if (method === 'POST' && paymentInitMatch) {
    requireSameOrigin(req);
    const user = await requireUser(req, ['customer']);
    const orderId = decodeURIComponent(paymentInitMatch[1]);
    const result = await pool.query(
      `SELECT d.tracking_id, d.fee, d.payment_status, d.payer, d.status
       FROM deliveries d WHERE d.tracking_id = $1 AND d.store_id = $2`,
      [orderId, user.store_id]
    );
    const order = result.rows[0];
    if (!order) throw new HttpError(404, 'order_not_found', 'Parcel was not found on your business account.');
    if (order.status === 'Cancelled') throw new HttpError(409, 'order_cancelled', 'This booking was closed. Create a new booking to pay and dispatch.');
    if (order.payer !== 'business') throw new HttpError(409, 'recipient_pays', 'This booking is set for the recipient to pay on delivery.');
    if (order.payment_status === 'Paid') throw new HttpError(409, 'already_paid', 'This parcel has already been paid.');
    const secret = process.env.PAYSTACK_SECRET_KEY;
    if (!secret) throw new HttpError(503, 'payments_unavailable', 'Online payment is not configured yet.');
    const reference = `waka-${order.tracking_id.toLowerCase()}-${crypto.randomBytes(8).toString('hex')}`;
    const amountKobo = Number(order.fee) * 100;
    const callbackUrl = new URL('/', `${secure ? 'https' : 'http'}://${req.headers.host}`).toString();
    const response = await fetch('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: user.email,
        amount: amountKobo,
        currency: 'NGN',
        reference,
        callback_url: callbackUrl,
        metadata: { tracking_id: order.tracking_id }
      })
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload.status !== true || !payload.data?.authorization_url || payload.data.reference !== reference) {
      throw new HttpError(502, 'payment_initialization_failed', 'Paystack could not start checkout. Please try again.');
    }
    await pool.query(
      `INSERT INTO payment_transactions (reference, tracking_id, amount_kobo)
       VALUES ($1, $2, $3)`,
      [reference, order.tracking_id, amountKobo]
    );
    return sendJson(res, 200, { authorizationUrl: payload.data.authorization_url, reference });
  }

  if (method === 'POST' && pathname === '/api/payments/paystack/verify') {
    requireSameOrigin(req);
    const user = await requireUser(req, ['customer']);
    const body = await readJson(req);
    const reference = requiredText(body.reference, 'Payment reference', 120);
    const owned = await pool.query(
      `SELECT 1 FROM payment_transactions payment JOIN deliveries delivery ON delivery.tracking_id = payment.tracking_id
       WHERE payment.reference = $1 AND delivery.store_id = $2`,
      [reference, user.store_id]
    );
    if (!owned.rowCount) throw new HttpError(404, 'payment_not_found', 'Payment was not found for this business account.');
    const transaction = await paystackVerify(reference);
    const paid = await recordVerifiedPayment(reference, transaction);
    if (!paid) throw new HttpError(409, 'payment_not_confirmed', 'Paystack has not confirmed the expected amount for this payment.');
    return sendJson(res, 200, { paid: true });
  }

  if (method === 'POST' && pathname === '/api/auth/login') {
    requireSameOrigin(req);
    const body = await readJson(req);
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const result = await pool.query('SELECT * FROM users WHERE lower(email) = $1 AND active = true', [email]);
    const account = result.rows[0];
    if (!account || !(await verifyPassword(password, account.password_hash))) {
      throw new HttpError(401, 'invalid_credentials', 'Email or password is incorrect.');
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    await pool.query('DELETE FROM sessions WHERE expires_at <= now()');
    await pool.query(
      'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + ($3 * interval \'1 hour\'))',
      [tokenHash, account.id, sessionHours]
    );
    return sendJson(res, 200, {
      user: { id: account.id, email: account.email, role: account.role, storeId: account.store_id, name: account.full_name, mustChangePassword: account.password_reset_required }
    }, { 'Set-Cookie': sessionCookie(token, secure) });
  }

  if (method === 'POST' && pathname === '/api/auth/google') {
    requireSameOrigin(req);
    const body = await readJson(req);
    const credential = String(body.credential || '');
    const businessName = String(body.businessName || '').trim();
    assert(process.env.GOOGLE_CLIENT_ID, 'Google sign in is not configured yet.', 'google_not_configured');
    assert(credential.length > 100 && credential.length <= 12000, 'Google sign in did not return a valid credential. Please try again.');
    const tokenInfoResponse = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
    const tokenInfo = await tokenInfoResponse.json().catch(() => ({}));
    if (!tokenInfoResponse.ok || tokenInfo.aud !== process.env.GOOGLE_CLIENT_ID
        || !['accounts.google.com', 'https://accounts.google.com'].includes(tokenInfo.iss)
        || Number(tokenInfo.exp) * 1000 <= Date.now() || tokenInfo.email_verified !== 'true') {
      throw new HttpError(401, 'invalid_google_credential', 'Google could not verify this sign in. Please try again.');
    }
    const email = String(tokenInfo.email || '').trim().toLowerCase();
    const googleName = String(tokenInfo.name || tokenInfo.given_name || '').trim().slice(0, 120);
    assert(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), 'Google did not provide a valid email address.');
    let accountResult = await pool.query('SELECT * FROM users WHERE lower(email) = $1', [email]);
    let account = accountResult.rows[0];
    if (account && (account.role !== 'customer' || !account.active)) {
      throw new HttpError(403, 'google_account_not_allowed', 'This Google account is not linked to an active business customer account.');
    }
    if (!account) {
      assert(businessName.length >= 2 && businessName.length <= 120, 'Enter your business name to create your business account.');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        accountResult = await client.query('SELECT * FROM users WHERE lower(email) = $1 FOR UPDATE', [email]);
        account = accountResult.rows[0];
        if (!account) {
          const storeId = crypto.randomUUID();
          const storeColor = ['green', 'purple', 'orange', 'blue', 'pink'][Math.floor(Math.random() * 5)];
          const storeShort = initials(businessName).slice(0, 3) || 'BC';
          await client.query(
            'INSERT INTO stores (id, name, short, color) VALUES ($1, $2, $3, $4)',
            [storeId, businessName, storeShort, storeColor]
          );
          const temporaryHash = await hashPassword(crypto.randomBytes(32).toString('base64url'));
          const created = await client.query(
            `INSERT INTO users (id, email, password_hash, role, store_id, full_name)
             VALUES ($1, $2, $3, 'customer', $4, $5) RETURNING *`,
            [crypto.randomUUID(), email, temporaryHash, storeId, googleName || businessName]
          );
          account = created.rows[0];
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw mapDbError(error);
      } finally {
        client.release();
      }
      if (account.role !== 'customer' || !account.active) {
        throw new HttpError(403, 'google_account_not_allowed', 'This Google account is not linked to an active business customer account.');
      }
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    await pool.query('DELETE FROM sessions WHERE expires_at <= now()');
    await pool.query(
      'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + ($3 * interval \'1 hour\'))',
      [tokenHash, account.id, sessionHours]
    );
    return sendJson(res, 200, {
      user: { id: account.id, email: account.email, role: account.role, storeId: account.store_id, name: account.full_name, mustChangePassword: account.password_reset_required }
    }, { 'Set-Cookie': sessionCookie(token, secure) });
  }

  const accountPasswordMatch = /^\/api\/admin\/accounts\/(business|rider)\/([^/]+)\/(password|reset-link)$/.exec(pathname);
  if (method === 'POST' && accountPasswordMatch) {
    requireSameOrigin(req);
    await requireUser(req, ['admin']);
    const [, accountType, encodedId, action] = accountPasswordMatch;
    const accountId = decodeURIComponent(encodedId);
    const accountResult = accountType === 'business'
      ? await pool.query("SELECT id, email, full_name FROM users WHERE store_id = $1 AND role = 'customer'", [accountId])
      : await pool.query("SELECT account.id, account.email, account.full_name FROM users account JOIN riders rider ON rider.user_id = account.id WHERE rider.id = $1 AND account.role = 'rider'", [accountId]);
    const account = accountResult.rows[0];
    if (!account) throw new HttpError(404, 'account_not_found', 'Account was not found.');
    if (action === 'password') {
      const body = await readJson(req);
      const password = String(body.password || '');
      assert(password.length >= 12 && password.length <= 256, 'Temporary password must contain between 12 and 256 characters.');
      await pool.query('UPDATE users SET password_hash = $2, password_reset_required = true WHERE id = $1', [account.id, await hashPassword(password)]);
      await pool.query('DELETE FROM sessions WHERE user_id = $1', [account.id]);
      await pool.query('DELETE FROM password_reset_tokens WHERE user_id = $1', [account.id]);
      return sendJson(res, 200, { reset: true });
    }
    const body = await readJson(req);
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    await pool.query('DELETE FROM password_reset_tokens WHERE user_id = $1 AND consumed_at IS NULL', [account.id]);
    await pool.query('INSERT INTO password_reset_tokens (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval \'24 hours\')', [tokenHash, account.id]);
    await pool.query('UPDATE users SET password_reset_required = true WHERE id = $1', [account.id]);
    await pool.query('DELETE FROM sessions WHERE user_id = $1', [account.id]);
    const forwardedProtocol = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const protocol = ['http', 'https'].includes(forwardedProtocol) ? forwardedProtocol : secure ? 'https' : 'http';
    const baseUrl = (process.env.PUBLIC_APP_URL || `${protocol}://${req.headers.host}`).replace(/\/$/, '');
    const resetUrl = new URL('/reset-password.html', baseUrl);
    resetUrl.searchParams.set('token', token);
    let emailSent = false;
    let emailUnavailable = false;
    let emailFailed = false;
    if (body.sendEmail === true) {
      if (!process.env.RESEND_API_KEY || !process.env.RESEND_FROM_EMAIL) emailUnavailable = true;
      else {
        const response = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from: process.env.RESEND_FROM_EMAIL,
            to: [account.email],
            subject: 'Reset your Waka Express password',
            text: `Hello ${account.full_name},\n\nAn administrator requested a password reset for your Waka Express account. Use this link within 24 hours:\n${resetUrl}\n\nIf you did not expect this, contact Waka Express support.`
          }),
          signal: AbortSignal.timeout(10000)
        });
        if (!response.ok) emailFailed = true;
        else emailSent = true;
      }
    }
    return sendJson(res, 200, { resetUrl: resetUrl.toString(), emailSent, emailUnavailable, emailFailed });
  }

  if (method === 'POST' && pathname === '/api/auth/password-reset/complete') {
    requireSameOrigin(req);
    const body = await readJson(req);
    const token = String(body.token || '');
    const password = String(body.password || '');
    assert(/^[A-Za-z0-9_-]{40,60}$/.test(token), 'This reset link is invalid or has expired.', 'reset_link_invalid');
    assert(password.length >= 12 && password.length <= 256, 'Password must contain between 12 and 256 characters.');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const reset = await client.query('SELECT user_id FROM password_reset_tokens WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > now() FOR UPDATE', [tokenHash]);
      if (!reset.rowCount) throw new HttpError(400, 'reset_link_invalid', 'This reset link is invalid or has expired.');
      const userId = reset.rows[0].user_id;
      await client.query('UPDATE users SET password_hash = $2, password_reset_required = false WHERE id = $1 AND active = true', [userId, await hashPassword(password)]);
      await client.query('UPDATE password_reset_tokens SET consumed_at = now() WHERE token_hash = $1', [tokenHash]);
      await client.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
      await client.query('COMMIT');
      return sendJson(res, 200, { reset: true });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  if (method === 'POST' && pathname === '/api/auth/password-change') {
    requireSameOrigin(req);
    const user = await requireUser(req);
    const body = await readJson(req);
    const currentPassword = String(body.currentPassword || '');
    const password = String(body.password || '');
    assert(password.length >= 12 && password.length <= 256, 'New password must contain between 12 and 256 characters.');
    const current = await pool.query('SELECT password_hash FROM users WHERE id = $1', [user.id]);
    if (!current.rowCount || !(await verifyPassword(currentPassword, current.rows[0].password_hash))) throw new HttpError(401, 'invalid_password', 'Enter the temporary password you signed in with.');
    await pool.query('UPDATE users SET password_hash = $2, password_reset_required = false WHERE id = $1', [user.id, await hashPassword(password)]);
    await pool.query('DELETE FROM password_reset_tokens WHERE user_id = $1', [user.id]);
    return sendJson(res, 200, { changed: true });
  }

  if (method === 'POST' && pathname === '/api/auth/logout') {
    requireSameOrigin(req);
    const token = cookieMap(req.headers.cookie).waka_session;
    if (token) {
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      await pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
    }
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearSessionCookie(secure) });
  }

  if (method === 'GET' && pathname === '/api/auth/me') {
    const user = await requireUser(req);
    return sendJson(res, 200, {
      user: { id: user.id, email: user.email, role: user.role, storeId: user.store_id, name: user.full_name, mustChangePassword: user.password_reset_required }
    });
  }

  if (method === 'GET' && pathname === '/api/state') {
    const user = await requireUser(req);
    return sendJson(res, 200, await loadState(user));
  }

  if (method === 'GET' && pathname === '/api/rider-locations') {
    await requireUser(req, ['admin']);
    await pool.query(
      `DELETE FROM rider_locations
       WHERE updated_at <= now() - interval '2 minutes'
          OR NOT EXISTS (
            SELECT 1 FROM runs active_run
            WHERE active_run.id = rider_locations.run_id
              AND active_run.rider_id = rider_locations.rider_id
              AND active_run.status = 'In progress'
          )`
    );
    const result = await pool.query(
      `SELECT rider.id AS rider_id, rider.name AS rider_name, rider.bike_registration,
              active_run.id AS run_id, active_run.zone, active_run.departure_time,
              rl.latitude, rl.longitude, rl.accuracy_meters, rl.updated_at
       FROM rider_locations rl
       JOIN riders rider ON rider.id = rl.rider_id
       JOIN runs active_run ON active_run.id = rl.run_id AND active_run.rider_id = rider.id
       WHERE active_run.status = 'In progress'
         AND rl.updated_at > now() - interval '2 minutes'
       ORDER BY rider.name`
    );
    return sendJson(res, 200, {
      locations: result.rows.map(row => ({
        riderId: row.rider_id,
        riderName: row.rider_name,
        bikeRegistration: row.bike_registration,
        runId: row.run_id,
        zone: row.zone,
        departureTime: toDisplayTime(row.departure_time),
        latitude: row.latitude,
        longitude: row.longitude,
        accuracyMeters: row.accuracy_meters,
        updatedAt: row.updated_at
      }))
    });
  }

  if (method === 'POST' && pathname === '/api/rider/location') {
    requireSameOrigin(req);
    const user = await requireUser(req, ['rider']);
    const body = await readJson(req);
    const location = parseLocation(body);
    assert(location, 'Provide valid GPS coordinates.', 'invalid_location');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const riderResult = await client.query('SELECT id FROM riders WHERE user_id = $1 FOR UPDATE', [user.id]);
      if (!riderResult.rowCount) throw new HttpError(403, 'rider_profile_missing', 'Your rider profile is unavailable.');
      const activeRuns = await client.query(
        `SELECT id FROM runs
         WHERE rider_id = $1 AND status = 'In progress'
         ORDER BY service_date, departure_time
         LIMIT 2 FOR UPDATE`,
        [riderResult.rows[0].id]
      );
      if (activeRuns.rowCount !== 1) {
        throw new HttpError(409, 'no_active_run', 'Location sharing is available only during one active run.');
      }
      const saved = await client.query(
        `INSERT INTO rider_locations
           (rider_id, run_id, latitude, longitude, accuracy_meters, updated_at)
         VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (rider_id) DO UPDATE SET
           run_id = EXCLUDED.run_id,
           latitude = EXCLUDED.latitude,
           longitude = EXCLUDED.longitude,
           accuracy_meters = EXCLUDED.accuracy_meters,
           updated_at = now()
         WHERE rider_locations.updated_at <= now() - interval '5 seconds'
         RETURNING updated_at`,
        [riderResult.rows[0].id, activeRuns.rows[0].id, location.latitude, location.longitude, location.accuracyMeters]
      );
      if (!saved.rowCount) throw new HttpError(429, 'location_rate_limited', 'Wait a moment before sending another location update.');
      await client.query('COMMIT');
      return sendJson(res, 200, { ok: true, updatedAt: saved.rows[0].updated_at });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  if (method === 'DELETE' && pathname === '/api/rider/location') {
    requireSameOrigin(req);
    const user = await requireUser(req, ['rider']);
    await pool.query(
      'DELETE FROM rider_locations WHERE rider_id = (SELECT id FROM riders WHERE user_id = $1)',
      [user.id]
    );
    return sendJson(res, 200, { ok: true });
  }

  if (method === 'POST' && pathname === '/api/service-areas') {
    requireSameOrigin(req);
    await requireUser(req, ['admin']);
    const body = await readJson(req);
    const name = requiredText(body.name, 'Service area name', 80);
    assert(name.length >= 2, 'Service area name must contain at least 2 characters.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const feeSmall = Number(body.feeSmall ?? 1800);
      const feeMedium = Number(body.feeMedium ?? 2500);
      const feeLarge = Number(body.feeLarge ?? 3400);
      assert([feeSmall, feeMedium, feeLarge].every(value => Number.isInteger(value) && value >= 1200 && value <= 10000000), 'Each route price must be at least ₦1,200.');
      const result = await client.query(
        'INSERT INTO service_areas (id, name, fee_small, fee_medium, fee_large) VALUES ($1, $2, $3, $4, $5) RETURNING *',
        [crypto.randomUUID(), name, feeSmall, feeMedium, feeLarge]
      );
      await client.query(
        `INSERT INTO service_area_run_schedules (service_area_id, weekday, departure_time)
         SELECT $1, day.weekday, departure.departure_time
         FROM generate_series(0, 6) AS day(weekday)
         CROSS JOIN (VALUES ('11:00'::time), ('14:00'::time), ('17:00'::time)) AS departure(departure_time)
         ON CONFLICT (service_area_id, weekday, departure_time) DO NOTHING`,
        [result.rows[0].id]
      );
      await client.query('COMMIT');
      return sendJson(res, 201, { serviceArea: mapServiceArea(result.rows[0]) });
    } catch (error) {
      await client.query('ROLLBACK');
      throw mapDbError(error);
    } finally {
      client.release();
    }
  }

  if (method === 'POST' && pathname === '/api/service-area-run-schedules') {
    requireSameOrigin(req);
    await requireUser(req, ['admin']);
    const body = await readJson(req);
    const serviceAreaId = requiredText(body.serviceAreaId, 'Service area');
    const scope = body.scope || 'departure';
    assert(['departure', 'day', 'week'].includes(scope), 'Choose a valid assignment scope.');
    const weekday = scope === 'week' ? null : Number(body.weekday);
    if (scope !== 'week') assert(Number.isInteger(weekday) && weekday >= 0 && weekday <= 6, 'Choose a valid day of the week.');
    const time = scope === 'departure' ? departureFromInput(body.time) : null;
    if (scope === 'departure') assert(time, 'Choose a valid departure time.');
    const riderId = body.riderId ? requiredText(body.riderId, 'Rider') : null;
    const previousWeekday = body.previousWeekday === undefined || body.previousWeekday === null ? null : Number(body.previousWeekday);
    const previousTime = body.previousTime ? departureFromInput(body.previousTime) : null;
    if (previousWeekday !== null) assert(Number.isInteger(previousWeekday) && previousWeekday >= 0 && previousWeekday <= 6 && previousTime, 'The original weekly departure is invalid.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const areaResult = await client.query('SELECT id, name FROM service_areas WHERE id = $1 FOR SHARE', [serviceAreaId]);
      if (!areaResult.rowCount) throw new HttpError(404, 'service_area_not_found', 'Service area was not found.');
      if (scope !== 'departure' && previousWeekday !== null) throw new HttpError(400, 'bulk_edit_not_supported', 'Edit one departure at a time; choose a bulk scope to assign multiple departures.');
      const oldSlotChanged = previousWeekday !== null && (previousWeekday !== weekday || previousTime !== time);
      if (oldSlotChanged) {
        const removed = await client.query(
          `DELETE FROM service_area_run_schedules
           WHERE service_area_id = $1 AND weekday = $2 AND departure_time = $3`,
          [serviceAreaId, previousWeekday, toSqlTime(previousTime)]
        );
        if (!removed.rowCount) throw new HttpError(404, 'schedule_not_found', 'The weekly departure being edited no longer exists.');
        await removeEmptyWeeklyRuns(client, areaResult.rows[0].name, previousWeekday, toSqlTime(previousTime));
      }
      const slotsResult = scope === 'departure'
        ? { rows: [{ weekday, departure_time: toSqlTime(time) }] }
        : await client.query(
          `SELECT weekday, departure_time
           FROM service_area_run_schedules
           WHERE service_area_id = $1 AND ($2::text = 'week' OR weekday = $3)
           ORDER BY weekday, departure_time
           FOR UPDATE`,
          [serviceAreaId, scope, weekday ?? 0]
        );
      if (scope !== 'departure' && !slotsResult.rows.length) {
        throw new HttpError(404, 'schedule_not_found', scope === 'day' ? 'There are no scheduled departures on that day for this service area.' : 'There are no weekly departures configured for this service area.');
      }
      if (riderId) {
        const riderResult = await client.query('SELECT id FROM riders WHERE id = $1 AND active = true FOR SHARE', [riderId]);
        if (!riderResult.rowCount) throw new HttpError(409, 'rider_unavailable', 'Choose an active rider.');
        const today = localDateISO();
        for (const slot of slotsResult.rows) {
          const slotWeekday = Number(slot.weekday);
          const slotTime = toDisplayTime(slot.departure_time);
          const firstDate = Array.from({ length: 8 }, (_, index) => dateOffset(today, index + 1))
            .find(date => weekdayForDate(date) === slotWeekday);
          const proposed = { serviceDate: firstDate, time: slotTime, durationMinutes: runDurationMinutes };
          await assertNoRecurringScheduleConflict(client, riderId, proposed, serviceAreaId);
          for (let offset = 1; offset <= scheduleLookaheadDays + 1; offset += 1) {
            const serviceDate = dateOffset(today, offset);
            if (weekdayForDate(serviceDate) !== slotWeekday) continue;
            await assertRunHasNoConflict(client, riderId, { serviceDate, zone: areaResult.rows[0].name, time: slotTime });
          }
        }
      }
      if (scope === 'departure') {
        await client.query(
          `INSERT INTO service_area_run_schedules (service_area_id, weekday, departure_time, rider_id, updated_at)
           VALUES ($1, $2, $3, $4, now())
           ON CONFLICT (service_area_id, weekday, departure_time) DO UPDATE
           SET rider_id = EXCLUDED.rider_id, updated_at = now()`,
          [serviceAreaId, weekday, toSqlTime(time), riderId]
        );
      } else {
        await client.query(
          `UPDATE service_area_run_schedules
           SET rider_id = $4, updated_at = now()
           WHERE service_area_id = $1 AND ($2::text = 'week' OR weekday = $3)`,
          [serviceAreaId, scope, weekday ?? 0, riderId]
        );
      }
      if (riderId) {
        await materializeScheduledRuns(client);
        await syncWeeklyRunAssignments(client);
      }
      else {
        for (const slot of slotsResult.rows) {
          await removeEmptyWeeklyRuns(client, areaResult.rows[0].name, Number(slot.weekday), toSqlTime(slot.departure_time));
        }
      }
      await client.query('COMMIT');
      return sendJson(res, 200, { ok: true, serviceAreaId, scope, weekday: scope === 'week' ? null : weekday, time, riderId, updatedDepartures: slotsResult.rows.length });
    } catch (error) {
      await client.query('ROLLBACK');
      throw mapDbError(error);
    } finally {
      client.release();
    }
  }

  if (method === 'DELETE' && pathname === '/api/service-area-run-schedules') {
    requireSameOrigin(req);
    await requireUser(req, ['admin']);
    const serviceAreaId = requiredText(url.searchParams.get('serviceAreaId'), 'Service area');
    const weekday = Number(url.searchParams.get('weekday'));
    assert(Number.isInteger(weekday) && weekday >= 0 && weekday <= 6, 'Choose a valid day of the week.');
    const time = departureFromInput(url.searchParams.get('time'));
    assert(time, 'Choose a valid departure time.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const area = await client.query('SELECT name FROM service_areas WHERE id = $1 FOR SHARE', [serviceAreaId]);
      if (!area.rowCount) throw new HttpError(404, 'service_area_not_found', 'Service area was not found.');
      const result = await client.query(
        'DELETE FROM service_area_run_schedules WHERE service_area_id = $1 AND weekday = $2 AND departure_time = $3',
        [serviceAreaId, weekday, toSqlTime(time)]
      );
      if (!result.rowCount) throw new HttpError(404, 'schedule_not_found', 'That weekly departure is no longer scheduled.');
      await removeEmptyWeeklyRuns(client, area.rows[0].name, weekday, toSqlTime(time));
      await client.query('COMMIT');
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      await client.query('ROLLBACK');
      throw mapDbError(error);
    } finally {
      client.release();
    }
  }

  if (method === 'POST' && pathname === '/api/run-schedules/date') {
    requireSameOrigin(req);
    await requireUser(req, ['admin']);
    const body = await readJson(req);
    const serviceDate = String(body.serviceDate || '');
    assert(dateStringIsValid(serviceDate) && serviceDate > localDateISO(), 'Choose a future service date.');
    const serviceAreaId = requiredText(body.serviceAreaId, 'Service area');
    const time = departureFromInput(body.time);
    assert(time, 'Choose a valid departure time.');
    const riderId = requiredText(body.riderId, 'Rider');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const area = await client.query('SELECT id, name FROM service_areas WHERE id = $1 AND active = true FOR SHARE', [serviceAreaId]);
      if (!area.rowCount) throw new HttpError(400, 'invalid_service_area', 'Choose an available delivery area.');
      const rider = await client.query('SELECT id FROM riders WHERE id = $1 AND active = true FOR UPDATE', [riderId]);
      if (!rider.rowCount) throw new HttpError(409, 'rider_unavailable', 'Choose an active rider.');
      const runId = `${serviceDate}::${area.rows[0].name}::${time}`;
      const run = { serviceDate, zone: area.rows[0].name, time, durationMinutes: runDurationMinutes };
      await assertRunHasNoConflict(client, riderId, run);
      await assertNoRecurringScheduleConflict(client, riderId, run, serviceAreaId);
      const saved = await client.query(
        `INSERT INTO runs
           (id, service_date, zone, departure_time, rider_id, rider_assignment_source, status, duration_minutes)
         VALUES ($1, $2, $3, $4, $5, 'date', 'Assigned', $6)
         ON CONFLICT (service_date, zone, departure_time) DO UPDATE
           SET rider_id = EXCLUDED.rider_id,
               rider_assignment_source = 'date',
               status = 'Assigned',
               duration_minutes = EXCLUDED.duration_minutes
         WHERE runs.status IN ('Open', 'Assigned')
         RETURNING id`,
        [runId, serviceDate, area.rows[0].name, toSqlTime(time), riderId, runDurationMinutes]
      );
      if (!saved.rowCount) throw new HttpError(409, 'run_already_started', 'An active or completed run cannot be rescheduled.');
      const deliveries = await client.query(
        `SELECT tracking_id, payment_status, payer FROM deliveries WHERE run_id = $1 AND status <> 'Cancelled' FOR UPDATE`,
        [saved.rows[0].id]
      );
      await client.query(
        `UPDATE deliveries SET rider_id = $2,
           status = CASE
             WHEN (payment_status = 'Paid' OR payer = 'recipient') AND status IN ('Scheduled', 'Awaiting pickup', 'At dispatch hub')
               THEN 'Rider assigned'
             ELSE status
           END
         WHERE run_id = $1 AND status <> 'Cancelled'`,
        [saved.rows[0].id, riderId]
      );
      await client.query('COMMIT');
      const paidCount = deliveries.rows.filter(order => order.payment_status === 'Paid' || order.payer === 'recipient').length;
      return sendJson(res, 200, {
        ok: true,
        runId: saved.rows[0].id,
        riderId,
        assignedCount: deliveries.rowCount,
        pendingPaymentCount: deliveries.rowCount - paidCount
      });
    } catch (error) {
      await client.query('ROLLBACK');
      throw mapDbError(error);
    } finally {
      client.release();
    }
  }

  const subscriptionPlanMatch = /^\/api\/subscription-plans\/(50|100|200)$/.exec(pathname);
  if (method === 'POST' && pathname === '/api/admin/subscriptions') {
    requireSameOrigin(req);
    const admin = await requireUser(req, ['admin']);
    const body = await readJson(req);
    const storeId = requiredText(body.storeId, 'Business customer', 120);
    const rideCount = Number(body.rideCount);
    assert([50, 100, 200].includes(rideCount), 'Choose a valid subscription plan.');
    const reason = requiredText(body.reason, 'Assignment reason', 180);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const store = await client.query('SELECT id FROM stores WHERE id = $1 FOR UPDATE', [storeId]);
      if (!store.rowCount) throw new HttpError(404, 'store_not_found', 'Business customer was not found.');
      const active = await client.query(
        'SELECT id FROM store_ride_subscriptions WHERE store_id = $1 AND expires_at > now() AND rides_remaining > 0 FOR UPDATE',
        [storeId]
      );
      if (active.rowCount) throw new HttpError(409, 'active_subscription_exists', 'This business already has an active subscription. Use ride credits for an extra balance, or wait until the current plan is used or expires.');
      const id = crypto.randomUUID();
      await client.query(
        `INSERT INTO store_ride_subscriptions
           (id, store_id, ride_count, rides_remaining, amount_paid, payment_reference, source, assigned_by, assignment_reason, expires_at)
         VALUES ($1, $2, $3, $3, 0, $4, 'admin', $5, $6, now() + interval '30 days')`,
        [id, storeId, rideCount, `waka-admin-${id}`, admin.id, reason]
      );
      await client.query('COMMIT');
      return sendJson(res, 201, { id, storeId, rideCount, source: 'admin' });
    } catch (error) {
      await client.query('ROLLBACK');
      throw mapDbError(error);
    } finally {
      client.release();
    }
  }

  if (method === 'PATCH' && subscriptionPlanMatch) {
    requireSameOrigin(req);
    await requireUser(req, ['admin']);
    const body = await readJson(req);
    const price = Number(body.price);
    assert(Number.isInteger(price) && price > 0 && price <= 100000000, 'Enter a valid plan price in naira.');
    const result = await pool.query(
      'UPDATE subscription_plans SET price = $2, updated_at = now() WHERE ride_count = $1 RETURNING ride_count, price, active',
      [Number(subscriptionPlanMatch[1]), price]
    );
    return sendJson(res, 200, { plan: mapRidePlan(result.rows[0]) });
  }

  const serviceAreaMatch = /^\/api\/service-areas\/([0-9a-f-]+)$/i.exec(pathname);
  if (method === 'PATCH' && serviceAreaMatch) {
    requireSameOrigin(req);
    await requireUser(req, ['admin']);
    const body = await readJson(req);
    const values = [serviceAreaMatch[1]];
    const fields = [];
    const add = (column, value) => {
      values.push(value);
      fields.push(`${column} = $${values.length}`);
    };
    if (body.name !== undefined) {
      const name = requiredText(body.name, 'Service area name', 80);
      assert(name.length >= 2, 'Service area name must contain at least 2 characters.');
      add('name', name);
    }
    if (body.active !== undefined) {
      assert(typeof body.active === 'boolean', 'Service area availability must be true or false.');
      add('active', body.active);
    }
    for (const [field, column, label] of [['feeSmall', 'fee_small', 'Small parcel fee'], ['feeMedium', 'fee_medium', 'Medium parcel fee'], ['feeLarge', 'fee_large', 'Large parcel fee']]) {
      if (body[field] === undefined) continue;
      const amount = Number(body[field]);
      assert(Number.isInteger(amount) && amount >= 1200 && amount <= 10000000, `${label} must be at least ₦1,200.`);
      add(column, amount);
    }
    assert(fields.length > 0, 'Provide a service area name or availability to update.');
    fields.push('updated_at = now()');
    try {
      const result = await pool.query(
        `UPDATE service_areas SET ${fields.join(', ')} WHERE id = $1 RETURNING *`,
        values
      );
      if (!result.rowCount) throw new HttpError(404, 'service_area_not_found', 'Service area was not found.');
      return sendJson(res, 200, { serviceArea: mapServiceArea(result.rows[0]) });
    } catch (error) {
      throw mapDbError(error);
    }
  }

  if (method === 'POST' && pathname === '/api/stores') {
    requireSameOrigin(req);
    const user = await requireUser(req, ['admin']);
    const body = await readJson(req);
    const name = requiredText(body.name, 'Business name', 120);
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const rawWhatsAppPhone = String(body.whatsappPhone || '').trim();
    const whatsappPhone = normalizeWhatsAppPhone(rawWhatsAppPhone);
    assert(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), 'Enter a valid business account email.');
    assert(password.length >= 12, 'Temporary password must contain at least 12 characters.');
    assert(!rawWhatsAppPhone || (whatsappPhone.length >= 10 && whatsappPhone.length <= 15), 'Enter a valid WhatsApp number with country code.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const id = crypto.randomUUID();
      const color = ['green', 'purple', 'orange', 'blue', 'pink'][Math.floor(Math.random() * 5)];
      const short = initials(name).slice(0, 3) || 'BC';
      const store = await client.query(
        'INSERT INTO stores (id, name, short, color, whatsapp_phone) VALUES ($1, $2, $3, $4, $5) RETURNING *',
        [id, name, short, color, whatsappPhone]
      );
      await client.query(
        'INSERT INTO users (id, email, password_hash, role, store_id, full_name) VALUES ($1, $2, $3, $4, $5, $6)',
        [crypto.randomUUID(), email, await hashPassword(password), 'customer', id, name]
      );
      await client.query('COMMIT');
      return sendJson(res, 201, { store: mapStore(store.rows[0]) });
    } catch (error) {
      await client.query('ROLLBACK');
      throw mapDbError(error);
    } finally {
      client.release();
    }
  }

  const rideCreditMatch = /^\/api\/stores\/([^/]+)\/ride-credits$/.exec(pathname);
  if (method === 'POST' && rideCreditMatch) {
    requireSameOrigin(req);
    const admin = await requireUser(req, ['admin']);
    const storeId = decodeURIComponent(rideCreditMatch[1]);
    const body = await readJson(req);
    const amount = Number(body.amount);
    const reason = requiredText(body.reason, 'Reason', 180);
    assert(Number.isInteger(amount) && amount !== 0 && Math.abs(amount) <= 10000, 'Enter a whole-number credit change between -10,000 and 10,000, excluding zero.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const store = await client.query('SELECT id FROM stores WHERE id = $1 FOR UPDATE', [storeId]);
      if (!store.rowCount) throw new HttpError(404, 'store_not_found', 'Business customer was not found.');
      await client.query('INSERT INTO store_ride_credit_accounts (store_id) VALUES ($1) ON CONFLICT (store_id) DO NOTHING', [storeId]);
      const account = await client.query('SELECT balance FROM store_ride_credit_accounts WHERE store_id = $1 FOR UPDATE', [storeId]);
      const nextBalance = Number(account.rows[0].balance) + amount;
      if (nextBalance < 0) throw new HttpError(409, 'insufficient_ride_credits', 'This business does not have enough ride credits to remove that amount.');
      await client.query('UPDATE store_ride_credit_accounts SET balance = $2, updated_at = now() WHERE store_id = $1', [storeId, nextBalance]);
      await client.query(
        'INSERT INTO store_ride_credit_events (id, store_id, amount, reason, created_by) VALUES ($1, $2, $3, $4, $5)',
        [crypto.randomUUID(), storeId, amount, reason, admin.id]
      );
      await client.query('COMMIT');
      return sendJson(res, 200, { storeId, rideCredits: nextBalance });
    } catch (error) {
      await client.query('ROLLBACK');
      throw mapDbError(error);
    } finally {
      client.release();
    }
  }

  const storeMatch = pathname.match(/^\/api\/stores\/([^/]+)$/);
  if (method === 'PATCH' && pathname === '/api/customer/profile') {
    requireSameOrigin(req);
    const user = await requireUser(req, ['customer']);
    const body = await readJson(req);
    const businessName = requiredText(body.businessName, 'Business name', 120);
    assert(businessName.length >= 2, 'Business name must contain at least 2 characters.');
    const rawPhone = String(body.whatsappPhone || '').trim();
    const whatsappPhone = normalizeWhatsAppPhone(rawPhone);
    assert(!rawPhone || (whatsappPhone.length >= 10 && whatsappPhone.length <= 15), 'Enter a valid phone number with country code.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const storeResult = await client.query(
        'UPDATE stores SET name = $2, short = $3, whatsapp_phone = $4 WHERE id = $1 RETURNING *',
        [user.store_id, businessName, initials(businessName).slice(0, 3) || 'BC', whatsappPhone]
      );
      if (!storeResult.rowCount) throw new HttpError(404, 'business_not_found', 'Your business profile could not be found.');
      await client.query('UPDATE users SET full_name = $2 WHERE id = $1', [user.id, businessName]);
      await client.query('COMMIT');
      return sendJson(res, 200, { store: mapStore(storeResult.rows[0]), name: businessName });
    } catch (error) {
      await client.query('ROLLBACK');
      throw mapDbError(error);
    } finally {
      client.release();
    }
  }

  if (method === 'PATCH' && storeMatch) {
    requireSameOrigin(req);
    await requireUser(req, ['admin']);
    const body = await readJson(req);
    assert(body.whatsappPhone !== undefined, 'Provide a WhatsApp number, or an empty value to unlink it.');
    const rawPhone = String(body.whatsappPhone || '').trim();
    const whatsappPhone = normalizeWhatsAppPhone(rawPhone);
    assert(!rawPhone || (whatsappPhone.length >= 10 && whatsappPhone.length <= 15), 'Enter a valid WhatsApp number with country code.');
    try {
      const result = await pool.query('UPDATE stores SET whatsapp_phone = $2 WHERE id = $1 RETURNING *', [decodeURIComponent(storeMatch[1]), whatsappPhone]);
      if (!result.rowCount) throw new HttpError(404, 'store_not_found', 'Business customer was not found.');
      return sendJson(res, 200, { store: mapStore(result.rows[0]) });
    } catch (error) {
      throw mapDbError(error);
    }
  }

  if (method === 'POST' && pathname === '/api/riders') {
    requireSameOrigin(req);
    await requireUser(req, ['admin']);
    const body = await readJson(req);
    const name = requiredText(body.name, 'Rider name', 120);
    const phone = requiredText(body.phone, 'Rider phone', 32);
    assert(validPhone(phone), 'Enter a valid rider phone number.');
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    assert(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), 'Enter a valid rider account email.');
    assert(password.length >= 12, 'Temporary password must contain at least 12 characters.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const userId = crypto.randomUUID();
      const riderId = crypto.randomUUID();
      await client.query(
        'INSERT INTO users (id, email, password_hash, role, full_name) VALUES ($1, $2, $3, $4, $5)',
        [userId, email, await hashPassword(password), 'rider', name]
      );
      const result = await client.query(
        `INSERT INTO riders (id, user_id, name, initials, phone, bike_registration)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [riderId, userId, name, initials(name), phone, String(body.bikeRegistration || '').trim().toUpperCase()]
      );
      await client.query('COMMIT');
      return sendJson(res, 201, { rider: mapRider(result.rows[0]), email });
    } catch (error) {
      await client.query('ROLLBACK');
      throw mapDbError(error);
    } finally {
      client.release();
    }
  }

  const riderMatch = /^\/api\/riders\/([0-9a-f-]+)$/.exec(pathname);
  if (method === 'PATCH' && riderMatch) {
    requireSameOrigin(req);
    await requireUser(req, ['admin']);
    const body = await readJson(req);
    const fields = [];
    const values = [riderMatch[1]];
    let updatedName;
    const add = (column, value) => {
      values.push(value);
      fields.push(`${column} = $${values.length}`);
    };
    if (body.name !== undefined) {
      updatedName = requiredText(body.name, 'Rider name', 120);
      add('name', updatedName);
      add('initials', initials(updatedName));
    }
    if (body.phone !== undefined) {
      const phone = requiredText(body.phone, 'Rider phone', 32);
      assert(validPhone(phone), 'Enter a valid rider phone number.');
      add('phone', phone);
    }
    if (body.bikeRegistration !== undefined) add('bike_registration', String(body.bikeRegistration).trim().toUpperCase());
    if (body.active !== undefined) {
      assert(typeof body.active === 'boolean', 'Rider availability must be true or false.');
      add('active', body.active);
    }
    assert(fields.length > 0, 'Provide at least one rider field to update.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(`UPDATE riders SET ${fields.join(', ')} WHERE id = $1 RETURNING *`, values);
      if (!result.rowCount) throw new HttpError(404, 'rider_not_found', 'Rider was not found.');
      if (updatedName) {
        await client.query('UPDATE users SET full_name = $2 WHERE id = $1', [result.rows[0].user_id, updatedName]);
      }
      await client.query('COMMIT');
      return sendJson(res, 200, { rider: mapRider(result.rows[0]) });
    } catch (error) {
      await client.query('ROLLBACK');
      throw mapDbError(error);
    } finally {
      client.release();
    }
  }

  if (method === 'POST' && pathname === '/api/quote') {
    requireSameOrigin(req);
    await requireUser(req, ['admin', 'customer']);
    const body = await readJson(req);
    const serviceDate = String(body.serviceDate || '');
    assert(dateStringIsValid(serviceDate), 'Choose a valid service date.');
    assert(serviceDate >= localDateISO(), 'Service date cannot be in the past.');
    const zone = String(body.zone || '');
    const serviceArea = await pool.query('SELECT id, fee_small, fee_medium, fee_large FROM service_areas WHERE name = $1 AND active = true', [zone]);
    assert(serviceArea.rowCount, 'Choose an available delivery area.');
    const time = String(body.time || '');
    assert(departureMinutes(time) >= 0, 'Choose a valid departure time.');
    const timeSql = toSqlTime(time);
    const departure = await pool.query(
      `SELECT 1
       WHERE EXISTS (
         SELECT 1 FROM service_area_run_schedules
         WHERE service_area_id = $1 AND weekday = $2 AND departure_time = $3
       ) OR EXISTS (
         SELECT 1 FROM runs
         WHERE service_date = $4 AND zone = $5 AND departure_time = $3
           AND rider_assignment_source = 'date'
       )`,
      [serviceArea.rows[0].id, weekdayForDate(serviceDate), timeSql, serviceDate, zone]
    );
    assert(departure.rowCount, 'No departure is scheduled for this area and date.');
    const size = String(body.size || '');
    assert(SIZES.includes(size), 'Choose a supported parcel size.');
    const result = await pool.query(
      `SELECT count(d.tracking_id)::int AS count
       FROM runs r LEFT JOIN deliveries d ON d.run_id = r.id AND d.status <> 'Cancelled'
       WHERE r.service_date = $1 AND r.zone = $2 AND r.departure_time = $3`,
      [serviceDate, zone, toSqlTime(time)]
    );
    return sendJson(res, 200, {
      fee: deliveryFee(size, result.rows[0].count, { Small: serviceArea.rows[0].fee_small, Medium: serviceArea.rows[0].fee_medium, Large: serviceArea.rows[0].fee_large }),
      existingParcels: result.rows[0].count
    });
  }

  if (method === 'POST' && pathname === '/api/orders') {
    requireSameOrigin(req);
    const user = await requireUser(req, ['admin', 'customer']);
    const body = await readJson(req);
    const storeId = user.role === 'customer' ? user.store_id : requiredText(body.storeId, 'Business customer', 100);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const order = await createOrderForStore(client, storeId, body, 'app');
      if (user.role === 'customer' && body.payer === 'subscription') {
        const creditAccount = await client.query('SELECT balance FROM store_ride_credit_accounts WHERE store_id = $1 FOR UPDATE', [user.store_id]);
        const creditBalance = Number(creditAccount.rows[0]?.balance || 0);
        const activePlan = creditBalance ? { rowCount: 0, rows: [] } : await client.query(
          `SELECT id FROM store_ride_subscriptions
           WHERE store_id = $1 AND expires_at > now() AND rides_remaining > 0
           ORDER BY expires_at DESC LIMIT 1 FOR UPDATE`, [user.store_id]
        );
        if (!creditBalance && !activePlan.rowCount) throw new HttpError(409, 'ride_plan_empty', 'There are no ride credits left. Choose Pay now or let the client pay.');
        if (creditBalance) {
          await client.query('UPDATE store_ride_credit_accounts SET balance = balance - 1, updated_at = now() WHERE store_id = $1', [user.store_id]);
          await client.query(
            'INSERT INTO store_ride_credit_events (id, store_id, amount, reason, created_by) VALUES ($1, $2, -1, $3, $4)',
            [crypto.randomUUID(), user.store_id, `Booking ${order.id}`, user.id]
          );
          await client.query(
            `UPDATE deliveries d SET payer = 'business', payment_status = 'Paid', subscription_id = NULL, ride_credit_used = true,
               status = CASE WHEN d.status IN ('Scheduled', 'Awaiting pickup')
                                  AND EXISTS (SELECT 1 FROM runs r WHERE r.id = d.run_id AND r.rider_id IS NOT NULL)
                             THEN 'Rider assigned' ELSE d.status END
             WHERE d.tracking_id = $1`, [order.id]
          );
          order.payer = 'business';
          order.paymentStatus = 'Paid';
          order.rideCreditUsed = true;
        } else {
          const planId = activePlan.rows[0].id;
          await client.query('UPDATE store_ride_subscriptions SET rides_remaining = rides_remaining - 1 WHERE id = $1', [planId]);
          await client.query(
            `UPDATE deliveries d SET payer = 'business', payment_status = 'Paid', subscription_id = $2,
               status = CASE WHEN d.status IN ('Scheduled', 'Awaiting pickup')
                                  AND EXISTS (SELECT 1 FROM runs r WHERE r.id = d.run_id AND r.rider_id IS NOT NULL)
                             THEN 'Rider assigned' ELSE d.status END
             WHERE d.tracking_id = $1`, [order.id, planId]
          );
          order.payer = 'business';
          order.paymentStatus = 'Paid';
          order.subscriptionId = planId;
        }
      }
      await client.query('COMMIT');
      return sendJson(res, 201, { order });
    } catch (error) {
      await client.query('ROLLBACK');
      throw mapDbError(error);
    } finally {
      client.release();
    }
  }

  const pinMatch = /^\/api\/orders\/([^/]+)\/pin$/.exec(pathname);
  if (method === 'POST' && pinMatch) {
    requireSameOrigin(req);
    const user = await requireUser(req, ['admin', 'rider']);
    const trackingId = decodeURIComponent(pinMatch[1]);
    if (user.role === 'rider') {
      const owned = await pool.query(
        `SELECT 1 FROM deliveries d JOIN runs r ON r.id = d.run_id
         JOIN riders rider ON rider.id = COALESCE(r.rider_id, d.rider_id)
         WHERE d.tracking_id = $1 AND rider.user_id = $2`,
        [trackingId, user.id]
      );
      if (!owned.rowCount) throw new HttpError(403, 'forbidden', 'This parcel is not assigned to your rider account.');
    }
    await sendDeliveryPin(trackingId);
    return sendJson(res, 200, { sent: true });
  }

  const orderStatusMatch = /^\/api\/orders\/([^/]+)\/status$/.exec(pathname);
  const closeOrderMatch = /^\/api\/orders\/([^/]+)\/close$/.exec(pathname);
  if (method === 'POST' && closeOrderMatch) {
    requireSameOrigin(req);
    const user = await requireUser(req, ['admin', 'customer']);
    const body = await readJson(req);
    const reason = requiredText(body.reason || (user.role === 'admin' ? 'Closed by dispatch admin.' : 'Cancelled by business customer.'), 'Close reason', 180);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const values = [decodeURIComponent(closeOrderMatch[1])];
      const customerFilter = user.role === 'customer' ? (values.push(user.store_id), 'AND delivery.store_id = $2') : '';
      const found = await client.query(
        `SELECT delivery.status, delivery.payment_status, delivery.payer, delivery.run_id
         FROM deliveries delivery WHERE delivery.tracking_id = $1 ${customerFilter} FOR UPDATE`, values
      );
      const order = found.rows[0];
      if (!order) throw new HttpError(404, 'order_not_found', 'Parcel was not found.');
      if (['Cancelled', 'Delivered', 'Picked up', 'In transit'].includes(order.status)) {
        throw new HttpError(409, 'order_cannot_close', 'This parcel is already closed or has entered delivery.');
      }
      if (user.role === 'customer' && order.status !== 'Scheduled' && order.status !== 'Awaiting pickup' && order.status !== 'Awaiting hub drop-off') {
        throw new HttpError(409, 'order_cannot_close', 'Contact dispatch to close a parcel already at the hub or assigned to a rider.');
      }
      await client.query(
        `UPDATE deliveries SET status = 'Cancelled', closed_at = now(), close_reason = $2
         WHERE tracking_id = $1`, [values[0], reason]
      );
      const remaining = await client.query("SELECT count(*)::int AS count FROM deliveries WHERE run_id = $1 AND status <> 'Cancelled'", [order.run_id]);
      if (Number(remaining.rows[0].count) === 0) {
        await client.query("UPDATE runs SET rider_id = NULL, status = 'Open', rider_assignment_source = 'manual' WHERE id = $1 AND status IN ('Open', 'Assigned')", [order.run_id]);
      }
      await client.query('COMMIT');
      return sendJson(res, 200, { closed: true, trackingId: values[0] });
    } catch (error) {
      await client.query('ROLLBACK');
      throw mapDbError(error);
    } finally {
      client.release();
    }
  }

  if (method === 'PATCH' && orderStatusMatch) {
    requireSameOrigin(req);
    const user = await requireUser(req, ['admin', 'rider']);
    const body = await readJson(req);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query(
        `SELECT d.*, r.service_date, r.zone, r.departure_time, r.id AS parent_run_id,
                assigned_rider.user_id AS rider_user_id
         FROM deliveries d JOIN runs r ON r.id = d.run_id
         LEFT JOIN riders assigned_rider ON assigned_rider.id = COALESCE(r.rider_id, d.rider_id)
         WHERE d.tracking_id = $1 FOR UPDATE OF d`,
        [decodeURIComponent(orderStatusMatch[1])]
      );
      const order = found.rows[0];
      if (!order) throw new HttpError(404, 'order_not_found', 'Parcel was not found.');
      if (user.role === 'rider' && order.rider_user_id !== user.id) throw new HttpError(403, 'forbidden', 'This parcel is not assigned to your rider account.');
      const next = String(body.status || '');
      const transitions = {
        'Awaiting hub drop-off': ['At dispatch hub'],
        'Rider assigned': ['Picked up'],
        'Picked up': ['In transit'],
        'In transit': ['Delivered']
      };
      if (!(transitions[order.status] || []).includes(next)) {
        throw new HttpError(409, 'invalid_transition', `Cannot move a parcel from ${order.status} to ${next}.`);
      }
      if (next !== 'At dispatch hub' && order.payment_status !== 'Paid' && order.payer !== 'recipient') {
        throw new HttpError(409, 'payment_required', 'A verified payment is required before dispatch.');
      }
      if (order.payer === 'recipient' && next === 'Delivered' && body.recipientPaymentCollected !== true) {
        throw new HttpError(409, 'recipient_payment_required', 'Confirm the recipient paid the delivery fee before marking this parcel delivered.');
      }
      if (body.recipientPaymentCollected === true && (order.payer !== 'recipient' || next !== 'Delivered')) {
        throw new HttpError(400, 'invalid_payment_collection', 'Recipient payment can only be recorded when marking a recipient-paid parcel delivered.');
      }
      if (next === 'Delivered') {
        const reason = String(body.overrideReason || '').trim().slice(0, 240);
        if (user.role === 'admin' && reason) {
          await client.query('UPDATE deliveries SET pin_override_reason = $2, pin_override_by = $3 WHERE tracking_id = $1',
            [order.tracking_id, reason, user.id]);
        } else {
          if (order.pin_attempts >= MAX_ATTEMPTS) throw new HttpError(423, 'pin_locked', 'Too many wrong PINs. Call dispatch.');
          if (!/^\d{4}$/.test(String(body.pin || ''))) throw new HttpError(400, 'pin_required', 'Enter the recipient’s 4-digit PIN.');
          if (!pinMatches(process.env.DELIVERY_PIN_SECRET, order.tracking_id, body.pin)) {
            await client.query('UPDATE deliveries SET pin_attempts = pin_attempts + 1 WHERE tracking_id = $1', [order.tracking_id]);
            await client.query('COMMIT'); // keep the failed attempt
            return sendJson(res, 400, { error: { code: 'wrong_pin', message: `Wrong PIN. ${MAX_ATTEMPTS - order.pin_attempts - 1} tries left.` } });
          }
          await client.query('UPDATE deliveries SET pin_verified_at = now() WHERE tracking_id = $1', [order.tracking_id]);
        }
      }
      const updated = await client.query(
        `UPDATE deliveries
         SET status = $2,
             recipient_payment_collected = recipient_payment_collected OR $3::boolean
         WHERE tracking_id = $1 RETURNING *`,
        [order.tracking_id, next, body.recipientPaymentCollected === true]
      );
      const runOrders = await client.query('SELECT status FROM deliveries WHERE run_id = $1', [order.parent_run_id]);
      const runStatus = runOrders.rows.length && runOrders.rows.every(row => row.status === 'Delivered')
        ? 'Completed'
        : runOrders.rows.some(row => ['Picked up', 'In transit'].includes(row.status)) || ['Picked up', 'In transit'].includes(next)
          ? 'In progress'
          : 'Assigned';
      await client.query('UPDATE runs SET status = $2 WHERE id = $1', [order.parent_run_id, runStatus]);
      if (runStatus === 'Completed') {
        await client.query('DELETE FROM rider_locations WHERE run_id = $1', [order.parent_run_id]);
      }
      await client.query('COMMIT');
      if (next === 'In transit') {
        sendDeliveryPin(order.tracking_id).catch(error => console.error('PIN send failed:', error.message));
      }
      const joined = await pool.query(
        `SELECT d.*, COALESCE(r.rider_id, d.rider_id) AS assigned_rider_id,
                r.service_date, r.zone, r.departure_time, rider.name AS rider_name, rider.location AS rider_location
         FROM deliveries d JOIN runs r ON r.id = d.run_id
         LEFT JOIN riders rider ON rider.id = COALESCE(r.rider_id, d.rider_id) WHERE d.tracking_id = $1`,
        [order.tracking_id]
      );
      return sendJson(res, 200, { order: mapOrder({ ...updated.rows[0], ...joined.rows[0] }) });
    } catch (error) {
      await client.query('ROLLBACK');
      throw mapDbError(error);
    } finally {
      client.release();
    }
  }

  const assignMatch = /^\/api\/runs\/(.+)\/assign$/.exec(pathname);
  if (method === 'POST' && assignMatch) {
    requireSameOrigin(req);
    await requireUser(req, ['admin']);
    const runId = decodeURIComponent(assignMatch[1]);
    const body = await readJson(req);
    const riderId = requiredText(body.riderId, 'Rider');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const runResult = await client.query('SELECT * FROM runs WHERE id = $1 FOR UPDATE', [runId]);
      const run = runResult.rows[0];
      if (!run) throw new HttpError(404, 'run_not_found', 'Run was not found.');
      if (run.status === 'In progress' || run.status === 'Completed') {
        throw new HttpError(409, 'run_already_started', 'An active or completed run cannot be reassigned.');
      }
      const riderResult = await client.query('SELECT * FROM riders WHERE id = $1 FOR UPDATE', [riderId]);
      const rider = riderResult.rows[0];
      if (!rider || !rider.active) throw new HttpError(409, 'rider_unavailable', 'Choose an active rider.');
      const overlap = await client.query(
        `SELECT id, service_date, zone, departure_time FROM runs
         WHERE rider_id = $1 AND id <> $2 AND status <> 'Completed'
           AND ($3::date + $4::time) < (service_date::timestamp + departure_time + make_interval(mins => duration_minutes + $5))
           AND (service_date::timestamp + departure_time) < ($3::date + $4::time + make_interval(mins => $6 + $5))
         LIMIT 1`,
        [riderId, runId, dateValue(run.service_date), run.departure_time, turnaroundMinutes, run.duration_minutes]
      );
      if (overlap.rowCount) {
        const conflict = overlap.rows[0];
        throw new HttpError(409, 'rider_schedule_conflict', `Rider is already assigned to ${conflict.zone} at ${toDisplayTime(conflict.departure_time)} on ${dateValue(conflict.service_date)}.`);
      }
      const eligible = await client.query(
        `SELECT tracking_id, payment_status, payer FROM deliveries
         WHERE run_id = $1
         FOR UPDATE`,
        [runId]
      );
      if (!eligible.rowCount) throw new HttpError(409, 'no_assignable_orders', 'This run has no parcels ready for rider assignment.');
      const paidCount = eligible.rows.filter(order => order.payment_status === 'Paid' || order.payer === 'recipient').length;
      const pendingPaymentCount = eligible.rowCount - paidCount;
      await client.query("UPDATE runs SET rider_id = $2, rider_assignment_source = 'manual', status = 'Assigned' WHERE id = $1", [runId, riderId]);
      await client.query(
        `UPDATE deliveries
         SET rider_id = $2,
             status = CASE
               WHEN (payment_status = 'Paid' OR payer = 'recipient') AND status IN ('Scheduled', 'Awaiting pickup', 'At dispatch hub')
                 THEN 'Rider assigned'
               ELSE status
             END
         WHERE run_id = $1`,
        [runId, riderId]
      );
      await client.query('COMMIT');
      return sendJson(res, 200, { ok: true, runId, riderId, assignedCount: eligible.rowCount, pendingPaymentCount });
    } catch (error) {
      await client.query('ROLLBACK');
      throw mapDbError(error);
    } finally {
      client.release();
    }
  }

  throw new HttpError(404, 'not_found', 'API endpoint was not found.');
}

function serveStatic(req, res, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400);
    return res.end('Invalid URL');
  }
  const target = path.resolve(root, `.${decoded === '/' ? '/index.html' : decoded}`);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(target, (error, contents) => {
    if (error) {
      res.writeHead(error.code === 'ENOENT' ? 404 : 500);
      return res.end(error.code === 'ENOENT' ? 'Not found' : 'Unable to read file');
    }
    res.writeHead(200, {
      'Content-Type': mimeTypes[path.extname(target)] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://unpkg.com https://accounts.google.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https://unpkg.com https://*.tile.openstreetmap.org https://accounts.google.com; script-src 'self' https://unpkg.com https://accounts.google.com; connect-src 'self' https://accounts.google.com https://oauth2.googleapis.com; frame-src https://accounts.google.com; base-uri 'self'; frame-ancestors 'none'"
    });
    res.end(contents);
  });
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    serveStatic(req, res, url.pathname);
  } catch (error) {
    if (res.headersSent) {
      res.destroy(error);
      return;
    }
    if (!(error instanceof HttpError)) {
      console.error('Request failed:', error);
    }
    const mapped = error instanceof HttpError ? error : mapDbError(error);
    sendJson(res, mapped.status || 500, {
      error: {
        code: mapped.code || 'internal_error',
        message: mapped.status ? mapped.message : 'An unexpected server error occurred.'
      }
    });
  }
});

server.listen(port, host, () => {
  console.log(`Waka Express is running at http://${host}:${port}`);
});

async function shutdown() {
  server.close();
  await pool.end();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
