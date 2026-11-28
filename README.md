# EVENTORA — College Event Management System

EVENTORA is a full-stack event platform with student, organizer and admin dashboards. It manages events, registrations with QR passes, attendance check-in, notifications and reports.

## Architecture

```text
Browser (Vercel static frontend)
        |
        | HTTPS + cookies + x-csrf-token
        v
Express API (Render Web Service)
        |
        v
PostgreSQL (Render PostgreSQL)
```

The Express server can also serve the frontend directly (same-origin), which is the simplest local setup. For production, deploy the static frontend to Vercel and the API to Render.

## Folder structure

```text
.
├── server.js                 # Express entry point
├── public/                   # Frontend: HTML, CSS and vanilla JS modules
│   ├── index.html            # Landing/event listing
│   ├── login.html, register.html, event.html
│   ├── student/              # Student dashboard, registrations, pass, profile
│   ├── organizer/            # Organizer dashboard, events, attendees, check-in, reports
│   ├── admin/                # Admin dashboard, events, users, reports
│   └── assets/js/config.js   # Runtime API base URL (generated in dist/ on Vercel)
├── src/
│   ├── config/               # Database, cookie and security configuration
│   ├── middleware/           # Auth, CSRF, CORS, uploads, error handling
│   ├── routes/               # /api/auth, events, registrations, attendance, reports, users, notifications
│   └── utils/                # Validation and code/token helpers
├── db/                       # schema.sql, init.js, seed.js
├── scripts/                  # db-check.js, build-frontend.js
├── tests/                    # End-to-end smoke tests and pg-mem shim
├── render.yaml               # Render Blueprint
├── vercel.json               # Vercel static deployment
└── .env.example              # Documented environment variables (no secrets)
```

> The directory `eventora-repo/` in this working copy is an older nested Git checkout. It is intentionally ignored by Git and is **not** used by either deployment. The current frontend lives in the root `public/` folder.

## Requirements

- Node.js 20 or newer (Node 22/24 LTS recommended)
- npm
- PostgreSQL 14+ (local, or a Render PostgreSQL instance)

## Local installation

1. Install dependencies:

   ```bash
   npm ci
   ```

2. Create your environment file:

   ```bash
   cp .env.example .env
   ```

3. Edit `.env` and set at minimum:

   - `DATABASE_URL` — your PostgreSQL connection string
   - `SESSION_SECRET` and `CSRF_SECRET` — separate long random strings
   - `SEED_PASSWORD` — password used for demo accounts

   Do not commit `.env`. Do not paste real secrets into chat, issues or logs.

4. Create the tables (safe to repeat; never drops data):

   ```bash
   npm run db:init
   ```

5. Add demo users and events (safe to repeat; existing users are not overwritten):

   ```bash
   npm run db:seed
   ```

6. Start the app:

   ```bash
   npm run dev
   ```

   Open `http://localhost:5000/`. The same server provides the frontend and API locally.

## Environment variables

| Name | Required | Where | Purpose |
| --- | --- | --- | --- |
| `NODE_ENV` | yes | Render / local | `production` or `development` |
| `PORT` | no | Render sets it | Backend listen port (default 5000) |
| `DATABASE_URL` | yes | Render / local | Primary PostgreSQL connection string |
| `PGSSLMODE` | recommended | Render / local | `require` for managed PostgreSQL, `disable` for local |
| `SESSION_SECRET` | yes | Render / local | Signs the session cookie |
| `CSRF_SECRET` | recommended | Render / local | CSRF token secret (falls back to `SESSION_SECRET`) |
| `CLIENT_ORIGIN` | yes in production | Render | Comma-separated allowed frontend origin(s) |
| `FRONTEND_URL` | optional | Render | Extra allowed frontend origin(s) |
| `API_BASE_URL` | optional | Vercel/local | Optional absolute API base override. Vercel production defaults to same-origin `/api` proxy via `vercel.json`; leave empty for default. |
| `COOKIE_SECURE` | no | Render | `true` on HTTPS deployments |
| `COOKIE_SAMESITE` | no | Render | `lax` for Vercel same-origin proxy (default). Use `none` only for intentional cross-site cookie deployments with `COOKIE_SECURE=true`. |
| `SEED_PASSWORD` | only for seeding | local/Render Shell | Password assigned to seeded demo users |
| `SEED_UPDATE_EXISTING_PASSWORDS` | no | local/Render Shell | `true` to intentionally reset existing seeded demo users' passwords/active flag; default `false` avoids overwriting changed passwords |
| `DB_POOL_MAX`, `DB_CONNECTION_TIMEOUT_MS`, `DB_IDLE_TIMEOUT_MS` | no | Render/local | Optional pool tuning |

`API_BASE_URL` is a **build-time** variable. Leave it empty for same-origin `/api` requests. In Vercel production, `npm run build` uses same-origin mode and `vercel.json` rewrites `/api/*` to the Render backend, so browser cookies/CSRF remain same-origin.

## Database commands

```bash
npm run db:init    # CREATE TABLE IF NOT EXISTS + idempotent ALTERs; never drops tables
npm run db:seed    # Inserts missing demo users/events; never rewrites existing passwords
npm run db:check   # Validates DATABASE_URL, tests a query and checks all expected tables
```

`db:check` and startup logs report only safe connection details (host, port, database, SSL mode, config source, error code). They never print passwords, full connection URLs, or secrets. If `DATABASE_URL` is malformed, the app reports the exact problem (missing scheme, host, port, or database name).

## Testing

```bash
npm run test:unit  # DB config parsing, env precedence, SSL/redaction checks
npm test           # Unit tests + full HTTP end-to-end smoke suite
npm run test:race  # Last-seat race check against a running server
npm run build      # Build the static frontend into dist/ and verify it
npm run build:verify  # Re-check an existing dist/ without rebuilding
```

`npm test` starts with DB config unit tests, then runs the real server in production mode. It uses `DATABASE_URL` when reachable; otherwise set `EVENTORA_USE_PGMEM=1` to use the in-memory PostgreSQL-compatible shim. The shim is for CI only — always verify against real PostgreSQL before release.

The build is pure Node.js (`fs.cpSync` with an explicit filter), so it behaves identically on Windows and Linux. It copies only frontend files from `public/` and automatically excludes `uploads/`, `.env*`, keys, certificates, database files, logs and `node_modules`. It fails loudly if `dist/index.html`, the generated API config, or any page's config script is missing.

## Render deployment (API + database)

1. Create a PostgreSQL database in Render. Copy its **Internal Database URL**.
2. Create a **Web Service** from this repository:
   - **Root Directory:** `.` (repository root)
   - **Runtime:** Node
   - **Build Command:** `npm ci`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/health`
   - **Node version:** 20+ (set `NODE_VERSION=22` if your Render plan does not default to 20+)
3. In **Environment**, add:
   - `NODE_ENV=production`
   - `DATABASE_URL` = the Render PostgreSQL internal URL (secret)
   - `SESSION_SECRET` = long random value (secret)
   - `CSRF_SECRET` = a different long random value (secret)
   - `CLIENT_ORIGIN` = the Vercel frontend URL
   - `PGSSLMODE=require`
   - `COOKIE_SECURE=true`
   - `COOKIE_SAMESITE=none` (required when the frontend is on Vercel)
   - `SEED_PASSWORD` = strong value, only if you will run the seed script
4. Deploy. Confirm `GET /health` returns `{"status":"ok"}`.
5. From the Render Shell (or locally against the same database), run `npm run db:init` and, if needed, `npm run db:seed`.

`render.yaml` contains the same Blueprint settings. Render supplies `PORT` automatically; do not set it manually.

## Vercel deployment (frontend)

1. Import this repository into Vercel.
2. Set **Root Directory** to `.` (repository root). Do **not** choose `eventora-repo`.
3. Use these settings (already present in `vercel.json`):
   - **Framework Preset:** Other / Static
   - **Install Command:** `npm ci`
   - **Build Command:** `npm run build`
   - **Output Directory:** `dist`
4. Add the build-time environment variable:
   - `API_BASE_URL` = your Render Web Service URL, for example `https://eventora-api.onrender.com` (no trailing slash)
5. Deploy. The build writes `dist/assets/js/config.js` with the API URL and a page CSP that allows that API origin.
6. Back in Render, make sure `CLIENT_ORIGIN` equals your Vercel URL exactly (no trailing slash), so cookies and CORS work.

Do not point Vercel at the Express server: Vercel is only hosting static files here.

If Vercel reports `npm error Missing script: "build"`, it is running npm in a directory whose `package.json` has no `build` script. The usual causes are:

- **Root Directory** set to `eventora-repo` (the old nested checkout) instead of `.`
- the Vercel project importing the separate `sakshixsharma/eventora` repository instead of `sakshixsharma/eventora_ss`
- a deployment pinned to an older commit (for example `backup-remote-main`) that predates the `build` script

Check the commit SHA shown in the Vercel build log and confirm it equals the SHA from `git rev-parse main`. Then trigger a fresh deployment from `main` after fixing the Root Directory/branch.

## Authentication and security notes

- Passwords are hashed with bcrypt (cost 12) and never logged or returned by the API.
- Sessions are stored in PostgreSQL via `connect-pg-simple`; cookies are `httpOnly`, `Secure` in production and `SameSite=None` for cross-site Vercel → Render requests.
- CSRF uses a double-submit cookie plus `x-csrf-token` on every unsafe `/api` request. The frontend fetches a fresh token after login.
- CORS allows only configured origins (plus localhost in development); credentials are enabled with explicit origins, never `*`.
- Helmet supplies backend security headers. Vercel pages receive an equivalent CSP meta tag generated during the build.
- Uploads are restricted to JPEG/PNG/WebP, 2 MB maximum, with random filenames. Render's local disk is ephemeral; if uploads must survive redeploys, add managed object storage later.

## Git workflow

```bash
git status
git add <specific files>
git commit -m "Describe the change"
git push origin main
```

`.gitignore` excludes `node_modules/`, `.env*`, `dist/`, logs, local database files, keys and private uploads. `eventora-repo/` remains ignored so the nested checkout cannot be committed as an embedded repository.

## Troubleshooting

- **Vercel 404:** confirm Root Directory is `.` and Output Directory is `dist`; ensure `npm run build` succeeded and `dist/index.html` exists.
- **Render 503 on `/health`:** database is unreachable. Run `npm run db:check` against the same `DATABASE_URL`; check host, port, database name and SSL mode. Startup logs now include the safe host/port/db, SSL mode, config source, and error code (no secrets).
- **`DATABASE_URL is not a valid URL`:** use `postgresql://user:password@host:5432/dbname`; special characters in the password must be URL-encoded. In production, `.env` is not loaded and Render environment variables are authoritative.
- **Login works locally but not from Vercel:** set `API_BASE_URL` on Vercel, `CLIENT_ORIGIN` on Render, `COOKIE_SAMESITE=none` and `COOKIE_SECURE=true`; redeploy both.
- **CSRF 403:** the frontend must fetch `/api/csrf-token` and send `x-csrf-token` on POST/PUT/DELETE. Clear browser cookies and retry.
- **Missing tables:** run `npm run db:init`. It is safe to re-run and does not delete data.
