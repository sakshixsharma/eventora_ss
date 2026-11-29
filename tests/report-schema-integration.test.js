/* eslint-disable no-console */
const assert = require('assert');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const cookieParser = require('cookie-parser');
const { DataType, newDb } = require('pg-mem');

function logPass(name) { console.log(`PASS ${name}`); }
function logFail(name) { console.error(`FAIL ${name}`); }

async function test(name, fn) {
  try {
    await fn();
    logPass(name);
  } catch (err) {
    logFail(name);
    throw err;
  }
}

function registerDateTimeOperators(db) {
  // pg-mem does not implement PostgreSQL's native date + time operator.
  // This test-only shim lets the InsForge branch be exercised faithfully.
  db.public.registerOperator({
    operator: '+',
    left: DataType.date,
    right: DataType.time,
    returns: DataType.timestamp,
    implementation: (dateValue, timeValue) => {
      const date = new Date(dateValue);
      const match = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?/.exec(String(timeValue));
      if (!match || Number.isNaN(date.getTime())) return null;
      const milliseconds = Number((match[4] || '').padEnd(3, '0').slice(0, 3)) || 0;
      return new Date(Date.UTC(
        date.getUTCFullYear(),
        date.getUTCMonth(),
        date.getUTCDate(),
        Number(match[1]),
        Number(match[2]),
        Number(match[3] || 0),
        milliseconds
      ));
    },
  });
}

function makePgMemPool(setupSql) {
  const db = newDb({ autoCreateForeignKeyIndices: true });
  registerDateTimeOperators(db);
  db.public.none(setupSql);
  const adapter = db.adapters.createPg();
  return { pool: new adapter.Pool(), db };
}

function assertUtcDateTime(value, expected, label) {
  assert.strictEqual(typeof value, 'string', `${label} must serialize as a datetime string`);
  assert.match(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, `${label} must be a full datetime value`);
  assert.strictEqual(Number.isNaN(Date.parse(value)), false, `${label} must be parseable as a datetime`);
  assert.strictEqual(value, expected, `${label} must preserve the configured date and time`);
}

function parseSetCookies(res) {
  if (typeof res.headers.getSetCookie === 'function') return res.headers.getSetCookie();
  const raw = res.headers.get('set-cookie');
  return raw ? [raw] : [];
}

class Jar {
  constructor() { this.cookies = new Map(); }
  add(res) {
    for (const raw of parseSetCookies(res)) {
      const [pair] = raw.split(';');
      const eq = pair.indexOf('=');
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  header() { return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; '); }
}

async function jsonReq(base, jar, method, urlPath) {
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers: jar.header() ? { Cookie: jar.header() } : {},
  });
  jar.add(res);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { res, data, text };
}

const SESSION_USERS = {
  admin: { id: 1, name: 'Admin User', role: 'admin' },
  organizer: { id: 2, name: 'Organizer User', role: 'organizer' },
  student: { id: 3, name: 'Student User', role: 'student' },
};

async function startApp(pool) {
  const dbPath = require.resolve('../src/config/db');
  const reportPath = require.resolve('../src/routes/reports');
  const oldDb = require.cache[dbPath];
  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: { pool },
  };
  delete require.cache[reportPath];

  const reportRoutes = require('../src/routes/reports');
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(session({
    secret: crypto.randomBytes(32).toString('hex'),
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax', secure: false, path: '/' },
  }));
  app.get('/test/session/:role', (req, res) => {
    req.session.user = SESSION_USERS[req.params.role];
    res.json({ ok: Boolean(req.session.user) });
  });
  app.use('/api/reports', reportRoutes);
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    res.status(err.status || 500).json({ error: err.message || 'error', code: err.code });
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      delete require.cache[reportPath];
      if (oldDb) require.cache[dbPath] = oldDb;
      else delete require.cache[dbPath];
    },
  };
}

async function sessionFor(base, role) {
  const jar = new Jar();
  const res = await jsonReq(base, jar, 'GET', `/test/session/${role}`);
  assert.strictEqual(res.res.status, 200, res.text);
  assert.strictEqual(res.data.ok, true, res.text);
  return jar;
}

const CANONICAL_SCHEMA = `
  CREATE TABLE users (
    id SERIAL PRIMARY KEY,
    name VARCHAR(120) NOT NULL,
    email VARCHAR(255) NOT NULL,
    password_hash TEXT NOT NULL,
    role VARCHAR(20) NOT NULL,
    department VARCHAR(120),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE events (
    id SERIAL PRIMARY KEY,
    title VARCHAR(200) NOT NULL,
    category VARCHAR(80) NOT NULL,
    starts_at TIMESTAMPTZ NOT NULL,
    ends_at TIMESTAMPTZ NOT NULL,
    capacity INTEGER NOT NULL,
    organizer_id INTEGER,
    status VARCHAR(20) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE registrations (
    id SERIAL PRIMARY KEY,
    event_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    status VARCHAR(20) NOT NULL,
    registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE attendance (
    id SERIAL PRIMARY KEY,
    event_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    checked_in_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    method VARCHAR(10) NOT NULL
  );
  INSERT INTO users (id, name, email, password_hash, role, department)
    VALUES (1, 'Admin User', 'admin@eventora.test', 'x', 'admin', 'Administration');
  INSERT INTO users (id, name, email, password_hash, role, department)
    VALUES (2, 'Organizer User', 'organizer@eventora.test', 'x', 'organizer', 'Events');
  INSERT INTO users (id, name, email, password_hash, role, department)
    VALUES (3, 'Student User', 'student@eventora.test', 'x', 'student', 'Computer Science');
  INSERT INTO events (id, title, category, starts_at, ends_at, capacity, organizer_id, status)
    VALUES (1, 'Canonical Event', 'General', TIMESTAMPTZ '2026-01-02 09:30:00+00', TIMESTAMPTZ '2026-01-02 17:45:00+00', 50, 2, 'published');
  INSERT INTO registrations (id, event_id, user_id, status)
    VALUES (1, 1, 3, 'registered');
  INSERT INTO registrations (id, event_id, user_id, status)
    VALUES (2, 1, 3, 'cancelled');
  INSERT INTO attendance (id, event_id, user_id, method)
    VALUES (1, 1, 3, 'Manual');
`;

const INSFORGE_SCHEMA = `
  CREATE TABLE users (
    user_id BIGINT PRIMARY KEY,
    full_name VARCHAR(120) NOT NULL,
    email VARCHAR(255) NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    role VARCHAR(20) NOT NULL,
    department VARCHAR(120) NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE categories (
    category_id BIGINT PRIMARY KEY,
    category_name VARCHAR(120) NOT NULL
  );
  CREATE TABLE events (
    event_id BIGINT PRIMARY KEY,
    title VARCHAR(200) NOT NULL,
    description TEXT NOT NULL,
    category_id BIGINT NOT NULL,
    event_date DATE NOT NULL,
    start_time TIME NOT NULL,
    end_time TIME NOT NULL,
    venue VARCHAR(200) NOT NULL,
    capacity INTEGER NOT NULL,
    registration_deadline TIMESTAMPTZ NOT NULL,
    status VARCHAR(20) NOT NULL,
    created_by BIGINT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE organizer_events (
    id BIGINT PRIMARY KEY,
    organizer_id BIGINT NOT NULL,
    event_id BIGINT NOT NULL
  );
  CREATE TABLE registrations (
    registration_id BIGINT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    event_id BIGINT NOT NULL,
    registration_code VARCHAR(30) NOT NULL,
    registration_status VARCHAR(20) NOT NULL,
    registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    cancelled_at TIMESTAMPTZ
  );
  CREATE TABLE attendance (
    attendance_id BIGINT PRIMARY KEY,
    registration_id BIGINT NOT NULL,
    marked_by BIGINT NOT NULL,
    marked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    method VARCHAR(10) NOT NULL,
    note TEXT
  );
  INSERT INTO users (user_id, full_name, email, password_hash, role, department)
    VALUES (1, 'Admin User', 'admin@eventora.test', 'x', 'admin', 'Administration');
  INSERT INTO users (user_id, full_name, email, password_hash, role, department)
    VALUES (2, 'Organizer User', 'organizer@eventora.test', 'x', 'organizer', 'Events');
  INSERT INTO users (user_id, full_name, email, password_hash, role, department)
    VALUES (3, 'Student User', 'student@eventora.test', 'x', 'student', 'Computer Science');
  INSERT INTO categories (category_id, category_name) VALUES (1, 'Tech');
  INSERT INTO events (event_id, title, description, category_id, event_date, start_time, end_time, venue, capacity, registration_deadline, status, created_by)
    VALUES (10, 'Assigned Event', 'A', 1, '2026-01-02', '09:30:00', '17:45:00', 'Hall A', 50, NOW(), 'Published', 1);
  INSERT INTO events (event_id, title, description, category_id, event_date, start_time, end_time, venue, capacity, registration_deadline, status, created_by)
    VALUES (20, 'Unassigned Event', 'B', 1, '2026-01-03', '11:15:00', '12:45:00', 'Hall B', 50, NOW(), 'Published', 1);
  INSERT INTO organizer_events (id, organizer_id, event_id) VALUES (1, 2, 10);
  INSERT INTO registrations (registration_id, user_id, event_id, registration_code, registration_status)
    VALUES (100, 3, 10, 'A100', 'Registered');
  INSERT INTO registrations (registration_id, user_id, event_id, registration_code, registration_status)
    VALUES (101, 3, 10, 'A101', 'Cancelled');
  INSERT INTO registrations (registration_id, user_id, event_id, registration_code, registration_status)
    VALUES (102, 3, 20, 'A102', 'Registered');
  INSERT INTO attendance (attendance_id, registration_id, marked_by, method)
    VALUES (1, 100, 1, 'QR');
  INSERT INTO attendance (attendance_id, registration_id, marked_by, method)
    VALUES (2, 102, 1, 'Manual');
`;

async function run() {
  await test('canonical schema summary still returns the original response shape', async () => {
    const { pool } = makePgMemPool(CANONICAL_SCHEMA);
    const app = await startApp(pool);
    try {
      const admin = await sessionFor(app.base, 'admin');
      const summary = await jsonReq(app.base, admin, 'GET', '/api/reports/summary');
      assert.strictEqual(summary.res.status, 200, summary.text);
      assert.deepStrictEqual(summary.data.totals, {
        events: 1,
        students: 1,
        registrations: 1,
        attendance: 1,
        attendanceRate: 100,
      });
      assert.strictEqual(summary.data.registrationsPerEvent.length, 1);
      assert.strictEqual(summary.data.registrationsPerEvent[0].id, 1);
      assert.strictEqual(summary.data.registrationsPerEvent[0].category, 'General');
      assertUtcDateTime(summary.data.registrationsPerEvent[0].starts_at, '2026-01-02T09:30:00.000Z', 'canonical starts_at');
      assertUtcDateTime(summary.data.registrationsPerEvent[0].ends_at, '2026-01-02T17:45:00.000Z', 'canonical ends_at');
      assert.strictEqual(summary.data.registrationsPerEvent[0].registered, 1);
      assert.strictEqual(summary.data.registrationsPerEvent[0].present, 1);
      assert.strictEqual(summary.data.eventsPerCategory[0].category, 'General');
      assert(Array.isArray(summary.data.registrationTrend));
      assert(Array.isArray(summary.data.mostPopularEvents));

      const organizer = await sessionFor(app.base, 'organizer');
      const orgSummary = await jsonReq(app.base, organizer, 'GET', '/api/reports/summary');
      assert.strictEqual(orgSummary.res.status, 200, orgSummary.text);
      assert.strictEqual(orgSummary.data.totals.events, 1);

      const student = await sessionFor(app.base, 'student');
      const forbidden = await jsonReq(app.base, student, 'GET', '/api/reports/summary');
      assert.strictEqual(forbidden.res.status, 403, forbidden.text);
    } finally {
      await app.close();
    }
  });

  await test('InsForge-style schema summary works with enum-style registration labels and FK attendance', async () => {
    const { pool } = makePgMemPool(INSFORGE_SCHEMA);
    const app = await startApp(pool);
    try {
      const admin = await sessionFor(app.base, 'admin');
      const summary = await jsonReq(app.base, admin, 'GET', '/api/reports/summary');
      assert.strictEqual(summary.res.status, 200, summary.text);
      assert.deepStrictEqual(summary.data.totals, {
        events: 2,
        students: 1,
        registrations: 2,
        attendance: 2,
        attendanceRate: 100,
      });

      const byEventId = new Map(summary.data.registrationsPerEvent.map((event) => [event.id, event]));
      assert.strictEqual(byEventId.size, 2);
      assertUtcDateTime(byEventId.get(10).starts_at, '2026-01-02T09:30:00.000Z', 'InsForge starts_at');
      assertUtcDateTime(byEventId.get(10).ends_at, '2026-01-02T17:45:00.000Z', 'InsForge ends_at');
      assertUtcDateTime(byEventId.get(20).starts_at, '2026-01-03T11:15:00.000Z', 'InsForge starts_at for second event');
      assertUtcDateTime(byEventId.get(20).ends_at, '2026-01-03T12:45:00.000Z', 'InsForge ends_at for second event');
      assert.strictEqual(byEventId.get(10).registered, 1, 'Cancelled registration must be excluded');
      assert.strictEqual(byEventId.get(10).present, 1);
      assert.strictEqual(byEventId.get(20).registered, 1);
      assert.strictEqual(byEventId.get(20).present, 1);
      assert.strictEqual(summary.data.eventsPerCategory[0].category, 'Tech');
      assert.strictEqual(summary.data.eventsPerCategory[0].registrations, 2);
      assert(Array.isArray(summary.data.registrationTrend));

      const organizer = await sessionFor(app.base, 'organizer');
      const orgSummary = await jsonReq(app.base, organizer, 'GET', '/api/reports/summary');
      assert.strictEqual(orgSummary.res.status, 200, orgSummary.text);
      assert.strictEqual(orgSummary.data.totals.events, 1, 'organizer scope must use organizer_events');
      assert.strictEqual(orgSummary.data.totals.registrations, 1);
      assert.strictEqual(orgSummary.data.totals.attendance, 1);
      assert.strictEqual(orgSummary.data.registrationsPerEvent.length, 1);
      assert.strictEqual(orgSummary.data.registrationsPerEvent[0].id, 10);

      const student = await sessionFor(app.base, 'student');
      const forbidden = await jsonReq(app.base, student, 'GET', '/api/reports/summary');
      assert.strictEqual(forbidden.res.status, 403, forbidden.text);
    } finally {
      await app.close();
    }
  });
}

run().then(() => {
  console.log('report schema integration tests passed');
}).catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
