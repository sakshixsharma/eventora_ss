/* eslint-disable no-console */
require('dotenv').config({ path: require('path').resolve(process.cwd(), '.env') });

const path = require('path');
const { pool, validateDatabaseUrl, databaseDiagnostic, verifyDatabaseConnection } = require('../src/config/db');

const EXPECTED_TABLES = ['users', 'events', 'registrations', 'attendance', 'notifications', 'session'];

async function main() {
  const validation = validateDatabaseUrl(process.env.DATABASE_URL);
  if (!validation.ok) {
    console.error(`DATABASE_URL check failed: ${validation.reason}`);
    console.error('Create .env from .env.example and set a valid PostgreSQL connection string.');
    process.exitCode = 1;
    return;
  }

  console.log(`Configuration: ${databaseDiagnostic()}`);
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
