/* eslint-disable no-console */
require('dotenv').config({ path: require('path').resolve(process.cwd(), '.env') });

const fs = require('fs');
const path = require('path');
const { pool, validateDatabaseUrl, databaseDiagnostic } = require('../src/config/db');

async function init() {
  const validation = validateDatabaseUrl(process.env.DATABASE_URL);
  if (!validation.ok) {
    throw new Error(`Invalid database configuration: ${validation.reason}. Set DATABASE_URL in .env.`);
  }

  const schemaPath = path.join(__dirname, 'schema.sql');
  const sql = fs.readFileSync(schemaPath, 'utf8');
  await pool.query(sql);
  console.log(`Database schema applied (${databaseDiagnostic()}). No tables were dropped.`);
}

init()
  .catch((err) => {
    console.error(`DB init failed: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end().catch(() => {});
  });
