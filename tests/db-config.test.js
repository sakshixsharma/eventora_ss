const assert = require('assert');
const {
  validateDatabaseUrl,
  redactConnectionString,
  resolveDatabaseConfig,
  safeConnectionDetails,
  poolConfig,
  formatConnectionError,
} = require('../src/config/db');

function test(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}`);
    throw err;
  }
}

test('validateDatabaseUrl rejects missing value', () => {
  const result = validateDatabaseUrl('');
  assert.strictEqual(result.ok, false);
  assert.match(result.reason, /not set/);
});

test('validateDatabaseUrl rejects malformed URL', () => {
  const result = validateDatabaseUrl('postgres://user:pass@host:badport/db');
  assert.strictEqual(result.ok, false);
  assert.match(result.reason, /invalid port|not a valid URL/);
});

test('validateDatabaseUrl rejects non-postgres scheme', () => {
  const result = validateDatabaseUrl('mysql://user:pass@host:5432/db');
  assert.strictEqual(result.ok, false);
  assert.match(result.reason, /postgres:\/\//);
});

test('validateDatabaseUrl rejects missing database', () => {
  const result = validateDatabaseUrl('postgresql://user:pass@host:5432/');
  assert.strictEqual(result.ok, false);
  assert.match(result.reason, /missing the database name/);
});

test('validateDatabaseUrl accepts valid URL and parses details', () => {
  const result = validateDatabaseUrl('postgresql://user:p%40ss@db.example.com:5432/mydb?sslmode=require');
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.host, 'db.example.com');
  assert.strictEqual(result.port, 5432);
  assert.strictEqual(result.database, 'mydb');
  assert.strictEqual(result.sslmode, 'require');
});

test('redactConnectionString hides credentials', () => {
  const redacted = redactConnectionString('postgresql://user:secret@db.example.com:5432/mydb?sslmode=require');
  assert(!redacted.includes('secret'));
  assert(!redacted.includes('user:'));
  assert(redacted.includes('***:***@'));
  assert(redacted.includes('db.example.com'));
});

test('resolveDatabaseConfig uses DATABASE_URL as authoritative source', () => {
  const config = resolveDatabaseConfig({
    DATABASE_URL: 'postgresql://u:p@prod-host:5432/proddb?sslmode=require',
    PGHOST: 'ignored-host',
    PGPORT: '9999',
    PGDATABASE: 'ignored-db',
  });
  assert.strictEqual(config.valid, true);
  assert.strictEqual(config.source, 'process.env.DATABASE_URL');
  assert.strictEqual(config.host, 'prod-host');
  assert.strictEqual(config.port, 5432);
  assert.strictEqual(config.database, 'proddb');
});

test('poolConfig does not configure connection when DATABASE_URL invalid', () => {
  const config = poolConfig({ DATABASE_URL: 'not-a-url' });
  assert.strictEqual(config.connectionString, undefined);
  assert.strictEqual(config.host, undefined);
});

test('poolConfig uses DATABASE_URL and SSL settings when valid', () => {
  const config = poolConfig({
    DATABASE_URL: 'postgresql://u:p@db.example.com:5432/mydb?sslmode=require',
    PGSSLMODE: 'require',
  });
  assert.strictEqual(config.connectionString, 'postgresql://u:p@db.example.com:5432/mydb?sslmode=require');
  assert.deepStrictEqual(config.ssl, { rejectUnauthorized: false });
});

test('PGSSLMODE=disable disables SSL', () => {
  const config = resolveDatabaseConfig({
    DATABASE_URL: 'postgresql://u:p@db.example.com:5432/mydb?sslmode=require',
    PGSSLMODE: 'disable',
  });
  assert.strictEqual(config.ssl.enabled, false);
  assert.strictEqual(config.ssl.ssl, false);
});

test('PGSSLMODE=verify-full enables strict verification', () => {
  const config = resolveDatabaseConfig({
    DATABASE_URL: 'postgresql://u:p@db.example.com:5432/mydb',
    PGSSLMODE: 'verify-full',
  });
  assert.deepStrictEqual(config.ssl.ssl, { rejectUnauthorized: true });
});

test('formatConnectionError includes safe details and no secret', () => {
  const err = new Error('getaddrinfo ENOTFOUND badhost');
  err.code = 'ENOTFOUND';
  const msg = formatConnectionError(err, {
    DATABASE_URL: 'postgresql://user:supersecret@badhost:5432/mydb?sslmode=require',
  });
  assert.match(msg, /ENOTFOUND/);
  assert.match(msg, /badhost:5432\/mydb/);
  assert(!msg.includes('supersecret'));
  assert(!msg.includes('user:supersecret'));
});

test('safeConnectionDetails never exposes credentials', () => {
  const details = safeConnectionDetails({
    DATABASE_URL: 'postgresql://user:supersecret@db.example.com:5432/mydb',
  });
  const serialized = JSON.stringify(details);
  assert(!serialized.includes('supersecret'));
  assert.strictEqual(details.host, 'db.example.com');
  assert.strictEqual(details.database, 'mydb');
});

console.log('db-config tests passed');