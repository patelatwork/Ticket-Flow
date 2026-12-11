# Deploying TicketFlow for free

A demo deployment on free tiers, with every feature working: booking, holds and expiry, mock
(or Razorpay test) payments, PDF tickets, emails, live seat updates, Bull Board.

```mermaid
flowchart LR
  B[Browser] --> P["Vercel<br/>SPA + /api proxy function"]
  P --> R["Render free web service<br/>API + worker (all.js)"]
  R --> N[(Neon Postgres)]
  R --> RC[(Redis Cloud 30 MB)]
  R --> CL[(Cloudinary)]
  R --> BR[Brevo email API]
  B -. signed PDF download .-> CL
```

| Piece | Service | Free-tier facts that matter |
|---|---|---|
| API + worker | Render free web service | Sleeps after 15 idle min; first request after that waits ~30-60 s. No background workers and no SMTP ports on free, hence `all.js` and Brevo. |
| Postgres | Neon | 1 GB storage, 100 CU-hours/month. Suspends when idle, wakes on the next query. |
| Redis | Redis Cloud Essentials (free) | 30 MB, 30 connections (the app uses about 16). |
| Ticket PDFs | Cloudinary (free) | 25 monthly credits (storage + bandwidth); a ticket PDF is a few kB. Stored private, downloaded via signed 5-minute URLs. No payment method needed. |
| Email | Brevo | 300 emails/day over its HTTPS API. |
| Web app | Vercel (Hobby) | Static SPA plus one Vercel Function that proxies `/api` and `/admin/queues` to Render. Live-update streams reconnect every 5 minutes (function duration limit); the client does this on its own. |

Limits change; check each provider's pricing page.

## What sleeping means for a demo

When Render sleeps, the API and worker stop together. Nothing is lost:
- Seat holds stay correct. Expiry jobs wait in Redis and run on wake, and a lapsed hold is
  also freed the moment anyone tries to book those seats.
- Payments, tickets and emails happen within seconds of "Pay", while the service is awake.
  A Razorpay webhook wakes the service, and Razorpay retries on timeout.
- The 5-minute payment reconciliation pauses while asleep and resumes on wake.
- The 00:30 UTC daily sales snapshot is skipped on nights the service sleeps. The dashboard's
  charts are computed live from payments, so nothing visible changes.

**Before a demo:** open `https://<your-api>.onrender.com/health/live` about a minute early.

## 1. Neon (Postgres)
1. Sign up at neon.com and create a project: Postgres 16, region **AWS US West 2 (Oregon)**
   (next to Render's `oregon`).
2. **Connect**, set **Connection pooling OFF**, and copy the string. The host must NOT contain
   `-pooler`: migrations take an advisory lock, which does not work through PgBouncer.
3. Make the query string exactly `?sslmode=verify-full` (remove `&channel_binding=require`):
   `postgresql://USER:PASSWORD@ep-xxxx.us-west-2.aws.neon.tech/neondb?sslmode=verify-full`
   This is **`DATABASE_URL`**.

## 2. Redis Cloud (BullMQ, cache, rate limits, live updates)
1. Sign up at redis.io/try-free and create a **free (Essentials 30 MB)** database. Pick an AWS
   region close to Oregon if one is offered for free.
2. In the database's **Configuration**, set **Data eviction policy = noeviction**.
   BullMQ requires it: with eviction, Redis may silently drop queued jobs when full.
3. From **Connect**, take the public endpoint (`host:port`) and the `default` user's password.
   **`REDIS_URL`** = `redis://default:PASSWORD@HOST:PORT`

## 3. Cloudinary (ticket PDFs)
1. Sign up at cloudinary.com (free plan).
2. **Settings**, **API Keys**: copy the **API environment variable**, which looks like
   `cloudinary://<api_key>:<api_secret>@<cloud_name>`. This is **`CLOUDINARY_URL`**.

   Nothing else to configure: the API uploads PDFs as private `raw` files (delivery type
   `authenticated`, so the public CDN URL refuses them) and hands the owner a signed download
   URL that expires after `TICKET_URL_TTL_SECONDS` (5 min). Files appear in the Media Library
   under `tickets/`. The "restrict PDF delivery" security setting does not apply to raw files.

## 4. Brevo (email)
1. Sign up at brevo.com. **Senders, Domains & Dedicated IPs**, **Senders**, add your email address
   and click the verification link Brevo sends.
2. **SMTP & API**, **API Keys**, **Generate a new API key**: **`BREVO_API_KEY`** (starts with `xkeysib-`).
3. **`EMAIL_FROM`** = `TicketFlow <the-address-you-verified>`

   New Brevo accounts are sometimes reviewed before they may send. If emails fail, check the
   Brevo dashboard; failed sends retry and then land in the DLQ (`/admin/dlq`).

## 5. Choose the web URL
Decide the Vercel project name now (step 7), e.g. `ticketflow-demo`.
**`WEB_BASE_URL`** = `https://ticketflow-demo.vercel.app` (if that domain is taken, Vercel picks
another; update this value on Render afterwards).

## 6. Render (API + worker)
1. Make sure this branch is pushed to GitHub (`main`).
2. Render dashboard, **New**, **Blueprint**, select the repo. Render reads `render.yaml`.
3. It asks for the `sync: false` values. Paste: `DATABASE_URL`, `REDIS_URL`, `CLOUDINARY_URL`,
   `BREVO_API_KEY`, `EMAIL_FROM`, `WEB_BASE_URL`. **Apply**.
   Secrets (`JWT_ACCESS_SECRET`, `TICKET_QR_SECRET`, `MOCK_WEBHOOK_SECRET`, `METRICS_TOKEN`) are generated.
4. Watch the deploy log for `migrations applied`, then `api listening`, then `worker started`.
   If you see `api listening` but never `migrations applied`, open the service, go to
   **Settings**, **Docker Command**, and set `node dist/src/all.js`.
5. Note the service URL, e.g. `https://ticketflow-api.onrender.com`.

## 7. Vercel (web app)
1. vercel.com, **Add New**, **Project**, import the GitHub repo.
2. Settings:
   | Setting | Value |
   |---|---|
   | Project name | the name from step 5 |
   | Root Directory | `apps/web` |
   | Framework, build, install, output | leave as detected: `apps/web/vercel.json` sets them (install runs `npm ci` at the repo root for the workspace) |
3. Environment variable: **`API_ORIGIN`** = your Render URL from step 6, e.g.
   `https://ticketflow-api.onrender.com`.
4. **Deploy**. `apps/web/api/proxy.ts` becomes the Vercel Function; the rewrites in
   `vercel.json` send `/api/*` and `/admin/queues/*` to it, and every other path to the SPA.
   Pushes to `main` redeploy automatically.

## 8. Smoke test
1. Open the Vercel URL and register (choose **organizer** to create events).
2. Create an event with seats and publish it. In a second browser, register an attendee.
3. Hold seats and watch them change live in the other window. Pay (mock settles in ~2 s), and
   the booking turns PAID. The PDF appears under **My bookings**, and the email arrives.
4. Admin: register, then run in Neon's SQL editor:
   `UPDATE users SET role = 'admin' WHERE email = 'you@example.com';` Sign in again, then use
   **Queues** in the header to open Bull Board.
5. API docs: `https://<your-api>.onrender.com/docs`. Metrics:
   `curl -H "Authorization: Bearer $METRICS_TOKEN" https://<your-api>.onrender.com/metrics`
   (the token is in Render, under Environment).

**Do not run the seed in production**: it creates admin/organizer/attendee accounts with the
published password `Password123!`.

## Optional: Razorpay test mode
Set on Render: `PAYMENT_PROVIDER=razorpay`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`,
`RAZORPAY_WEBHOOK_SECRET`. In the Razorpay dashboard (test mode), add a webhook to
`https://<your-api>.onrender.com/webhooks/payments/razorpay` with the same secret.

## Troubleshooting
| Symptom | Likely cause |
|---|---|
| Deploy fails right after build | Check the log: `Invalid environment configuration` names the variable; `migration failed` usually means `DATABASE_URL` uses the `-pooler` host or is missing `sslmode`. |
| `/health/ready` shows `"redis":"down"` | Wrong `REDIS_URL`/password. Bookings still work; queues, live updates and rate limits don't. |
| Seat page shows no live updates | Same as above: the live stream needs Redis. |
| `/api/...` returns `PROXY_NOT_CONFIGURED` | `API_ORIGIN` is missing on the Vercel project; add it and redeploy. |
| `/api/...` returns 504 after a long wait | Render was asleep and took too long to wake; retry, or open `/health/live` on Render first. |
| Signed out on every reload | Open the app via the Vercel URL, not the Render URL: the refresh cookie lives on the Vercel origin. |
| Tickets stuck on "Generating…" | `CLOUDINARY_URL` wrong: the Render boot log says `object storage bucket unavailable`; see also `/admin/dlq`. |

## Local equivalent
`docker compose up --build` runs the same code with the API and worker as separate containers,
Postgres, Redis, MinIO and Mailpit. `node dist/src/all.js` is the single-process variant.
