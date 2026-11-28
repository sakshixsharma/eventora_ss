/* eslint-disable no-console */
const dotenv = require('dotenv');
if (process.env.NODE_ENV !== 'production') {
  dotenv.config({ path: require('path').resolve(process.cwd(), '.env'), override: false });
}

const path = require('path');
const { pool, resolveDatabaseConfig, databaseDiagnostic, verifyDatabaseConnection, safeConnectionDetails } = require('../src/config/db');

const EXPECTED_TABLES = ['users', 'events', 'registrations', 'attendance', 'notifications', 'session'];

async function main() {
  const config = resolveDatabaseConfig();
  if (!config.valid) {
    console.error(`DATABASE_URL check failed: ${config.reason}`);
    console.error(`Source: ${config.source}`);
    console.error('Set a valid PostgreSQL connection string (Render: DATABASE_URL in environment).');
    process.exitCode = 1;
    return;
  }

  const details = safeConnectionDetails();
  console.log(`Configuration: ${databaseDiagnostic()}`);
  console.log(`Details: host=${details.host} port=${details.port} db=${details.database} ssl=${details.sslEnabled ? details.sslMode : 'disabled'} source=${details.source}`);
  await verifyDatabaseConnection();
  console.log('Connection: OK');

  const result = await pool.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ANY($1::text[])`,
    [EXPECTED_TABLES]
  );
  const found = new Set(result.rows.map((row) => row.table_name));
  const missing = EXPECTED_TABLES.filter((table) => !found.has(table));

  if (missing.length) {
    console.error(`Schema check failed. Missing tables: ${missing.join(', ')}`);
    console.error('Run `npm run db:init` to create missing tables (it does not drop data).');
    process.exitCode = 1;
  } else {
    console.log('Schema: OK (all expected tables exist)');
  }
}

main()
  .catch((err) => {
    console.error(`Database check failed: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end().catch(() => {});
  });
