const { Pool } = require('pg');

const CONNECTION_SOURCE = 'process.env.DATABASE_URL';

function readDatabaseUrl(env = process.env) {
  const raw = env.DATABASE_URL;
  if (raw === undefined || raw === null) return { raw: '', value: '', source: CONNECTION_SOURCE, present: false };
  const value = String(raw).trim();
  return { raw: String(raw), value, source: CONNECTION_SOURCE, present: value.length > 0 };
}

// Never print a connection string as-is: it normally contains a password.
function redactConnectionString(value) {
  if (!value) return '<not set>';
  try {
    const url = new URL(String(value).trim());
    if (url.username) url.username = '***';
    if (url.password) url.password = '***';
    return url.toString();
  } catch {
    return '<invalid URL>';
  }
}

function parsePort(port) {
  if (!port) return 5432;
  if (!/^\d+$/.test(port)) return null;
  const num = Number(port);
  if (!Number.isInteger(num) || num < 1 || num > 65535) return null;
  return num;
}

function validateDatabaseUrl(value) {
  const input = value === undefined || value === null ? '' : String(value);
  if (!input.trim()) {
    return { ok: false, reason: 'DATABASE_URL is not set' };
  }

  const trimmed = input.trim();
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'DATABASE_URL is not a valid URL' };
  }

  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    return { ok: false, reason: 'DATABASE_URL must use the postgres:// or postgresql:// scheme' };
  }
  if (!url.hostname) {
    return { ok: false, reason: 'DATABASE_URL is missing the host' };
  }
  const port = parsePort(url.port);
  if (port === null) {
    return { ok: false, reason: 'DATABASE_URL has an invalid port' };
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, '')).trim();
  if (!database) {
    return { ok: false, reason: 'DATABASE_URL is missing the database name' };
  }

  return {
    ok: true,
    url,
    host: url.hostname,
    port,
    database,
    sslmode: String(url.searchParams.get('sslmode') || '').toLowerCase(),
  };
}

function resolveSsl(validation, env = process.env) {
  const envMode = String(env.PGSSLMODE || '').toLowerCase().trim();
  const urlMode = validation.ok ? validation.sslmode : '';
  const effectiveMode = envMode || urlMode;

  if (effectiveMode === 'disable') {
    return { enabled: false, ssl: false, mode: 'disable', source: envMode ? 'PGSSLMODE' : 'DATABASE_URL sslmode' };
  }
  if (effectiveMode === 'verify-full' || effectiveMode === 'verify-ca') {
    return { enabled: true, ssl: { rejectUnauthorized: true }, mode: effectiveMode, source: envMode ? 'PGSSLMODE' : 'DATABASE_URL sslmode' };
  }
  // Managed PostgreSQL providers (Render, InsForge, Neon, etc.) commonly use
  // certificates not signed by a public CA. sslmode=require means encrypted;
  // verification is relaxed unless verify-full/verify-ca is explicitly requested.
  return {
    enabled: true,
    ssl: { rejectUnauthorized: false },
    mode: effectiveMode || 'require',
    source: envMode ? 'PGSSLMODE' : (urlMode ? 'DATABASE_URL sslmode' : 'default'),
  };
}

function resolveDatabaseConfig(env = process.env) {
  const read = readDatabaseUrl(env);
  const validation = validateDatabaseUrl(read.value);
  const ssl = resolveSsl(validation, env);

  return {
    source: read.source,
    present: read.present,
    valid: validation.ok,
    reason: validation.ok ? null : validation.reason,
    host: validation.ok ? validation.host : null,
    port: validation.ok ? validation.port : null,
    database: validation.ok ? validation.database : null,
    sslmode: validation.ok ? validation.sslmode : null,
    ssl,
    connectionString: validation.ok ? read.value : null,
  };
}

function databaseDiagnostic(env = process.env) {
  const config = resolveDatabaseConfig(env);
  if (!config.valid) return config.reason;
  const sslLabel = config.ssl.enabled ? `enabled (${config.ssl.mode})` : 'disabled';
  return `DATABASE_URL points to ${config.host}:${config.port}/${config.database} (SSL ${sslLabel}, source: ${config.source})`;
}

function safeConnectionDetails(env = process.env) {
  const config = resolveDatabaseConfig(env);
  return {
    source: config.source,
    present: config.present,
    valid: config.valid,
    reason: config.reason,
    host: config.host,
    port: config.port,
    database: config.database,
    sslMode: config.ssl.mode,
    sslEnabled: config.ssl.enabled,
    sslSource: config.ssl.source,
  };
}

function poolConfig(env = process.env) {
  const config = resolveDatabaseConfig(env);
  const pgConfig = {
    max: Number(env.DB_POOL_MAX) || 10,
    idleTimeoutMillis: Number(env.DB_IDLE_TIMEOUT_MS) || 10000,
    connectionTimeoutMillis: Number(env.DB_CONNECTION_TIMEOUT_MS) || 5000,
  };

  if (config.valid && config.connectionString) {
    pgConfig.connectionString = config.connectionString;
    pgConfig.ssl = config.ssl.ssl;
  }

  // Avoid pg falling back to PGHOST/PGUSER/etc when DATABASE_URL is the
  // intended production source. If DATABASE_URL is missing or invalid, we do
  // not configure a connection string and startup validation will fail clearly.
  return pgConfig;
}

function createPool(env = process.env) {
  const pool = new Pool(poolConfig(env));

  pool.on('error', (err) => {
    // Pool errors are reported without a stack trace in production.
    console.error('Unexpected PostgreSQL pool error:', err && err.message ? err.message : String(err));
  });

  return pool;
}

const pool = createPool(process.env);

function formatConnectionError(err, env = process.env) {
  const details = safeConnectionDetails(env);
  const code = err && err.code ? String(err.code) : 'UNKNOWN';
  const where = details.valid ? `${details.host}:${details.port}/${details.database}` : 'invalid DATABASE_URL';
  const ssl = details.sslEnabled ? `ssl=${details.sslMode}` : 'ssl=disabled';
  return `Could not connect to PostgreSQL (${code}) at ${where} [${ssl}, source: ${details.source}]. Check host, port, credentials, database name and PGSSLMODE setting.`;
}

async function verifyDatabaseConnection(activePool = pool, env = process.env) {
  const config = resolveDatabaseConfig(env);
  if (!config.valid) {
    throw new Error(`Invalid database configuration: ${config.reason} (source: ${config.source})`);
  }

  try {
    await activePool.query('SELECT 1');
    return true;
  } catch (err) {
    const wrapped = new Error(formatConnectionError(err, env));
    wrapped.cause = err;
    throw wrapped;
  }
}

module.exports = {
  pool,
  createPool,
  poolConfig,
  resolveDatabaseConfig,
  safeConnectionDetails,
  formatConnectionError,
  validateDatabaseUrl,
  redactConnectionString,
  verifyDatabaseConnection,
  databaseDiagnostic,
};
