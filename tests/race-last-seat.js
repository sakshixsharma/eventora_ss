/*
 * Focused race test: two students try to claim one remaining seat at once.
 * Requires a running server; set EVENTORA_BASE_URL (default http://127.0.0.1:3000)
 * and EVENTORA_TEST_PASSWORD or SEED_PASSWORD. Student fixtures must exist.
 */
const crypto = require('crypto');

const base = process.env.EVENTORA_BASE_URL || 'http://127.0.0.1:3000';
const password = process.env.EVENTORA_TEST_PASSWORD || process.env.SEED_PASSWORD || 'E2eTestPass123!';
const suffix = Date.now().toString().slice(-6);

class Client {
  constructor() {
    this.cookies = new Map();
    this.csrf = null;
  }

  store(response) {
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

  async request(urlPath, options = {}) {
    const headers = new Headers(options.headers || {});
    const cookie = [...this.cookies].map(([key, value]) => `${key}=${value}`).join('; ');
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(base + urlPath, { ...options, headers, redirect: 'manual' });
    this.store(response);
    return response;
  }

  async unsafe(method, urlPath, payload) {
    if (!this.csrf) {
      const response = await this.request('/api/csrf-token');
      this.csrf = (await response.json()).csrfToken;
    }
    const headers = { 'Content-Type': 'application/json', 'x-csrf-token': this.csrf };
    return this.request(urlPath, { method, headers, body: JSON.stringify(payload) });
  }

  async login(email) {
    const response = await this.unsafe('POST', '/api/auth/login', { email, password });
    if (response.status !== 200) throw new Error(`login failed for ${email}: ${response.status}`);
    this.csrf = null;
  }
}

async function main() {
  const organizer = new Client();
  const a = new Client();
  const b = new Client();
  await organizer.login('organizer1@eventora.edu');
  await a.login('student1@eventora.edu');
  await b.login('student2@eventora.edu');

  const starts = Date.now() + 10 * 60000;
  const created = await organizer.unsafe('POST', '/api/events', {
    title: `Race Test ${suffix}`,
    description: 'Last-seat race test',
    venue: 'Race Lab',
    category: 'Competitions',
    starts_at: new Date(starts).toISOString(),
    ends_at: new Date(starts + 2 * 3600000).toISOString(),
    registration_deadline: new Date(Date.now() + 5 * 60000).toISOString(),
    capacity: 1,
    status: 'published',
  });
  const createdData = await created.json();
  if (created.status !== 201) throw new Error(`event create failed: ${created.status} ${createdData.error || ''}`);

  const [first, second] = await Promise.all([
    a.unsafe('POST', '/api/registrations', { event_id: createdData.event.id }),
    b.unsafe('POST', '/api/registrations', { event_id: createdData.event.id }),
  ]);
  const statuses = [first.status, second.status].sort();
  console.log(`Race statuses: ${statuses.join(', ')}`);
  const loser = statuses.find((status) => status !== 201);
  if (!statuses.includes(201) || ![400, 409].includes(loser)) {
    throw new Error(`unexpected race result: ${statuses.join(', ')}`);
  }
  console.log('PASS: exactly one student claimed the last seat.');
}

main().catch((err) => {
  console.error(`FAIL: ${err.message}`);
  process.exitCode = 1;
});
