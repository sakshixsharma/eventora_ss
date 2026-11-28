const { Pool } = require('pg');

const connectionString = process.env.DATABASE_URL;

// Never print a connection string as-is: it normally contains a password.
function redactConnectionString(value) {
  if (!value) return '<not set>';
  try {
    const url = new URL(value);
    if (url.username) url.username = '***';
    if (url.password) url.password = '***';
    return url.toString();
  } catch {
    return '<invalid URL>';
  }
}

function validateDatabaseUrl(value) {
  if (!value || !value.trim()) {
    return { ok: false, reason: 'DATABASE_URL is not set' };
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: 'DATABASE_URL is not a valid URL' };
  }

  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    return { ok: false, reason: 'DATABASE_URL must use the postgres:// or postgresql:// scheme' };
  }
  if (!url.hostname) {
    return { ok: false, reason: 'DATABASE_URL is missing the host' };
  }
  if (url.port && !/^\d+$/.test(url.port)) {
    return { ok: false, reason: 'DATABASE_URL has an invalid port' };
  }
  if (!url.pathname || url.pathname === '/') {
    return { ok: false, reason: 'DATABASE_URL is missing the database name' };
  }

  return { ok: true, url };
}

function sslSetting(validation) {
  const mode = String(process.env.PGSSLMODE || '').toLowerCase();
  const urlMode = validation.ok ? String(validation.url.searchParams.get('sslmode') || '').toLowerCase() : '';
  if (mode === 'disable' || urlMode === 'disable') return false;
  if (mode === 'verify-full' || urlMode === 'verify-full') return { rejectUnauthorized: true };
  // Render, InsForge and most managed PostgreSQL providers use certificates
  // that are not signed by a public CA, so verification is relaxed by default.
  return { rejectUnauthorized: false };
}

function poolConfig() {
  const validation = validateDatabaseUrl(connectionString);
  const config = {
    connectionString: connectionString || undefined,
    max: Number(process.env.DB_POOL_MAX) || 10,
    idleTimeoutMillis: Number(process.env.DB_IDLE_TIMEOUT_MS) || 10000,
    connectionTimeoutMillis: Number(process.env.DB_CONNECTION_TIMEOUT_MS) || 5000,
  };
  if (validation.ok && connectionString) config.ssl = sslSetting(validation);
  return config;
}

const pool = new Pool(poolConfig());

pool.on('error', (err) => {
  // Pool errors are reported without a stack trace in production.
  console.error('Unexpected PostgreSQL pool error:', err && err.message ? err.message : String(err));
});

function diagnostic() {
  const validation = validateDatabaseUrl(connectionString);
  if (!validation.ok) return validation.reason;
  const url = validation.url;
  const host = url.hostname + (url.port ? `:${url.port}` : '');
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  const ssl = sslSetting(validation) === false ? 'disabled' : 'enabled';
  return `DATABASE_URL points to ${host}/${database} (SSL ${ssl})`;
}

async function verifyDatabaseConnection() {
  const validation = validateDatabaseUrl(connectionString);
  if (!validation.ok) {
    throw new Error(`Invalid database configuration: ${validation.reason}`);
  }

  try {
    await pool.query('SELECT 1');
    return true;
  } catch (err) {
    const code = err && err.code ? ` (${err.code})` : '';
    throw new Error(
      `Could not connect to PostgreSQL${code}. Check the host, port, credentials, database name and PGSSLMODE setting.`
    );
  }
}

module.exports = {
  pool,
  validateDatabaseUrl,
  redactConnectionString,
  verifyDatabaseConnection,
  databaseDiagnostic: diagnostic,
};
