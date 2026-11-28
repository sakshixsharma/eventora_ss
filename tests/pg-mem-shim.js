/*
 * Test-only shim. When EVENTORA_PGMEM_FILE is set, replace the `pg` module
 * with an in-memory Postgres-compatible database. A small SQL snapshot is
 * written at process exit so `db:init`, `db:seed` and `npm start` can run as
 * separate processes. No production code imports this file.
 */
const fs = require('fs');
const path = require('path');

const snapshotFile = process.env.EVENTORA_PGMEM_FILE;
if (snapshotFile) {
  const pgPath = require.resolve('pg');
  const originalPg = require(pgPath);
  const { newDb, DataType } = require('pg-mem');

  const TABLES = ['users', 'events', 'registrations', 'attendance', 'notifications'];
  const FK_MAP = {
    events: { organizer_id: 'users' },
    registrations: { event_id: 'events', user_id: 'users' },
    attendance: { event_id: 'events', user_id: 'users', marked_by: 'users' },
    notifications: { user_id: 'users' },
  };

  const db = newDb({ autoCreateForeignKeyIndices: true });

  // connect-pg-simple uses PostgreSQL's to_timestamp() for session expiry.
  for (const argType of [DataType.float, DataType.decimal, DataType.integer, DataType.text]) {
    db.public.registerFunction({
      name: 'to_timestamp',
      args: [argType],
      returns: DataType.timestamp,
      implementation: (value) => new Date(Number(value) * 1000),
    });
  }

  const schema = fs
    .readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8')
    .replace(/^ALTER TABLE .*$/gm, '')
    .trim()
    .replace(/;+\s*$/, '');
  db.public.none(schema);

  function sqlValue(value) {
    if (value === null || value === undefined) return 'NULL';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'number') return String(value);
    if (value instanceof Date) return `'${value.toISOString()}'`;
    return `'${String(value).replace(/'/g, "''")}'`;
  }

  function restore() {
    if (!fs.existsSync(snapshotFile)) return;
    let snapshot;
    try {
      snapshot = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
    } catch {
      return;
    }
    const maps = {};
    for (const table of TABLES) {
      maps[table] = {};
      const rows = snapshot[table] || [];
      for (const row of rows) {
        const cols = Object.keys(row).filter((c) => c !== 'id');
        const values = cols.map((col) => {
          const mappedTable = FK_MAP[table] && FK_MAP[table][col];
          if (mappedTable && row[col] !== null && maps[mappedTable][row[col]]) {
            return String(maps[mappedTable][row[col]]);
          }
          return sqlValue(row[col]);
        });
        db.public.none(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${values.join(',')})`);
        const inserted = db.public.many(`SELECT id FROM ${table} ORDER BY id DESC LIMIT 1`);
        maps[table][row.id] = inserted[0].id;
      }
    }
  }

  function dump() {
    const snapshot = {};
    for (const table of TABLES) {
      try {
        snapshot[table] = db.public.many(`SELECT * FROM ${table} ORDER BY id`);
      } catch {
        snapshot[table] = [];
      }
    }
    fs.writeFileSync(snapshotFile, JSON.stringify(snapshot));
  }

  restore();

  const pgAdapter = db.adapters.createPg();
  function wrapQuery(original) {
    return function shimQuery(sql, params) {
      if (typeof sql === 'string' && /CREATE TABLE/i.test(sql) && !params) {
        return Promise.resolve({ rows: [], rowCount: 0, command: 'DDL' });
      }
      if (typeof sql === 'string' && /"session"/.test(sql)) {
        if (/INSERT INTO "session"|UPDATE "session" SET sess=/i.test(sql)) {
          // pg-mem needs an explicit json cast for objects passed as parameters.
          sql = sql.replace(/\$1(?!::)/g, '$1::json');
        }
        // connect-pg-simple compares a timestamp(6) column with to_timestamp().
        sql = sql.replace(/to_timestamp\(\$(\d+)\)/g, 'CAST(to_timestamp($$$1) AS timestamp(6))');
      }
      return original.call(this, sql, params);
    };
  }
  pgAdapter.Pool.prototype.query = wrapQuery(pgAdapter.Pool.prototype.query);
  if (pgAdapter.Client && pgAdapter.Client.prototype.query) {
    pgAdapter.Client.prototype.query = wrapQuery(pgAdapter.Client.prototype.query);
  }

  require.cache[pgPath].exports = {
    ...originalPg,
    Pool: pgAdapter.Pool,
    Client: pgAdapter.Client,
  };

  process.on('exit', dump);
}
