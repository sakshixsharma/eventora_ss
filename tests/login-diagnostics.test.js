/* eslint-disable no-console */
const assert = require('assert');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const cookieParser = require('cookie-parser');
const { stageDiagnostic, stageError } = require('../src/utils/safe-diagnostics');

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

async function withCapturedLogs(fn) {
  const logs = [];
  const originalError = console.error;
  const originalWarn = console.warn;
  console.error = (...args) => logs.push(args.map(String).join(' '));
  console.warn = (...args) => logs.push(args.map(String).join(' '));
  try {
    const value = await fn();
    return { value, logs };
  } finally {
    console.error = originalError;
    console.warn = originalWarn;
  }
}

async function startApp(pool) {
  const dbPath = require.resolve('../src/config/db');
  const authPath = require.resolve('../src/routes/auth');
  const csrfPath = require.resolve('../src/middleware/csrf');
  const oldDb = require.cache[dbPath];
  const oldAuth = require.cache[authPath];
  const oldCsrf = require.cache[csrfPath];

  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: { pool },
  };
  delete require.cache[authPath];
  delete require.cache[csrfPath];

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
  app.use((err, _req, res, _next) => { // eslint-disable-line no-unused-vars
    res.status(err.status || 500).json({ error: err.message || 'error', code: err.code });
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();

  return {
    base: `http://127.0.0.1:${port}`,
    server,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      delete require.cache[authPath];
      delete require.cache[csrfPath];
      if (oldDb) require.cache[dbPath] = oldDb; else delete require.cache[dbPath];
      if (oldAuth) require.cache[authPath] = oldAuth;
      if (oldCsrf) require.cache[csrfPath] = oldCsrf;
    },
  };
}

const COLUMN_ROWS = [
  { column_name: 'id' },
  { column_name: 'name' },
  { column_name: 'email' },
  { column_name: 'password_hash' },
  { column_name: 'role' },
  { column_name: 'is_active' },
  { column_name: 'created_at' },
];

function assertSafeLogs(logs, forbidden) {
  assert(logs.length > 0, 'expected at least one diagnostic log');
  for (const line of logs) {
    assert.match(line, /^stage=[^ ]+ code=[^ ]+ category=[^ ]+$/, `unexpected log format: ${line}`);
    assert(!/message=|name=|stack=|at\s+\//.test(line), `log leaked message/stack: ${line}`);
    for (const value of forbidden) {
      assert(!line.includes(value), `log leaked sensitive value: ${value}`);
    }
  }
}

async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}`);
    throw err;
  }
}

async function run() {
  await test('stage diagnostic emits only stage, code, and category', () => {
    const secret = 'supersecret-db-password';
    const err = new Error(`connect failed ${secret} postgresql://user:pw@db.example.com/appdb`);
    err.code = 'ECONNREFUSED';
    const line = stageDiagnostic('login.test', err);
    assert.strictEqual(line, 'stage=login.test code=ECONNREFUSED category=connectivity_error');
    assert(!line.includes(secret));
    assert(!line.includes('postgresql://'));

    const tagged = stageError('schema.columns', 'USERS_TABLE_NOT_FOUND', 'Users table not found');
    assert.strictEqual(stageDiagnostic('schema.columns', tagged), 'stage=schema.columns code=USERS_TABLE_NOT_FOUND category=schema_error');
  });

  await test('schema column detection failure logs stage without message or email', async () => {
    const secret = 'SUPERSECRET-SCHEMA-VALUE';
    const dbError = new Error(`permission denied for table users ${secret}`);
    dbError.code = '42501';
    const pool = {
      query: async (sql) => {
        if (sql.includes('information_schema.columns')) throw dbError;
        return { rows: [], rowCount: 0 };
      },
    };
    const app = await startApp(pool);
    const jar = new Jar();
    try {
      const csrf = await jsonReq(app.base, jar, 'GET', '/api/csrf-token');
      assert.strictEqual(csrf.res.status, 200);
      const { value, logs } = await withCapturedLogs(async () => jsonReq(
        app.base,
        jar,
        'POST',
        '/api/auth/login',
        { email: 'alice@eventora.test', password: 'NotARealPassword123!' },
        { 'x-csrf-token': csrf.data.csrfToken }
      ));
      assert.strictEqual(value.res.status, 500, value.text);
      assert(logs.some((line) => line.includes('stage=schema.columns') && line.includes('code=42501') && line.includes('category=database_error')), logs.join('\n'));
      assertSafeLogs(logs, [secret, 'alice@eventora.test', 'permission denied', 'postgresql://']);
    } finally {
      await app.close();
    }
  });

  await test('user lookup failure logs stage and PK metadata query is table-scoped', async () => {
    const secret = 'SUPERSECRET-LOOKUP-VALUE';
    const pkSqls = [];
    const dbError = new Error(`select failed ${secret}`);
    dbError.code = '42601';
    const pool = {
      query: async (sql, params) => {
        if (sql.includes('information_schema.columns')) {
          return { rows: COLUMN_ROWS, rowCount: COLUMN_ROWS.length };
        }
        if (sql.includes('table_constraints') && sql.includes('PRIMARY KEY')) {
          pkSqls.push(sql);
          return { rows: [{ column_name: 'id' }], rowCount: 1 };
        }
        if (sql.includes('FROM users') && sql.includes('LOWER(email)')) {
          assert(Array.isArray(params));
          throw dbError;
        }
        return { rows: [], rowCount: 0 };
      },
    };
    const app = await startApp(pool);
    const jar = new Jar();
    try {
      const csrf = await jsonReq(app.base, jar, 'GET', '/api/csrf-token');
      assert.strictEqual(csrf.res.status, 200);
      const { value, logs } = await withCapturedLogs(async () => jsonReq(
        app.base,
        jar,
        'POST',
        '/api/auth/login',
        { email: 'bob@eventora.test', password: 'NotARealPassword123!' },
        { 'x-csrf-token': csrf.data.csrfToken }
      ));
      assert.strictEqual(value.res.status, 500, value.text);
      assert.strictEqual(pkSqls.length, 1, 'primary key metadata query should run once');
      assert.match(pkSqls[0], /tc\.table_name\s*=\s*kcu\.table_name/, 'PK join must be scoped by table name');
      assert(logs.some((line) => line.includes('stage=user.lookup') && line.includes('code=42601') && line.includes('category=database_error')), logs.join('\n'));
      assertSafeLogs(logs, [secret, 'bob@eventora.test', 'select failed', 'postgresql://']);
    } finally {
      await app.close();
    }
  });
}

run().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
