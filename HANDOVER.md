# Waka Express — Agent Handover

## Current state

- Workspace: `C:\Users\ADEKUNLE FASHANU\Documents\Waka-Express`
- Local app: `http://127.0.0.1:4173`
- Stack: Node.js server, vanilla JavaScript/CSS/HTML client, PostgreSQL database.
- The app is currently accessible and the admin session was used to verify the latest dispatch changes.
- The QA run and its two parcels created for the latest browser test were deleted afterward. Existing business/rider records were not cleaned up or changed.
- Do not put admin passwords, session tokens, or production secrets in this file. The README contains local setup instructions and example development values; treat them as development-only.

## Product and user intent

Waka Express is a last-mile logistics app for grouping Lagos parcel deliveries into scheduled runs. The admin requirement repeatedly emphasized by the user is that assigning a rider to a route/run must assign **all parcels on that run**, not just one parcel, and that the assigned rider must see those parcels.

The user selected Leaflet/OpenStreetMap, admin-only visibility of rider locations, and foreground-only location sharing. They asked about an Android APK, but earlier Capacitor/Android work was undone; confirm before reintroducing that setup.

Working preferences observed in this project:

- The user values complete product-flow testing, not only code or UI changes.
- Keep future work focused and avoid unnecessary searches or repeated tests; the user flagged that credits are at 90%.
- Use “rider” in the product/code context, although the user may say “driver.”

## Work completed

### Operations and rider assignment

- Added rider visibility to admin delivery views.
- Added rider assignment directly from Service Deliveries.
- Assignment is run-wide: selecting a rider on any delivery assigns that rider to every delivery grouped in the same date/zone/departure run.
- Rider state loading includes deliveries assigned through the run, not only deliveries with an individual rider field.
- Payment-pending deliveries can be pre-assigned and shown to the rider. Dispatch/status progression remains payment-gated, and the rider UI explains that updates are locked until payment is verified.
- The server checks rider schedule overlap and applies run-duration/turnaround constraints.

### Service-area schedules and future assignments

- Admins can configure weekly departure times and default riders by service area, weekday, and time. Existing 11:00 AM, 2:00 PM, and 5:00 PM departures are seeded for every weekday.
- Assigned weekly runs are materialized for the next 30 days, including runs with no parcels. One-off date assignments override a weekly default for that area/date/time and apply to all parcels on the run.
- Booking and quote departure options use the selected area's weekday schedule plus date-specific departures. The server rejects unscheduled area/date/time combinations.
- Admins see upcoming assignments under Service Areas; riders receive their empty future runs in rider state and the rider workspace.
- The weekly schedule editor's submit handler must use the submitted form (`event.target`), not the parent list container (`event.currentTarget`).

### Maps and live rider location

- Added a Leaflet/OpenStreetMap map to the admin overview.
- Added opt-in, foreground-only rider location sharing and rider stop/map links.
- Location reads are admin-only; riders can manage only their own location. Stale locations expire, and location sharing is cleaned up when runs complete.
- This is browser geolocation; HTTPS is needed outside localhost. It is not a background-tracking implementation.

### Backend and product foundation

- Added PostgreSQL persistence for users, stores, riders, service areas, runs, deliveries, sessions, and rider locations.
- Added role-scoped workspaces and authenticated API behavior.
- Booking fees are calculated server-side; payment integration is not implemented. New parcels remain pending until a future payment integration verifies payment.
- The project README covers local setup, API behavior, assignment rules, and location privacy.

## Important files

- `server.js` — API, authorization, run assignment, rider state, delivery status/payment rules, location endpoints.
- `app.js` — admin delivery and run views, weekly/date schedule editors, rider workspace, assignment actions, map and location-sharing client behavior.
- `index.html` — app shell, navigation, delivery tables, map and rider controls.
- `styles.css` — responsive UI styling.
- `db/schema.sql` — PostgreSQL schema, weekly schedule defaults, and assignment-source tracking.
- `lib/dispatch.js` — dispatch, custom departure-time, and rider-schedule helpers.
- `lib/location.js` — location payload validation.
- `test/dispatch.test.js` — dispatch helper tests.
- `README.md` — project setup and user-facing behavior.

## Verification completed

- `node --check server.js`, `node --check app.js`, and `node --check lib/dispatch.js` passed.
- `npm test` passed: 5 tests, 0 failures.
- Applied the PostgreSQL schema migration successfully and restarted the local app; `/api/health` returned `{"status":"ok","database":"connected"}`.
- Earlier browser testing confirmed that an assigned rider sees both parcels on the assigned run, including payment-pending notices and no dispatch actions.
- Latest admin browser test used isolated QA parcels in a unique run, selected a rider from Service Deliveries, and confirmed both parcels displayed the same rider. The UI reported that both parcels still needed payment.
- Service-area scheduling was exercised in the admin UI: a custom weekly time and rider saved, a one-off future run appeared in Upcoming assigned runs, and booking departure options included both schedule types.
- A temporary QA rider's authenticated `/api/state` included five empty weekly runs and one empty date-specific run, confirming future runs are delivered to rider state.
- All temporary QA rider, service area, schedule, and run records were removed. No real parcel assignment was part of these tests.
- The browser surfaced and helped fix a weekly schedule form submission bug before the final test pass.

## Follow-ups and cautions

- Payment checkout/verification (including secure server-side provider verification and idempotent webhooks) is still unimplemented.
- Before production, address deployment security and operations: HTTPS, rate limiting, backups, audit/monitoring, credential reset, and recovery procedures.
- Do not assume an Android wrapper or APK build is currently part of the project; the user previously undid that work.
- The current local server is running the latest code on `http://127.0.0.1:4173`; refresh browser tabs to load the latest UI.
- Preserve existing customer parcels and riders when testing. Use uniquely named temporary QA data and remove only those exact records afterward.
- The current workspace was reported as not being a Git repository; verify before relying on Git status or history.
