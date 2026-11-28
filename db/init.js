/* eslint-disable no-console */
const dotenv = require('dotenv');
if (process.env.NODE_ENV !== 'production') {
  dotenv.config({ path: require('path').resolve(process.cwd(), '.env'), override: false });
}

const fs = require('fs');
const path = require('path');
const { pool, resolveDatabaseConfig, databaseDiagnostic } = require('../src/config/db');

async function init() {
  const config = resolveDatabaseConfig();
  if (!config.valid) {
    throw new Error(`Invalid database configuration: ${config.reason} (source: ${config.source}). Set DATABASE_URL.`);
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
