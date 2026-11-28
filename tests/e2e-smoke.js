/*
 * End-to-end smoke test against a real HTTP server in production mode.
 * DATABASE_URL from the environment is used if present; when it is not
 * reachable, set EVENTORA_USE_PGMEM=1 to use the pg-mem test shim instead.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const results = [];
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eventora-e2e-'));
const snapshot = path.join(tmpDir, 'pgmem-snapshot.json');
const serverLog = path.join(tmpDir, 'server.log');
const shim = path.join(root, 'tests', 'pg-mem-shim.js');
const suffix = Date.now().toString().slice(-6);
const seedPassword = process.env.SEED_PASSWORD || 'E2eTestPass123!';
const sessionSecret = crypto.randomBytes(32).toString('hex');
const csrfSecret = crypto.randomBytes(32).toString('hex');
let uploadedFile = null;
let uploadedImagePath = null;
let server = null;
let base = '';
let usePgMem = process.env.EVENTORA_USE_PGMEM === '1';

async function databaseReachable() {
  if (!process.env.DATABASE_URL) return false;
  const { Client } = require('pg');
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 1500,
  });
  try {
    await client.connect();
    return true;
  } catch (err) {
    console.log(`DATABASE_URL is not reachable (${err.code || 'connection error'}); using pg-mem for smoke tests.`);
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function testEnv(port) {
  return {
    ...process.env,
    NODE_ENV: 'production',
    PORT: String(port),
    DATABASE_URL: process.env.DATABASE_URL || 'postgresql://unused:unused@127.0.0.1:1/unused',
    PGSSLMODE: process.env.PGSSLMODE || 'disable',
    SESSION_SECRET: sessionSecret,
    CSRF_SECRET: csrfSecret,
    SEED_PASSWORD: seedPassword,
    COOKIE_SECURE: 'false',
    CLIENT_ORIGIN: `http://127.0.0.1:${port}`,
    EVENTORA_PGMEM_FILE: snapshot,
    NODE_OPTIONS: usePgMem ? `--require ${shim}` : '',
  };
}

function runCommand(command, args, env) {
  const result = spawnSync(command, args, { cwd: root, env, encoding: 'utf8' });
  if (result.status !== 0) {
    console.error(`${command} ${args.join(' ')} failed:`);
    if (result.error) console.error(result.error.message);
    console.error((result.stdout || '').slice(-3000));
    console.error((result.stderr || '').slice(-3000));
    throw new Error(`${command} ${args.join(' ')} exited with ${result.status}`);
  }
  return result.stdout || '';
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function check(name, fn) {
  try {
    await fn();
    results.push({ name, status: 'PASS' });
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push({ name, status: 'FAIL', error: err.message });
    console.error(`FAIL  ${name}: ${err.message}`);
  }
}

class Client {
  constructor(url) {
    this.base = url;
    this.cookies = new Map();
    this.csrf = null;
  }

  storeCookies(response) {
    const list = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')] : []);
    for (const item of list) {
      const [pair] = item.split(';');
      const at = pair.indexOf('=');
      if (at < 0) continue;
      const key = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      if (!value || /expires=Thu, 01 Jan 1970/i.test(item)) this.cookies.delete(key);
      else this.cookies.set(key, value);
    }
  }

  cookieHeader() {
    return [...this.cookies].map(([key, value]) => `${key}=${value}`).join('; ');
  }

  async request(urlPath, options = {}) {
    const headers = new Headers(options.headers || {});
    const cookies = this.cookieHeader();
    if (cookies) headers.set('cookie', cookies);
    const response = await fetch(this.base + urlPath, { ...options, headers, redirect: 'manual' });
    this.storeCookies(response);
    return response;
  }

  async json(urlPath, options = {}) {
    const response = await this.request(urlPath, options);
    let data = null;
    try { data = await response.json(); } catch { data = null; }
    return { response, data };
  }

  async refreshCsrf() {
    const { response, data } = await this.json('/api/csrf-token');
    assert(response.ok && data?.csrfToken, `CSRF fetch failed (${response.status})`);
    this.csrf = data.csrfToken;
    return this.csrf;
  }

  async unsafe(method, urlPath, payload, options = {}) {
    if (!this.csrf) await this.refreshCsrf();
    const send = async (token) => {
      const headers = new Headers(options.headers || {});
      headers.set('x-csrf-token', token);
      let body = payload;
      if (payload && !(payload instanceof FormData) && !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
        body = JSON.stringify(payload);
      }
      return this.request(urlPath, { ...options, method, headers, body });
    };
    let response = await send(this.csrf);
    if (response.status === 403) {
      let data = null;
      try { data = await response.clone().json(); } catch { data = null; }
      if (/csrf/i.test(String(data?.error || ''))) {
        this.csrf = null;
        response = await send(await this.refreshCsrf());
      }
    }
    return response;
  }

  async login(email) {
    const response = await this.unsafe('POST', '/api/auth/login', { email, password: seedPassword });
    assert(response.status === 200, `login failed for ${email} (${response.status})`);
    this.csrf = null;
    await this.refreshCsrf();
  }
}

async function waitForHealth(url) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const response = await fetch(`${url}/health`);
      if (response.status === 200) return;
    } catch { /* not ready yet */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('server did not become healthy');
}

function stopServer() {
  if (!server || server.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    server.kill('SIGTERM');
  }
}

async function main() {
  if (!usePgMem) usePgMem = !(await databaseReachable());
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const env = testEnv(port);

  check('db:init and db:seed complete', () => {
    runCommand('node', [path.join(root, 'db', 'init.js')], env);
    runCommand('node', [path.join(root, 'db', 'seed.js')], env);
    assert(fs.existsSync(snapshot), 'test database snapshot was not created');
  });

  if (results.some((r) => r.status === 'FAIL')) return;

  server = spawn('node', [path.join(root, 'server.js')], {
    cwd: root,
    env,
    stdio: ['ignore', fs.openSync(serverLog, 'a'), fs.openSync(serverLog, 'a')],
  });
  await waitForHealth(base);

  const anon = new Client(base);
  const student = new Client(base);
  const student2 = new Client(base);
  const organizer = new Client(base);
  const admin = new Client(base);

  let eventId;
  let registrationId;
  let oldToken;
  let newToken;
  let registrationCode;
  uploadedImagePath = null;

  await check('GET /health returns 200', async () => {
    const response = await fetch(`${base}/health`);
    assert(response.status === 200, `status ${response.status}`);
    const data = await response.json();
    assert(data.status === 'ok', 'unexpected health payload');
  });

  await check('CSRF token endpoint issues token and cookie', async () => {
    await anon.refreshCsrf();
    assert(anon.cookies.has('eventora.x-csrf-token'), 'CSRF cookie missing');
  });

  await check('POST without x-csrf-token is rejected with 403', async () => {
    const response = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'student1@eventora.edu', password: seedPassword }),
    });
    assert(response.status === 403, `status ${response.status}`);
  });

  await check('seeded student logs in and /api/auth/me returns student', async () => {
    await student.login('student1@eventora.edu');
    const { response, data } = await student.json('/api/auth/me');
    assert(response.status === 200, `status ${response.status}`);
    assert(data.user.role === 'student', `role ${data.user.role}`);
  });

  await check('login accepts email case/whitespace normalization', async () => {
    const c = new Client(base);
    const response = await c.unsafe('POST', '/api/auth/login', { email: '  STUDENT1@EVENTORA.EDU  ', password: seedPassword });
    const data = await response.json().catch(() => null);
    assert(response.status === 200, `status ${response.status}: ${data?.error || ''}`);
    assert(data?.user?.email === 'student1@eventora.edu', `email ${data?.user?.email}`);
  });

  await check('invalid password returns 401 and does not create session', async () => {
    const c = new Client(base);
    const response = await c.unsafe('POST', '/api/auth/login', { email: 'student1@eventora.edu', password: 'WrongPassword123!' });
    assert(response.status === 401, `status ${response.status}`);
    const me = await c.json('/api/auth/me');
    assert(me.response.status === 401, `me status ${me.response.status}`);
  });

  await check('unknown email returns 401', async () => {
    const c = new Client(base);
    const response = await c.unsafe('POST', '/api/auth/login', { email: 'missing-user@eventora.edu', password: seedPassword });
    assert(response.status === 401, `status ${response.status}`);
  });

  await check('inactive account returns 401', async () => {
    const adminClient = new Client(base);
    await adminClient.login('admin@eventora.edu');
    const created = await adminClient.unsafe('POST', '/api/users', {
      name: 'Inactive User',
      email: `inactive${suffix}@eventora.edu`,
      password: seedPassword,
      role: 'student',
    });
    const createdData = await created.json().catch(() => null);
    assert(created.status === 201, `create status ${created.status}: ${createdData?.error || ''}`);
    const deactivated = await adminClient.unsafe('PUT', `/api/users/${createdData.user.id}`, { is_active: false });
    const deactivatedData = await deactivated.json().catch(() => null);
    assert(deactivated.status === 200, `deactivate status ${deactivated.status}: ${deactivatedData?.error || ''}`);
    const c = new Client(base);
    const response = await c.unsafe('POST', '/api/auth/login', { email: `inactive${suffix}@eventora.edu`, password: seedPassword });
    assert(response.status === 401, `status ${response.status}`);
  });

  await check('/api/auth/me works after login and 401 after logout', async () => {
    const c = new Client(base);
    await c.login('student1@eventora.edu');
    const me = await c.json('/api/auth/me');
    assert(me.response.status === 200 && me.data?.user?.id, 'me after login failed');
    const logout = await c.unsafe('POST', '/api/auth/logout', {});
    assert(logout.status === 200, `logout status ${logout.status}`);
    const me2 = await c.json('/api/auth/me');
    assert(me2.response.status === 401, `me after logout ${me2.response.status}`);
  });

  await check('organizer and admin log in', async () => {
    await organizer.login('organizer1@eventora.edu');
    await admin.login('admin@eventora.edu');
    await student2.login('student2@eventora.edu');
    const org = await organizer.json('/api/auth/me');
    const adm = await admin.json('/api/auth/me');
    assert(org.data.user.role === 'organizer', 'organizer role wrong');
    assert(adm.data.user.role === 'admin', 'admin role wrong');
  });

  await check('organizer creates a published event', async () => {
    const starts = Date.now() + 10 * 60000;
    const response = await organizer.unsafe('POST', '/api/events', {
      title: `E2E Hackathon ${suffix}`,
      description: 'End-to-end test event',
      venue: 'Test Lab',
      category: 'Technical',
      starts_at: new Date(starts).toISOString(),
      ends_at: new Date(starts + 2 * 3600000).toISOString(),
      registration_deadline: new Date(Date.now() + 5 * 60000).toISOString(),
      capacity: 1,
      status: 'published',
    });
    const data = await response.json();
    assert(response.status === 201, `status ${response.status}: ${data.error || ''}`);
    assert(data.event.id, 'event id missing');
    eventId = data.event.id;
  });

  await check('student registration creates code and QR token', async () => {
    const response = await student.unsafe('POST', '/api/registrations', { event_id: eventId });
    const data = await response.json();
    assert(response.status === 201, `status ${response.status}: ${data.error || ''}`);
    assert(/^EVT-\d{4}-\d{6}$/.test(data.registration.registration_code), 'registration code missing');
    assert(/^[0-9a-f]{64}$/.test(data.registration.qr_token), 'QR token missing');
    registrationId = data.registration.id;
    registrationCode = data.registration.registration_code;
    oldToken = data.registration.qr_token;
  });

  await check('duplicate registration is rejected', async () => {
    const response = await student.unsafe('POST', '/api/registrations', { event_id: eventId });
    assert(response.status === 409, `status ${response.status}`);
  });

  await check('capacity limit is enforced', async () => {
    const response = await student2.unsafe('POST', '/api/registrations', { event_id: eventId });
    assert(response.status === 400, `status ${response.status}`);
    const data = await response.json();
    assert(/full/i.test(data.error || ''), `unexpected error: ${data.error}`);
  });

  await check('student cancels and re-registers with a fresh QR token', async () => {
    const cancelled = await student.unsafe('POST', `/api/registrations/${registrationId}/cancel`, {});
    assert(cancelled.status === 200, `cancel status ${cancelled.status}`);
    const again = await student.unsafe('POST', '/api/registrations', { event_id: eventId });
    const data = await again.json();
    assert(again.status === 201, `re-register status ${again.status}: ${data.error || ''}`);
    newToken = data.registration.qr_token;
    assert(newToken && newToken !== oldToken, 'QR token was not refreshed');
  });

  await check('old QR token is rejected', async () => {
    const response = await organizer.unsafe('POST', '/api/attendance/verify', { event_id: eventId, token: oldToken });
    const data = await response.json();
    assert(data.status === 'invalid' || data.status === 'rejected', `status ${data.status}`);
  });

  await check('valid QR check-in records attendance', async () => {
    const response = await organizer.unsafe('POST', '/api/attendance/verify', { event_id: eventId, token: newToken });
    const data = await response.json();
    assert(response.status === 201 && data.status === 'success', `status ${response.status}/${data.status}: ${data.message || ''}`);
    assert(data.student && data.time, 'attendance response missing details');
  });

  await check('second scan is reported as duplicate', async () => {
    const response = await organizer.unsafe('POST', '/api/attendance/verify', { event_id: eventId, token: newToken });
    const data = await response.json();
    assert(data.status === 'duplicate', `status ${data.status}`);
    assert(data.time, 'duplicate result missing original time');
  });

  await check('invalid QR token is reported as invalid', async () => {
    const response = await organizer.unsafe('POST', '/api/attendance/verify', {
      event_id: eventId,
      token: crypto.randomBytes(32).toString('hex'),
    });
    const data = await response.json();
    assert(data.status === 'invalid', `status ${data.status}`);
  });

  let manualEventId;
  await check('manual check-in by registration code works', async () => {
    const starts = Date.now() + 10 * 60000;
    const created = await organizer.unsafe('POST', '/api/events', {
      title: `E2E Manual ${suffix}`,
      description: 'Manual check-in test',
      venue: 'Lab 4',
      category: 'Workshops',
      starts_at: new Date(starts).toISOString(),
      ends_at: new Date(starts + 2 * 3600000).toISOString(),
      registration_deadline: new Date(Date.now() + 5 * 60000).toISOString(),
      capacity: 5,
      status: 'published',
    });
    const createdData = await created.json();
    assert(created.status === 201, `create status ${created.status}`);
    manualEventId = createdData.event.id;
    const reg = await student2.unsafe('POST', '/api/registrations', { event_id: manualEventId });
    const regData = await reg.json();
    assert(reg.status === 201, `register status ${reg.status}`);
    const verified = await organizer.unsafe('POST', '/api/attendance/verify', {
      event_id: manualEventId,
      reference: regData.registration.registration_code,
      method: 'Manual',
    });
    const result = await verified.json();
    assert(result.status === 'success', `verify status ${result.status}: ${result.message || ''}`);
  });

  await check('report endpoints return data and CSV export works', async () => {
    const summary = await admin.json('/api/reports/summary');
    assert(summary.response.status === 200, `summary status ${summary.response.status}`);
    assert(summary.data.totals && typeof summary.data.totals.registrations === 'number', 'summary totals missing');
    const report = await admin.json(`/api/reports/events/${eventId}`);
    assert(report.response.status === 200 && report.data.registered >= 1, 'event report empty');
    const csv = await admin.request(`/api/reports/events/${eventId}?format=csv`);
    const text = await csv.text();
    assert(csv.status === 200 && text.includes(registrationCode), 'CSV export missing registration code');
  });

  await check('student cannot access organizer/admin endpoints', async () => {
    const cases = [
      ['GET', '/api/users'],
      ['GET', '/api/reports/summary'],
      ['GET', `/api/registrations/event/${eventId}`],
      ['GET', `/api/attendance/event/${eventId}`],
    ];
    for (const [method, urlPath] of cases) {
      const response = await student.request(urlPath, { method });
      assert(response.status === 403, `${urlPath} returned ${response.status}`);
    }
    const postEvent = await student.unsafe('POST', '/api/events', { title: 'Forbidden', capacity: 1 });
    assert(postEvent.status === 403, `POST /api/events returned ${postEvent.status}`);
    const verify = await student.unsafe('POST', '/api/attendance/verify', { event_id: eventId, token: newToken });
    assert(verify.status === 403, `attendance verify returned ${verify.status}`);
    const orgUsers = await organizer.request('/api/users');
    assert(orgUsers.status === 403, `organizer /api/users returned ${orgUsers.status}`);
  });

  await check('non-image poster upload is rejected', async () => {
    const form = new FormData();
    form.set('title', `Bad Upload ${suffix}`);
    form.set('starts_at', new Date(Date.now() + 86400000).toISOString());
    form.set('ends_at', new Date(Date.now() + 86400000 + 3600000).toISOString());
    form.set('registration_deadline', new Date(Date.now() + 3600000).toISOString());
    form.set('capacity', '10');
    form.set('status', 'draft');
    form.set('image', new Blob(['not an image'], { type: 'text/plain' }), 'notes.txt');
    const response = await organizer.unsafe('POST', '/api/events', form);
    assert(response.status === 400, `status ${response.status}`);
  });

  await check('valid poster upload is served', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');
    const form = new FormData();
    form.set('title', `Poster Event ${suffix}`);
    form.set('starts_at', new Date(Date.now() + 2 * 86400000).toISOString());
    form.set('ends_at', new Date(Date.now() + 2 * 86400000 + 3600000).toISOString());
    form.set('registration_deadline', new Date(Date.now() + 86400000).toISOString());
    form.set('capacity', '10');
    form.set('status', 'published');
    form.set('image', new Blob([png], { type: 'image/png' }), 'poster.png');
    const response = await organizer.unsafe('POST', '/api/events', form);
    const data = await response.json();
    assert(response.status === 201, `status ${response.status}: ${data.error || ''}`);
    uploadedImagePath = data.event.image_path;
    assert(uploadedImagePath && uploadedImagePath.startsWith('/uploads/'), 'image path missing');
    const image = await anon.request(uploadedImagePath);
    assert(image.status === 200, `image status ${image.status}`);
  });

  await check('two students racing for one seat: only one wins', async () => {
    const starts = Date.now() + 10 * 60000;
    const created = await organizer.unsafe('POST', '/api/events', {
      title: `E2E Race ${suffix}`,
      description: 'Race test',
      venue: 'Lab 5',
      category: 'Competitions',
      starts_at: new Date(starts).toISOString(),
      ends_at: new Date(starts + 2 * 3600000).toISOString(),
      registration_deadline: new Date(Date.now() + 5 * 60000).toISOString(),
      capacity: 1,
      status: 'published',
    });
    const createdData = await created.json();
    assert(created.status === 201, `create status ${created.status}`);
    const [a, b] = await Promise.all([
      student.unsafe('POST', '/api/registrations', { event_id: createdData.event.id }),
      student2.unsafe('POST', '/api/registrations', { event_id: createdData.event.id }),
    ]);
    const statuses = [a.status, b.status].sort();
    assert(statuses.includes(201), `no winner: ${statuses.join(',')}`);
    const loser = statuses.find((status) => status !== 201);
    assert([400, 409].includes(loser), `loser status unexpected: ${statuses.join(',')}`);
  });

  await check('frontend pages and local assets load', async () => {
    const pages = [
      ['/', anon, 'event-list'],
      ['/login.html', anon, 'login-form'],
      ['/register.html', anon, 'register-form'],
      [`/event.html?id=${eventId}`, anon, 'event-detail'],
      ['/student/dashboard.html', student, 'student-stats'],
      ['/student/registrations.html', student, 'reg-rows'],
      [`/student/pass.html?id=${registrationId}`, student, 'pass-card'],
      ['/student/profile.html', student, 'profile-form'],
      ['/organizer/dashboard.html', organizer, 'org-events'],
      ['/organizer/events.html', organizer, 'event-form'],
      [`/organizer/attendees.html?eventId=${eventId}`, organizer, 'attendee-rows'],
      [`/organizer/checkin.html?eventId=${eventId}`, organizer, 'scan-result'],
      [`/organizer/report.html?eventId=${eventId}`, organizer, 'report-stats'],
      ['/admin/dashboard.html', admin, 'admin-stats'],
      ['/admin/events.html', admin, 'event-form'],
      ['/admin/users.html', admin, 'user-rows'],
      ['/admin/reports.html', admin, 'report-rows'],
    ];
    const scriptFiles = [];
    function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js')) scriptFiles.push(full);
      }
    }
    walk(path.join(root, 'public', 'assets', 'js'));

    for (const [pagePath, client, marker] of pages) {
      const response = await client.request(pagePath);
      assert(response.status === 200, `${pagePath} returned ${response.status}`);
      const html = await response.text();
      assert(html.includes(marker), `${pagePath} missing marker ${marker}`);
      assert(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), `${pagePath} contains an inline script`);
      assert(!/\son[a-z]+\s*=/i.test(html), `${pagePath} contains an inline event handler`);
      for (const match of html.matchAll(/(?:src|href)="(\/[^"#?]+)(?:\?[^"]*)?"/g)) {
        const asset = match[1];
        if (!/\.(?:js|css)$/.test(asset)) continue;
        const assetResponse = await anon.request(asset);
        assert(assetResponse.status === 200, `${asset} returned ${assetResponse.status}`);
      }
    }

    const mounts = {
      auth: '/api/auth',
      events: '/api/events',
      registrations: '/api/registrations',
      attendance: '/api/attendance',
      reports: '/api/reports',
      users: '/api/users',
      notifications: '/api/notifications',
    };
    const routePatterns = [/^\/api\/csrf-token$/];
    for (const [name, mount] of Object.entries(mounts)) {
      const source = fs.readFileSync(path.join(root, 'src', 'routes', `${name}.js`), 'utf8');
      for (const match of source.matchAll(/router\.(?:get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/g)) {
        const suffix = match[1] === '/' ? '' : match[1];
        const pattern = `${mount}${suffix}`.replace(/:[A-Za-z0-9_]+/g, '[^/]+');
        routePatterns.push(new RegExp(`^${pattern}$`));
      }
    }
    for (const file of scriptFiles) {
      const code = fs.readFileSync(file, 'utf8');
      for (const match of code.matchAll(/\/api\/[A-Za-z0-9_/${}?=&.:(),-]+/g)) {
        const usedPath = match[0].replace(/\$\{[^}]*\}/g, '1').replace(/\?.*$/, '');
        assert(routePatterns.some((pattern) => pattern.test(usedPath)), `${path.basename(file)} uses unknown route ${usedPath}`);
      }
    }
  });

  await check('browser-facing API calls used by pages return data', async () => {
    const calls = [
      [anon, '/api/events?limit=60'],
      [student, '/api/registrations/me'],
      [student, '/api/notifications'],
      [student, '/api/notifications/unread-count'],
      [organizer, '/api/events?limit=100'],
      [organizer, `/api/registrations/event/${eventId}`],
      [organizer, `/api/attendance/event/${eventId}`],
      [organizer, '/api/reports/summary'],
      [admin, '/api/users'],
      [admin, '/api/reports/summary'],
    ];
    for (const [client, urlPath] of calls) {
      const response = await client.request(urlPath);
      const text = await response.text();
      assert(response.status === 200, `${urlPath} returned ${response.status}: ${text.slice(0, 200)}`);
    }
  });

  await check('logout destroys the session', async () => {
    const response = await student.unsafe('POST', '/api/auth/logout', {});
    assert(response.status === 200, `logout status ${response.status}`);
    const me = await student.json('/api/auth/me');
    assert(me.response.status === 401, `me after logout returned ${me.response.status}`);
    student.csrf = null;
    const post = await student.unsafe('POST', '/api/registrations', { event_id: eventId });
    assert(post.status === 401, `write after logout returned ${post.status}`);
  });
}

main()
  .catch((err) => {
    results.push({ name: 'harness', status: 'FAIL', error: err.message });
    console.error(`FAIL  harness: ${err.message}`);
    const log = fs.existsSync(serverLog) ? fs.readFileSync(serverLog, 'utf8') : '';
    console.error(log.slice(-4000));
  })
  .finally(() => {
    stopServer();
    if (uploadedImagePath) {
      const file = path.join(root, 'public', uploadedImagePath.replace(/^\//, ''));
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    const failed = results.filter((r) => r.status === 'FAIL');
    console.log(`\nSummary: ${results.length - failed.length}/${results.length} checks passed.`);
    if (failed.length) process.exitCode = 1;
  });
