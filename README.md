# Waka Express

A lightweight operations dashboard MVP for Waka Express at Wakatrón’s Computer Village. Its business customers are the stores sending parcels; each recipient is the person receiving a parcel. It demonstrates how parcels headed to the same Lagos area can be grouped into scheduled runs and priced as shared deliveries.

## Start the backend locally

The Node server now serves the app and a PostgreSQL-backed API. Docker Desktop must be running. From PowerShell:

```powershell
npm install
$env:POSTGRES_PASSWORD = 'waka_local_dev_only'
$env:DATABASE_URL = 'postgresql://waka:waka_local_dev_only@localhost:5432/waka_express'
docker compose up -d db
npm run db:migrate

$env:ADMIN_EMAIL = 'admin@example.com'
$env:ADMIN_PASSWORD = 'replace-this-with-a-unique-password-12-chars-minimum'
npm run db:create-admin

npm start
```

Open [http://localhost:4173](http://localhost:4173). The example database password is for local development only. Use strong, private values for any shared or deployed environment; do not commit them. The app binds to `127.0.0.1` by default. To expose it beyond this machine, set `HOST` deliberately and put it behind HTTPS and an appropriately configured reverse proxy.

To stop the local database without deleting its data, run `docker compose stop db`. Database files live in the `waka_postgres_data` Docker volume.

## Backend API foundation

- PostgreSQL schema and persistent business, rider, dated-run, parcel, user, and session records.
- Admin bootstrap through `npm run db:create-admin`; there is no public admin signup.
- On Render, set `ADMIN_EMAIL`, `ADMIN_PASSWORD` (12+ characters), and optionally `ADMIN_NAME` before the first deploy. The container creates the initial admin only when no admin exists; remove those bootstrap variables after the first successful deploy.
- For admin recovery, set the chosen `ADMIN_EMAIL`, a new `ADMIN_PASSWORD` (12+ characters), and temporarily set `ADMIN_RESET_PASSWORD=true`. The deploy resets that matching admin or creates it if no admin has that email; remove `ADMIN_RESET_PASSWORD` after the recovery deploy succeeds.
- WhatsApp Cloud API testing uses `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_VERIFY_TOKEN`, and `WHATSAPP_APP_SECRET`. Configure Meta's webhook as `https://waka-express.onrender.com/api/whatsapp/webhook` and subscribe to WhatsApp message events. Only business accounts linked to a WhatsApp number can create orders; the same sender or the parcel recipient number can request tracking.
- Passwords are stored as salted scrypt hashes. Login creates a 12-hour, HttpOnly, SameSite session cookie; state-changing requests reject cross-origin origins.
- Admins can provision business and rider accounts through `POST /api/stores` and `POST /api/riders`. These endpoints require an admin session and an initial password of at least 12 characters.
- Business customers can create a workspace or return to an existing one with Google sign-in. Configure `GOOGLE_CLIENT_ID` with a Google OAuth web application client ID; add your deployed HTTPS origin and local development origin to its authorized JavaScript origins. New customers provide a business name once; accounts with an existing admin or rider email cannot be converted through customer signup.
- Admins can reset a business or rider password with a temporary password; the account holder must choose a new password at next sign-in. One-time reset links expire after 24 hours. To email links, set `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, and `PUBLIC_APP_URL`; without email configuration, admins can copy and share the generated link.
- Admins can add or remove business ride credits with a required reason. Adjustments are recorded in a ledger; bookings spend these credits before paid-plan rides. Riders remain outside the credit system.
- Admins can review active and historical subscriptions and assign a 30-day 50, 100, or 200 ride plan to a business. Subscription records show whether the plan came from Paystack or an admin, plus the admin, reason, remaining rides, and expiry.
- Admins can add, rename, and activate/deactivate service areas. Inactive areas are excluded from new quotes and bookings; existing runs retain their recorded destination.
- `GET /api/state` returns role-scoped data: admins see operations data, business customers see only their store's parcels, and riders see only their assigned parcels.
- `POST /api/orders` computes its fee on the server and creates the run and parcel in one transaction. Duplicate bookings and rider profile collisions are constrained by PostgreSQL.
- Unpaid business bookings are automatically closed after 24 hours. Admins and business customers can close eligible bookings manually; closed records stay in history and are excluded from dispatch and shared-run fee counts.
- `POST /api/runs/{runId}/assign` assigns every parcel on a run to its rider. Business-paid parcels stay blocked until Paystack confirms payment; recipient-paid parcels can be assigned and dispatched for payment on receipt. Assignment locks the rider while checking schedule overlap, using a configurable 150-minute run estimate plus a 30-minute turnaround buffer (`RUN_DURATION_MINUTES`, `RUN_TURNAROUND_MINUTES`).
- Admins can configure weekly departure times and default riders per service area, weekday, and time. Weekly rider assignments are materialized for the next 30 days and future bookings inherit the assigned rider. Admins can also create or change a one-off future-date assignment; it overrides that run's weekly default and applies to all parcels on the run. Empty assigned future runs are visible to admins and riders.
- `PATCH /api/orders/{trackingId}/status` enforces parcel status transitions and rider ownership. Business-paid parcels require verified payment before dispatch; recipient-paid parcels are payable upon receipt, and the rider must confirm the fee was collected when marking the parcel delivered.
- Business-paid bookings use Paystack hosted checkout. The server initializes and verifies each transaction against its stored NGN amount and reference; a signed `charge.success` webhook is also handled at `/api/payments/paystack/webhook`.
- `POST /api/rider/location` accepts GPS coordinates only from an authenticated rider with exactly one in-progress run. `GET /api/rider-locations` is admin-only and returns fresh locations; `DELETE /api/rider/location` lets a rider stop and clear sharing.
- `GET /api/health` reports API/database readiness.

## Live rider map and location privacy

The admin overview uses Leaflet with OpenStreetMap tiles. Riders can opt in to sharing from their rider screen after a parcel is picked up and the run becomes in progress. Location is sent every 10 seconds only while the rider app is visible; background tracking is not enabled. The rider can stop sharing at any time. Only admins can retrieve live coordinates.

The API hides locations older than two minutes and removes them when an admin refreshes the map or the run completes. HTTPS is required outside localhost for browser geolocation. OpenStreetMap attribution is shown in the map; the public tile service is rate-limited and has no uptime guarantee, so use a commercial OSM tile provider if traffic grows.

The browser UI now uses these authenticated API endpoints instead of browser localStorage. Existing localStorage demo records are not imported; migrations seed the default service-area catalog and the existing 11:00 AM, 2:00 PM, and 5:00 PM times for each weekday, but do not create sample customers, riders, or bookings. Admins can edit times and rider defaults from Service Areas. Admins create each business/rider account in the app and provide its initial credentials out-of-band. Admins can choose a rider directly from Service Deliveries; the assignment applies to every parcel grouped in that run. Business-payer bookings open Paystack hosted checkout; only server-verified NGN payments matching the stored fee unlock dispatch. Recipient-payer bookings are pay-on-receipt and do not require an upfront Paystack payment.

Before launch, configure Paystack keys and a public HTTPS webhook URL, then validate successful, abandoned, mismatched, and duplicate payment events in Paystack test mode. Also add production deployment controls (TLS, rate limiting, backups, audit/monitoring, credential reset, and operational recovery). The app is a connected development foundation, not a launch-ready payment system.

### Paystack configuration

Set `PAYSTACK_SECRET_KEY` on the server. Use a Paystack test secret (`sk_test_...`) during development and keep it out of source control. Configure the webhook URL as `https://<your-host>/api/payments/paystack/webhook`. For the current signing secret, set `PAYSTACK_WEBHOOK_SECRET` (`whsec_...`); during rotation, the previous key can temporarily be supplied in `PAYSTACK_WEBHOOK_SECRET_PREVIOUS` as a comma-separated list. The endpoint checks Paystack's timestamped `Paystack-Signature` header against the raw request body, with legacy `X-Paystack-Signature` fallback, then confirms successful charges against Paystack before marking a parcel paid. The customer is returned to the app after hosted checkout, where the server verifies the transaction reference, NGN currency, and exact amount. No Paystack secret belongs in browser or Android/iOS app code.

## Database administration

Schema setup is idempotent and can be re-run with `npm run db:migrate`. Set `DATABASE_URL` in the same PowerShell session before running migration, creating the first admin, or starting the server. Keep database credentials and admin passwords outside source control.

For reset-link email delivery, verify the sender domain in Resend before setting `RESEND_FROM_EMAIL`. `PUBLIC_APP_URL` should be the public HTTPS origin for the deployed app.

## Temporary Render deployment

The root `render.yaml` Blueprint provisions a free Frankfurt web service and PostgreSQL database for testing. Connect the repository to Render and create a new Blueprint from `render.yaml`. Enter the Paystack test secret and webhook signing secret when Render prompts for `PAYSTACK_SECRET_KEY` and `PAYSTACK_WEBHOOK_SECRET`; never add either value to this repository. The service runs the idempotent database migration before starting the server, and exposes `/api/health` as its health check.

Render's free web service can sleep after 15 minutes without traffic. Its free PostgreSQL database expires after 30 days, has no managed backups, and is deleted after the grace period if it is not upgraded. Use this deployment only for a short test; export any data you need before the database expires. See [Render's free instance limits](https://render.com/docs/free).

## Included in this MVP

- A dispatch overview with route runs, parcel activity, and savings estimates.
- Authenticated workspaces for admins, business customers, and riders.
- A business customer booking form that records payment-pending parcels until checkout is integrated.
- Two hand-off choices: rider pickup at the store or business drop-off at the dispatch hub.
- A payer choice for business-paid or recipient-paid delivery fees.
- Admin-managed destination areas with configurable weekly departure times and default riders per area and weekday, plus one-off future-date rider assignments. Each booking selects a service date and an available departure for that area/day.
- Date-specific runs that group parcels by destination and departure, keep the rider assignment on the run, show that rider on each parcel, and expose the parcel manifest.
- A rider view with assigned pickup and drop-off details, recipient call link, parcel status actions, and completed-delivery history.
- An operations view with a live OpenStreetMap panel for rider locations shared during active runs.
- Rider-controlled foreground GPS sharing, visible only to admins and automatically removed when runs finish.
- A rider directory that creates rider sign-in accounts and supports editing contact/motorcycle details and availability.
- Route assignment checks the rider’s run duration and turnaround window on the server and in the database transaction.
- Mobile parcel cards that show recipient, route, payment, and status actions without relying on horizontally scrolling desktop tables.
- A delivery form that assigns a parcel to a destination zone and departure time.
- Grouped scheduled runs with a parcel capacity indicator and a start-run action.
- Delivery status updates from scheduled to in transit to delivered.
- Search and status filters for parcel records.
- A business customer directory that creates business sign-in accounts.
- PostgreSQL-backed shared records, server-side price calculation, role-scoped reads, and server-enforced parcel status transitions.
- Role-specific mobile navigation backed by authenticated sessions rather than a demo role selector.

The database has the default service areas but no sample customers, riders, or bookings; old illustrative browser records are not migrated. The app does not yet connect to a payment provider or messaging service. Rider location sharing requires location permission and an active internet connection.

## Booking, payment, and tracking demo

Sign in with an account provisioned by an administrator. Business customers can book and track parcels for their own business; riders can view and update only parcels assigned to their rider account; admins can manage runs, businesses, riders, and parcel status. Past departures on the current day are unavailable for new bookings. The server calculates the final booking fee and stores every booking in PostgreSQL. Payment checkout is not yet available: bookings stay pending and cannot be dispatched until a future payment integration verifies them.
#   w a k a - e x p r e s s  
 
