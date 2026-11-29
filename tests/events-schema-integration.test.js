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
    returns: DataType.timestamptz,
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

const EXPECTED_EVENT_KEYS = [
  'capacity',
  'category',
  'created_at',
  'description',
  'ends_at',
  'id',
  'image_path',
  'organizer_id',
  'organizer_name',
  'registered_count',
  'registration_deadline',
  'seats_left',
  'starts_at',
  'status',
  'title',
  'venue',
].sort();

function assertEventShape(event, label) {
  assert.deepStrictEqual(Object.keys(event).sort(), EXPECTED_EVENT_KEYS, `${label} must preserve the event response shape`);
}

function assertTopLevelShape(data, label) {
  assert.deepStrictEqual(Object.keys(data).sort(), ['events', 'limit', 'page', 'total'], `${label} must preserve the top-level response shape`);
  assert(Array.isArray(data.events), `${label}.events must be an array`);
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
  const eventsPath = require.resolve('../src/routes/events');
  const oldDb = require.cache[dbPath];
  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: { pool },
  };
  delete require.cache[eventsPath];

  const eventRoutes = require('../src/routes/events');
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
  app.use('/api/events', eventRoutes);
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
      delete require.cache[eventsPath];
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
    description TEXT NOT NULL DEFAULT '',
    venue VARCHAR(200) NOT NULL DEFAULT '',
    category VARCHAR(80) NOT NULL DEFAULT 'General',
    starts_at TIMESTAMPTZ NOT NULL,
    ends_at TIMESTAMPTZ NOT NULL,
    registration_deadline TIMESTAMPTZ NOT NULL,
    capacity INTEGER NOT NULL,
    organizer_id INTEGER,
    status VARCHAR(20) NOT NULL,
    image_path TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE registrations (
    id SERIAL PRIMARY KEY,
    event_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    status VARCHAR(20) NOT NULL,
    registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  INSERT INTO users (id, name, email, password_hash, role, department)
    VALUES (1, 'Admin User', 'admin@eventora.test', 'x', 'admin', 'Administration');
  INSERT INTO users (id, name, email, password_hash, role, department)
    VALUES (2, 'Organizer User', 'organizer@eventora.test', 'x', 'organizer', 'Events');
  INSERT INTO users (id, name, email, password_hash, role, department)
    VALUES (3, 'Student User', 'student@eventora.test', 'x', 'student', 'Computer Science');
  INSERT INTO events (id, title, description, venue, category, starts_at, ends_at, registration_deadline, capacity, organizer_id, status, image_path)
    VALUES (1, 'Alpha Seminar', 'alpha conference', 'Hall A', 'Tech', TIMESTAMPTZ '2026-01-02 09:30:00+00', TIMESTAMPTZ '2026-01-02 17:45:00+00', TIMESTAMPTZ '2025-12-31 00:00:00+00', 10, 2, 'published', '/uploads/alpha.png');
  INSERT INTO events (id, title, description, venue, category, starts_at, ends_at, registration_deadline, capacity, organizer_id, status, image_path)
    VALUES (2, 'Beta & Workshop?', 'beta workshop', 'Hall B', 'General', TIMESTAMPTZ '2099-06-01 10:00:00+00', TIMESTAMPTZ '2099-06-01 12:00:00+00', TIMESTAMPTZ '2099-05-31 00:00:00+00', 5, 1, 'published', NULL);
  INSERT INTO events (id, title, description, venue, category, starts_at, ends_at, registration_deadline, capacity, organizer_id, status, image_path)
    VALUES (3, 'Cloud Computing Bootcamp', 'gamma draft', 'Hall C', 'Tech', TIMESTAMPTZ '2099-07-01 08:00:00+00', TIMESTAMPTZ '2099-07-01 09:00:00+00', TIMESTAMPTZ '2099-06-30 00:00:00+00', 20, 2, 'draft', NULL);
  INSERT INTO registrations (id, event_id, user_id, status)
    VALUES (1, 1, 3, 'registered');
  INSERT INTO registrations (id, event_id, user_id, status)
    VALUES (2, 1, 3, 'cancelled');
  INSERT INTO registrations (id, event_id, user_id, status)
    VALUES (3, 2, 3, 'attended');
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
    poster VARCHAR(255),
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
  INSERT INTO users (user_id, full_name, email, password_hash, role, department)
    VALUES (1, 'Admin User', 'admin@eventora.test', 'x', 'admin', 'Administration');
  INSERT INTO users (user_id, full_name, email, password_hash, role, department)
    VALUES (2, 'Organizer User', 'organizer@eventora.test', 'x', 'organizer', 'Events');
  INSERT INTO users (user_id, full_name, email, password_hash, role, department)
    VALUES (3, 'Student User', 'student@eventora.test', 'x', 'student', 'Computer Science');
  INSERT INTO categories (category_id, category_name) VALUES (1, 'Tech');
  INSERT INTO categories (category_id, category_name) VALUES (2, 'General');
  INSERT INTO events (event_id, title, description, category_id, poster, event_date, start_time, end_time, venue, capacity, registration_deadline, status, created_by)
    VALUES (10, 'Alpha Seminar', 'alpha conference', 1, '/uploads/alpha.png', '2026-01-02', '09:30:00', '17:45:00', 'Hall A', 10, TIMESTAMPTZ '2025-12-31 00:00:00+00', 'Published', 1);
  INSERT INTO events (event_id, title, description, category_id, poster, event_date, start_time, end_time, venue, capacity, registration_deadline, status, created_by)
    VALUES (20, 'Beta & Workshop?', 'beta workshop', 2, NULL, '2099-06-01', '10:00:00', '12:00:00', 'Hall B', 5, TIMESTAMPTZ '2099-05-31 00:00:00+00', 'Published', 1);
  INSERT INTO events (event_id, title, description, category_id, poster, event_date, start_time, end_time, venue, capacity, registration_deadline, status, created_by)
    VALUES (30, 'Cloud Computing Bootcamp', 'gamma draft', 1, NULL, '2099-07-01', '08:00:00', '09:00:00', 'Hall C', 20, TIMESTAMPTZ '2099-06-30 00:00:00+00', 'Draft', 1);
  INSERT INTO organizer_events (id, organizer_id, event_id) VALUES (1, 2, 10);
  INSERT INTO organizer_events (id, organizer_id, event_id) VALUES (2, 2, 30);
  INSERT INTO registrations (registration_id, user_id, event_id, registration_code, registration_status)
    VALUES (100, 3, 10, 'A100', 'Registered');
  INSERT INTO registrations (registration_id, user_id, event_id, registration_code, registration_status)
    VALUES (101, 3, 10, 'A101', 'Cancelled');
  INSERT INTO registrations (registration_id, user_id, event_id, registration_code, registration_status)
    VALUES (102, 3, 20, 'A102', 'Registered');
`;

async function run() {
  await test('canonical events schema keeps the original listing response and filters', async () => {
    const { pool } = makePgMemPool(CANONICAL_SCHEMA);
    const app = await startApp(pool);
    try {
      const anon = await jsonReq(app.base, new Jar(), 'GET', '/api/events?limit=60');
      assert.strictEqual(anon.res.status, 200, anon.text);
      assertTopLevelShape(anon.data, 'canonical anonymous limit=60');
      assert.strictEqual(anon.data.page, 1);
      assert.strictEqual(anon.data.limit, 60);
      assert.strictEqual(anon.data.total, 2);
      assert.deepStrictEqual(anon.data.events.map((event) => event.id), [1, 2]);

      const first = anon.data.events[0];
      assertEventShape(first, 'canonical first event');
      assert.strictEqual(first.title, 'Alpha Seminar');
      assert.strictEqual(first.description, 'alpha conference');
      assert.strictEqual(first.venue, 'Hall A');
      assert.strictEqual(first.category, 'Tech');
      assertUtcDateTime(first.starts_at, '2026-01-02T09:30:00.000Z', 'canonical starts_at');
      assertUtcDateTime(first.ends_at, '2026-01-02T17:45:00.000Z', 'canonical ends_at');
      assertUtcDateTime(first.registration_deadline, '2025-12-31T00:00:00.000Z', 'canonical registration_deadline');
      assert.strictEqual(first.capacity, 10);
      assert.strictEqual(first.organizer_id, 2);
      assert.strictEqual(first.status, 'published');
      assert.strictEqual(first.image_path, '/uploads/alpha.png');
      assert.strictEqual(first.organizer_name, 'Organizer User');
      assert.strictEqual(first.registered_count, 1, 'Cancelled registration must be excluded');
      assert.strictEqual(first.seats_left, 9);

      const second = anon.data.events[1];
      assert.strictEqual(second.registered_count, 1, 'Attended registration must be counted');
      assert.strictEqual(second.seats_left, 4);
      assert.strictEqual(second.organizer_name, 'Admin User');

      const student = await sessionFor(app.base, 'student');
      const studentRes = await jsonReq(app.base, student, 'GET', '/api/events?limit=60');
      assert.strictEqual(studentRes.res.status, 200, studentRes.text);
      assert.strictEqual(studentRes.data.total, 2, 'students must remain published-only');
      assert.deepStrictEqual(studentRes.data.events.map((event) => event.id), [1, 2]);

      const admin = await sessionFor(app.base, 'admin');
      const adminRes = await jsonReq(app.base, admin, 'GET', '/api/events?limit=60');
      assert.strictEqual(adminRes.res.status, 200, adminRes.text);
      assert.strictEqual(adminRes.data.total, 3, 'admins must see draft events too');
      assert.deepStrictEqual(adminRes.data.events.map((event) => event.id), [1, 2, 3]);

      const organizer = await sessionFor(app.base, 'organizer');
      const organizerRes = await jsonReq(app.base, organizer, 'GET', '/api/events?limit=60');
      assert.strictEqual(organizerRes.res.status, 200, organizerRes.text);
      assert.strictEqual(organizerRes.data.total, 3, 'organizer listing behavior must remain unchanged');

      const byCategory = await jsonReq(app.base, new Jar(), 'GET', '/api/events?limit=60&category=Tech');
      assert.strictEqual(byCategory.res.status, 200, byCategory.text);
      assert.strictEqual(byCategory.data.total, 1);
      assert.deepStrictEqual(byCategory.data.events.map((event) => event.id), [1]);

      const bySearch = await jsonReq(app.base, new Jar(), 'GET', '/api/events?limit=60&search=ALPHA');
      assert.strictEqual(bySearch.res.status, 200, bySearch.text);
      assert.strictEqual(bySearch.data.total, 1);
      assert.deepStrictEqual(bySearch.data.events.map((event) => event.id), [1]);

      const byDate = await jsonReq(app.base, new Jar(), 'GET', '/api/events?limit=60&date=2026-01-02');
      assert.strictEqual(byDate.res.status, 200, byDate.text);
      assert.strictEqual(byDate.data.total, 1);
      assert.deepStrictEqual(byDate.data.events.map((event) => event.id), [1]);

      const upcoming = await jsonReq(app.base, new Jar(), 'GET', '/api/events?limit=60&upcoming=true');
      assert.strictEqual(upcoming.res.status, 200, upcoming.text);
      assert.strictEqual(upcoming.data.total, 1);
      assert.deepStrictEqual(upcoming.data.events.map((event) => event.id), [2]);

      const paged = await jsonReq(app.base, admin, 'GET', '/api/events?page=2&limit=1');
      assert.strictEqual(paged.res.status, 200, paged.text);
      assert.strictEqual(paged.data.page, 2);
      assert.strictEqual(paged.data.limit, 1);
      assert.strictEqual(paged.data.total, 3);
      assert.strictEqual(paged.data.events.length, 1);
      assert.strictEqual(paged.data.events[0].id, 2);
    } finally {
      await app.close();
    }
  });

  await test('InsForge events schema maps live columns and keeps the original listing response and filters', async () => {
    const { pool } = makePgMemPool(INSFORGE_SCHEMA);
    const app = await startApp(pool);
    try {
      const anon = await jsonReq(app.base, new Jar(), 'GET', '/api/events?limit=60');
      assert.strictEqual(anon.res.status, 200, anon.text);
      assertTopLevelShape(anon.data, 'InsForge anonymous limit=60');
      assert.strictEqual(anon.data.page, 1);
      assert.strictEqual(anon.data.limit, 60);
      assert.strictEqual(anon.data.total, 2);
      assert.deepStrictEqual(anon.data.events.map((event) => String(event.id)), ['10', '20']);

      const first = anon.data.events[0];
      assertEventShape(first, 'InsForge first event');
      assert.strictEqual(first.title, 'Alpha Seminar');
      assert.strictEqual(first.description, 'alpha conference');
      assert.strictEqual(first.venue, 'Hall A');
      assert.strictEqual(first.category, 'Tech', 'category must come from categories.category_name');
      assertUtcDateTime(first.starts_at, '2026-01-02T09:30:00.000Z', 'InsForge starts_at');
      assertUtcDateTime(first.ends_at, '2026-01-02T17:45:00.000Z', 'InsForge ends_at');
      assertUtcDateTime(first.registration_deadline, '2025-12-31T00:00:00.000Z', 'InsForge registration_deadline');
      assert.strictEqual(first.capacity, 10);
      assert.strictEqual(String(first.organizer_id), '2', 'organizer must come from organizer_events');
      assert.strictEqual(first.status, 'Published');
      assert.strictEqual(first.image_path, '/uploads/alpha.png', 'image_path must come from poster');
      assert.strictEqual(first.organizer_name, 'Organizer User', 'organizer name must come through organizer_events');
      assert.strictEqual(first.registered_count, 1, 'Cancelled registration must be excluded');
      assert.strictEqual(first.seats_left, 9);

      const second = anon.data.events[1];
      assert.strictEqual(second.category, 'General');
      assert.strictEqual(second.image_path, null);
      assert.strictEqual(second.organizer_name, null);
      assert.strictEqual(second.registered_count, 1);
      assert.strictEqual(second.seats_left, 4);

      const student = await sessionFor(app.base, 'student');
      const studentRes = await jsonReq(app.base, student, 'GET', '/api/events?limit=60');
      assert.strictEqual(studentRes.res.status, 200, studentRes.text);
      assert.strictEqual(studentRes.data.total, 2, 'students must remain published-only');
      assert.deepStrictEqual(studentRes.data.events.map((event) => String(event.id)), ['10', '20']);

      const admin = await sessionFor(app.base, 'admin');
      const adminRes = await jsonReq(app.base, admin, 'GET', '/api/events?limit=60');
      assert.strictEqual(adminRes.res.status, 200, adminRes.text);
      assert.strictEqual(adminRes.data.total, 3, 'admins must see Draft events too');
      assert.deepStrictEqual(adminRes.data.events.map((event) => String(event.id)), ['10', '20', '30']);

      const organizer = await sessionFor(app.base, 'organizer');
      const organizerRes = await jsonReq(app.base, organizer, 'GET', '/api/events?limit=60');
      assert.strictEqual(organizerRes.res.status, 200, organizerRes.text);
      assert.strictEqual(organizerRes.data.total, 3, 'organizer listing behavior must remain unchanged');
      const mapped = organizerRes.data.events.find((event) => String(event.id) === '10');
      assert.strictEqual(mapped.organizer_name, 'Organizer User');

      const byCategory = await jsonReq(app.base, new Jar(), 'GET', '/api/events?limit=60&category=Tech');
      assert.strictEqual(byCategory.res.status, 200, byCategory.text);
      assert.strictEqual(byCategory.data.total, 1);
      assert.deepStrictEqual(byCategory.data.events.map((event) => String(event.id)), ['10']);

      const bySearch = await jsonReq(app.base, new Jar(), 'GET', '/api/events?limit=60&search=ALPHA');
      assert.strictEqual(bySearch.res.status, 200, bySearch.text);
      assert.strictEqual(bySearch.data.total, 1);
      assert.deepStrictEqual(bySearch.data.events.map((event) => String(event.id)), ['10']);

      const byDate = await jsonReq(app.base, new Jar(), 'GET', '/api/events?limit=60&date=2026-01-02');
      assert.strictEqual(byDate.res.status, 200, byDate.text);
      assert.strictEqual(byDate.data.total, 1);
      assert.deepStrictEqual(byDate.data.events.map((event) => String(event.id)), ['10']);

      const upcoming = await jsonReq(app.base, new Jar(), 'GET', '/api/events?limit=60&upcoming=true');
      assert.strictEqual(upcoming.res.status, 200, upcoming.text);
      assert.strictEqual(upcoming.data.total, 1);
      assert.deepStrictEqual(upcoming.data.events.map((event) => String(event.id)), ['20']);

      const paged = await jsonReq(app.base, admin, 'GET', '/api/events?page=2&limit=1');
      assert.strictEqual(paged.res.status, 200, paged.text);
      assert.strictEqual(paged.data.page, 2);
      assert.strictEqual(paged.data.limit, 1);
      assert.strictEqual(paged.data.total, 3);
      assert.strictEqual(paged.data.events.length, 1);
      assert.strictEqual(String(paged.data.events[0].id), '20');
    } finally {
      await app.close();
    }
  });

  await test('canonical event detail accepts numeric ids and encoded titles with safe authorization', async () => {
    const { pool } = makePgMemPool(CANONICAL_SCHEMA);
    const app = await startApp(pool);
    try {
      const anon = new Jar();
      const specialTitle = 'Beta & Workshop?';
      const specialRes = await jsonReq(app.base, anon, 'GET', `/api/events/${encodeURIComponent(specialTitle)}`);
      assert.strictEqual(specialRes.res.status, 200, specialRes.text);
      assert.deepStrictEqual(Object.keys(specialRes.data).sort(), ['event']);
      assertEventShape(specialRes.data.event, 'canonical special-character title detail');
      assert.strictEqual(specialRes.data.event.id, 2);
      assert.strictEqual(specialRes.data.event.title, specialTitle);
      assert.strictEqual(specialRes.data.event.status, 'published');
      assert.strictEqual(specialRes.data.event.registered_count, 1, 'Attended must be counted');
      assert.strictEqual(specialRes.data.event.seats_left, 4);

      const numericRes = await jsonReq(app.base, anon, 'GET', '/api/events/1');
      assert.strictEqual(numericRes.res.status, 200, numericRes.text);
      assert.strictEqual(numericRes.data.event.id, 1);
      assert.strictEqual(numericRes.data.event.registered_count, 1, 'Cancelled must be excluded');
      assert.strictEqual(numericRes.data.event.seats_left, 9);

      const admin = await sessionFor(app.base, 'admin');
      const cloudPath = `/api/events/${encodeURIComponent('Cloud Computing Bootcamp')}`;
      const adminDraftRes = await jsonReq(app.base, admin, 'GET', cloudPath);
      assert.strictEqual(adminDraftRes.res.status, 200, adminDraftRes.text);
      assertEventShape(adminDraftRes.data.event, 'canonical Cloud Computing Bootcamp detail');
      assert.strictEqual(adminDraftRes.data.event.id, 3);
      assert.strictEqual(adminDraftRes.data.event.title, 'Cloud Computing Bootcamp');
      assert.strictEqual(adminDraftRes.data.event.status, 'draft');
      assert.strictEqual(adminDraftRes.data.event.organizer_name, 'Organizer User');

      const caseInsensitiveRes = await jsonReq(app.base, admin, 'GET', `/api/events/${encodeURIComponent('cloud computing bootcamp')}`);
      assert.strictEqual(caseInsensitiveRes.res.status, 200, caseInsensitiveRes.text);
      assert.strictEqual(caseInsensitiveRes.data.event.id, 3);

      const organizer = await sessionFor(app.base, 'organizer');
      const organizerRes = await jsonReq(app.base, organizer, 'GET', cloudPath);
      assert.strictEqual(organizerRes.res.status, 200, organizerRes.text);
      assert.strictEqual(organizerRes.data.event.id, 3);

      const student = await sessionFor(app.base, 'student');
      const studentRes = await jsonReq(app.base, student, 'GET', cloudPath);
      assert.strictEqual(studentRes.res.status, 404, studentRes.text);
      const anonDraftRes = await jsonReq(app.base, new Jar(), 'GET', cloudPath);
      assert.strictEqual(anonDraftRes.res.status, 404, anonDraftRes.text);

      const unknownRes = await jsonReq(app.base, anon, 'GET', `/api/events/${encodeURIComponent('No Such Event')}`);
      assert.strictEqual(unknownRes.res.status, 404, unknownRes.text);
      const invalidRes = await jsonReq(app.base, anon, 'GET', '/api/events/1.5');
      assert.strictEqual(invalidRes.res.status, 400, invalidRes.text);
      assert.strictEqual(invalidRes.data.error, 'Invalid event id');
    } finally {
      await app.close();
    }
  });

  await test('InsForge event detail accepts the Cloud Computing title and encoded special characters', async () => {
    const { pool } = makePgMemPool(INSFORGE_SCHEMA);
    const app = await startApp(pool);
    try {
      const anon = new Jar();
      const specialTitle = 'Beta & Workshop?';
      const specialRes = await jsonReq(app.base, anon, 'GET', `/api/events/${encodeURIComponent(specialTitle)}`);
      assert.strictEqual(specialRes.res.status, 200, specialRes.text);
      assert.deepStrictEqual(Object.keys(specialRes.data).sort(), ['event']);
      assertEventShape(specialRes.data.event, 'InsForge special-character title detail');
      assert.strictEqual(String(specialRes.data.event.id), '20');
      assert.strictEqual(specialRes.data.event.title, specialTitle);
      assert.strictEqual(specialRes.data.event.category, 'General');
      assert.strictEqual(specialRes.data.event.status, 'Published');
      assert.strictEqual(specialRes.data.event.registered_count, 1);
      assert.strictEqual(specialRes.data.event.seats_left, 4);
      assertUtcDateTime(specialRes.data.event.starts_at, '2099-06-01T10:00:00.000Z', 'InsForge detail starts_at');

      const numericRes = await jsonReq(app.base, anon, 'GET', '/api/events/10');
      assert.strictEqual(numericRes.res.status, 200, numericRes.text);
      assert.strictEqual(String(numericRes.data.event.id), '10');
      assert.strictEqual(numericRes.data.event.category, 'Tech');
      assert.strictEqual(numericRes.data.event.organizer_name, 'Organizer User');
      assert.strictEqual(numericRes.data.event.registered_count, 1, 'Cancelled must be excluded');
      assert.strictEqual(numericRes.data.event.seats_left, 9);

      const admin = await sessionFor(app.base, 'admin');
      const cloudPath = `/api/events/${encodeURIComponent('Cloud Computing Bootcamp')}`;
      const adminDraftRes = await jsonReq(app.base, admin, 'GET', cloudPath);
      assert.strictEqual(adminDraftRes.res.status, 200, adminDraftRes.text);
      assertEventShape(adminDraftRes.data.event, 'InsForge Cloud Computing Bootcamp detail');
      assert.strictEqual(String(adminDraftRes.data.event.id), '30');
      assert.strictEqual(adminDraftRes.data.event.title, 'Cloud Computing Bootcamp');
      assert.strictEqual(adminDraftRes.data.event.status, 'Draft');
      assert.strictEqual(String(adminDraftRes.data.event.organizer_id), '2');
      assert.strictEqual(adminDraftRes.data.event.organizer_name, 'Organizer User');
      assert.strictEqual(adminDraftRes.data.event.image_path, null);

      const organizer = await sessionFor(app.base, 'organizer');
      const organizerRes = await jsonReq(app.base, organizer, 'GET', cloudPath);
      assert.strictEqual(organizerRes.res.status, 200, organizerRes.text);
      assert.strictEqual(String(organizerRes.data.event.id), '30');

      const student = await sessionFor(app.base, 'student');
      const studentRes = await jsonReq(app.base, student, 'GET', cloudPath);
      assert.strictEqual(studentRes.res.status, 404, studentRes.text);
      const anonDraftRes = await jsonReq(app.base, new Jar(), 'GET', cloudPath);
      assert.strictEqual(anonDraftRes.res.status, 404, anonDraftRes.text);

      const unknownRes = await jsonReq(app.base, anon, 'GET', `/api/events/${encodeURIComponent('No Such Event')}`);
      assert.strictEqual(unknownRes.res.status, 404, unknownRes.text);
      const invalidRes = await jsonReq(app.base, anon, 'GET', '/api/events/1.5');
      assert.strictEqual(invalidRes.res.status, 400, invalidRes.text);
      assert.strictEqual(invalidRes.data.error, 'Invalid event id');
    } finally {
      await app.close();
    }
  });
}

run().then(() => {
  console.log('events schema integration tests passed');
}).catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
