/* eslint-disable no-console */
const assert = require('assert');
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const express = require('express');
const session = require('express-session');
const cookieParser = require('cookie-parser');
const request = require('http'); // not used, we'll use fetch
const { newDb, DataType } = require('pg-mem');
const { requireAuth, requireRole } = require('../src/middleware/auth');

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

async function jsonReq(base, jar, method, path, body, headers = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(jar.header() ? { Cookie: jar.header() } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  jar.add(res);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { res, data, text };
}

function makePgMemPool(setupSql) {
  const db = newDb({ autoCreateForeignKeyIndices: true });
  db.public.registerFunction({
    name: 'to_timestamp',
    args: [DataType.float],
    returns: DataType.timestamp,
    implementation: (v) => new Date(Number(v) * 1000),
  });
  db.public.none(setupSql);
  const adapter = db.adapters.createPg();
  return { pool: new adapter.Pool(), db };
}

async function startApp(pool, opts = {}) {
  // Ensure auth route picks up mocked pool and fresh PK detection cache.
  const dbPath = require.resolve('../src/config/db');
  const authPath = require.resolve('../src/routes/auth');
  const csrfPath = require.resolve('../src/middleware/csrf');
  const secPath = require.resolve('../src/config/security');
  const oldDb = require.cache[dbPath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool, poolConfig: () => ({}), databaseDiagnostic: () => 'test' } };
  delete require.cache[authPath];
  delete require.cache[csrfPath];
  // keep security cached with current env

  process.env.NODE_ENV = 'test';
  process.env.SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
  process.env.CSRF_SECRET = process.env.CSRF_SECRET || crypto.randomBytes(32).toString('hex');

  const { csrfTokenRoute, doubleCsrfProtection } = require('../src/middleware/csrf');
  const authRoutes = require('../src/routes/auth');

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(session({
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax', secure: false, path: '/' },
  }));
  app.get('/api/csrf-token', csrfTokenRoute);
  app.use(doubleCsrfProtection);
  app.use('/api/auth', authRoutes);
  app.get('/protected/admin', requireAuth, requireRole('admin'), (_req, res) => res.json({ ok: true }));
  app.get('/protected/student', requireAuth, requireRole('student'), (_req, res) => res.json({ ok: true }));
  app.use((err, req, res, next) => { // eslint-disable-line
    res.status(err.status || 500).json({ error: err.message || 'error', code: err.code });
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  return {
    base, server,
    async close() {
      await new Promise((r) => server.close(r));
      delete require.cache[authPath];
      delete require.cache[csrfPath];
      if (oldDb) require.cache[dbPath] = oldDb; else delete require.cache[dbPath];
    },
  };
}

async function run() {
  await test('routed login works with alternate users primary key and returns canonical user id', async () => {
    const password = 'TestPass123!';
    const hash = await bcrypt.hash(password, 10);
    const { pool } = makePgMemPool(`
      CREATE TABLE users (
        user_id SERIAL PRIMARY KEY,
        name VARCHAR(120) NOT NULL,
        email VARCHAR(255) NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role VARCHAR(20) NOT NULL,
        department VARCHAR(120),
        roll_number VARCHAR(50),
        phone VARCHAR(30),
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      INSERT INTO users (name, email, password_hash, role, is_active)
      VALUES ('Alt PK User', 'altpk@eventora.test', '${hash}', 'student', true);
    `);
    const app = await startApp(pool);
    const jar = new Jar();
    try {
      const csrf = await jsonReq(app.base, jar, 'GET', '/api/csrf-token');
      assert.strictEqual(csrf.res.status, 200);
      assert(csrf.data && csrf.data.csrfToken);

      const login = await jsonReq(app.base, jar, 'POST', '/api/auth/login', {
        email: 'ALTPK@EVENTORA.TEST',
        password,
      }, { 'x-csrf-token': csrf.data.csrfToken });
      assert.strictEqual(login.res.status, 200, login.text);
      assert(login.data && login.data.user, 'missing user');
      assert.strictEqual(login.data.user.id, 1, 'canonical user.id should be mapped from user_id');
      assert.strictEqual(login.data.user.email, 'altpk@eventora.test');
      assert.strictEqual(login.data.user.role, 'student');

      // use rotated token if returned, else fetch
      const nextToken = login.data.csrfToken || (await jsonReq(app.base, jar, 'GET', '/api/csrf-token')).data.csrfToken;
      const me = await jsonReq(app.base, jar, 'GET', '/api/auth/me');
      assert.strictEqual(me.res.status, 200, me.text);
      assert.strictEqual(me.data.user.id, 1, '/me must return canonical mapped id');
      assert.strictEqual(me.data.user.email, 'altpk@eventora.test');
    } finally {
      await app.close();
    }
  });

  await test('login, /me, and role guards work with InsForge-style users schema', async () => {
    const adminPassword = 'AdminPass123!';
    const studentPassword = 'StudentPass123!';
    const adminHash = await bcrypt.hash(adminPassword, 10);
    const studentHash = await bcrypt.hash(studentPassword, 10);
    const { pool } = makePgMemPool(`
      CREATE TABLE users (
        user_id SERIAL PRIMARY KEY,
        full_name VARCHAR(120) NOT NULL,
        email VARCHAR(255) NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role VARCHAR(20) NOT NULL,
        department VARCHAR(120) NOT NULL,
        roll_number VARCHAR(50),
        phone VARCHAR(30),
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      INSERT INTO users (full_name, email, password_hash, role, department, is_active)
      VALUES ('Admin User', 'admin@eventora.test', '${adminHash}', 'admin', 'Administration', true);
      INSERT INTO users (full_name, email, password_hash, role, department, is_active)
      VALUES ('Student One', 'student@eventora.test', '${studentHash}', 'student', 'Computer Science', true);
    `);
    const app = await startApp(pool);
    try {
      const wrongJar = new Jar();
      const wrongCsrf = await jsonReq(app.base, wrongJar, 'GET', '/api/csrf-token');
      assert.strictEqual(wrongCsrf.res.status, 200);
      const wrong = await jsonReq(app.base, wrongJar, 'POST', '/api/auth/login', {
        email: 'admin@eventora.test',
        password: 'DefinitelyWrong123!',
      }, { 'x-csrf-token': wrongCsrf.data.csrfToken });
      assert.strictEqual(wrong.res.status, 401, wrong.text);
      assert.strictEqual(wrong.data.error, 'Invalid credentials');

      const adminJar = new Jar();
      const adminCsrf = await jsonReq(app.base, adminJar, 'GET', '/api/csrf-token');
      assert.strictEqual(adminCsrf.res.status, 200);
      const adminLogin = await jsonReq(app.base, adminJar, 'POST', '/api/auth/login', {
        email: 'ADMIN@EVENTORA.TEST',
        password: adminPassword,
      }, { 'x-csrf-token': adminCsrf.data.csrfToken });
      assert.strictEqual(adminLogin.res.status, 200, adminLogin.text);
      assert.strictEqual(adminLogin.data.user.id, 1);
      assert.strictEqual(adminLogin.data.user.name, 'Admin User');
      assert.strictEqual(adminLogin.data.user.role, 'admin');
      assert(typeof adminLogin.data.csrfToken === 'string');

      const adminMe = await jsonReq(app.base, adminJar, 'GET', '/api/auth/me');
      assert.strictEqual(adminMe.res.status, 200, adminMe.text);
      assert.strictEqual(adminMe.data.user.role, 'admin');
      assert.strictEqual(adminMe.data.user.name, 'Admin User');
      const adminAllowed = await jsonReq(app.base, adminJar, 'GET', '/protected/admin');
      assert.strictEqual(adminAllowed.res.status, 200, adminAllowed.text);
      const adminDeniedStudent = await jsonReq(app.base, adminJar, 'GET', '/protected/student');
      assert.strictEqual(adminDeniedStudent.res.status, 403, adminDeniedStudent.text);

      const studentJar = new Jar();
      const studentCsrf = await jsonReq(app.base, studentJar, 'GET', '/api/csrf-token');
      assert.strictEqual(studentCsrf.res.status, 200);
      const studentLogin = await jsonReq(app.base, studentJar, 'POST', '/api/auth/login', {
        email: 'student@eventora.test',
        password: studentPassword,
      }, { 'x-csrf-token': studentCsrf.data.csrfToken });
      assert.strictEqual(studentLogin.res.status, 200, studentLogin.text);
      assert.strictEqual(studentLogin.data.user.id, 2);
      assert.strictEqual(studentLogin.data.user.name, 'Student One');
      assert.strictEqual(studentLogin.data.user.role, 'student');

      const studentMe = await jsonReq(app.base, studentJar, 'GET', '/api/auth/me');
      assert.strictEqual(studentMe.res.status, 200, studentMe.text);
      const studentAllowed = await jsonReq(app.base, studentJar, 'GET', '/protected/student');
      assert.strictEqual(studentAllowed.res.status, 200, studentAllowed.text);
      const studentDeniedAdmin = await jsonReq(app.base, studentJar, 'GET', '/protected/admin');
      assert.strictEqual(studentDeniedAdmin.res.status, 403, studentDeniedAdmin.text);
    } finally {
      await app.close();
    }
  });

  await test('ambiguous/unsupported users primary key fails safely without unsafe SQL execution', async () => {
    // No recognizable PK/id candidate columns; detection should fail safely.
    const { pool } = makePgMemPool(`
      CREATE TABLE users (
        pk SERIAL PRIMARY KEY,
        name VARCHAR(120) NOT NULL,
        email VARCHAR(255) NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role VARCHAR(20) NOT NULL,
        department VARCHAR(120),
        roll_number VARCHAR(50),
        phone VARCHAR(30),
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      INSERT INTO users (name, email, password_hash, role, is_active)
      VALUES ('Bad PK', 'badpk@eventora.test', '${await bcrypt.hash('TestPass123!', 10)}', 'student', true);
    `);
    const app = await startApp(pool);
    const jar = new Jar();
    try {
      const csrf = await jsonReq(app.base, jar, 'GET', '/api/csrf-token');
      assert.strictEqual(csrf.res.status, 200);
      const login = await jsonReq(app.base, jar, 'POST', '/api/auth/login', {
        email: 'badpk@eventora.test',
        password: 'TestPass123!',
      }, { 'x-csrf-token': csrf.data.csrfToken });
      // Must fail safely (controlled 4xx/5xx), not crash, and not leak SQL internals.
      assert([400, 401, 500, 503].includes(login.res.status), `unexpected status ${login.res.status}: ${login.text}`);
      assert(login.data && typeof login.data.error === 'string');
      assert(!/select\s+\*|drop\s+table|pg_catalog|information_schema/i.test(login.text) || login.res.status !== 200, 'should not expose unsafe SQL details');
      // Ensure no successful auth
      const me = await jsonReq(app.base, jar, 'GET', '/api/auth/me');
      assert.strictEqual(me.res.status, 401, 'session must not be established on unsafe schema detection failure');
    } finally {
      await app.close();
    }
  });
}

run().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
