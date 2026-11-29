const express = require('express');
const { pool } = require('../config/db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { markStage, stageError } = require('../utils/safe-diagnostics');

const router = express.Router();
const reportSchemaCache = new WeakMap();

function quoteIdent(name) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
    throw stageError('reports.identifier', 'UNSAFE_IDENTIFIER', 'Unsafe SQL identifier rejected');
  }
  return `"${name}"`;
}

function qual(alias, name) {
  return `${alias}.${quoteIdent(name)}`;
}

async function detectReportSchema() {
  let colsResult;
  try {
    colsResult = await pool.query(
      `SELECT table_name, column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name IN ('users', 'events', 'registrations', 'attendance', 'categories', 'organizer_events')`
    );
  } catch (err) {
    throw markStage(err, 'reports.schema.columns');
  }

  const available = new Map();
  for (const row of colsResult.rows) {
    if (!row.table_name || !row.column_name) continue;
    if (!available.has(row.table_name)) available.set(row.table_name, new Set());
    available.get(row.table_name).add(row.column_name);
  }

  const has = (table, column) => Boolean(available.get(table) && available.get(table).has(column));
  const first = (table, candidates) => candidates.find((candidate) => has(table, candidate));
  const requireColumn = (table, candidates, code, message) => {
    const found = first(table, candidates);
    if (!found) throw stageError('reports.schema.required_columns', code, message);
    quoteIdent(found);
    return found;
  };

  const eventIdCol = requireColumn('events', ['id', 'event_id'], 'EVENT_ID_COLUMN_MISSING', 'Events id column missing');
  requireColumn('events', ['title'], 'EVENT_TITLE_COLUMN_MISSING', 'Events title column missing');
  requireColumn('events', ['capacity'], 'EVENT_CAPACITY_COLUMN_MISSING', 'Events capacity column missing');

  const eventStatusCol = requireColumn('events', ['status'], 'EVENT_STATUS_COLUMN_MISSING', 'Events status column missing');
  const statusExpr = `${qual('e', eventStatusCol)}::text`;

  let categoryExpr;
  let categoryJoinSql = '';
  if (has('events', 'category')) {
    categoryExpr = qual('e', 'category');
  } else if (has('events', 'category_id') && has('categories', 'category_name')) {
    categoryJoinSql = `LEFT JOIN "categories" c ON ${qual('c', 'category_id')} = ${qual('e', 'category_id')}`;
    categoryExpr = qual('c', 'category_name');
  } else {
    throw stageError('reports.schema.category', 'CATEGORY_COLUMN_MISSING', 'Events category column missing');
  }

  let startsExpr;
  let endsExpr;
  let eventOrderSql;
  if (has('events', 'starts_at') && has('events', 'ends_at')) {
    startsExpr = qual('e', 'starts_at');
    endsExpr = qual('e', 'ends_at');
    eventOrderSql = `${startsExpr} DESC`;
  } else if (has('events', 'event_date') && has('events', 'start_time') && has('events', 'end_time')) {
    // Preserve canonical timestamp semantics by combining the separately
    // stored date and time columns into real timestamp expressions.
    const eventDateExpr = qual('e', 'event_date');
    startsExpr = `(${eventDateExpr} + ${qual('e', 'start_time')})`;
    endsExpr = `(${eventDateExpr} + ${qual('e', 'end_time')})`;
    eventOrderSql = `${startsExpr} DESC`;
  } else {
    throw stageError('reports.schema.event_times', 'EVENT_TIME_COLUMNS_MISSING', 'Events time columns missing');
  }

  let organizerScopeSql;
  if (has('events', 'organizer_id')) {
    organizerScopeSql = `${qual('e', 'organizer_id')} = $1`;
  } else if (has('organizer_events', 'organizer_id') && has('organizer_events', 'event_id')) {
    organizerScopeSql = `${qual('e', eventIdCol)} IN (
      SELECT ${qual('oe', 'event_id')}
      FROM "organizer_events" oe
      WHERE ${qual('oe', 'organizer_id')} = $1
    )`;
  } else {
    throw stageError('reports.schema.organizer_scope', 'ORGANIZER_SCOPE_MISSING', 'Organizer scope columns missing');
  }

  const regEventCol = requireColumn('registrations', ['event_id'], 'REGISTRATION_EVENT_COLUMN_MISSING', 'Registrations event column missing');
  const regStatusCol = requireColumn('registrations', ['status', 'registration_status'], 'REGISTRATION_STATUS_COLUMN_MISSING', 'Registrations status column missing');
  const registeredAtCol = requireColumn('registrations', ['registered_at'], 'REGISTERED_AT_COLUMN_MISSING', 'Registrations registered_at column missing');
  const registrationIdCol = requireColumn('registrations', ['registration_id', 'id'], 'REGISTRATION_ID_COLUMN_MISSING', 'Registrations id column missing');

  // Compare as lowercased text so enum-backed columns never reject canonical
  // lowercase literals such as 'registered'.
  const activeRegistrationSql = `LOWER(${qual('r', regStatusCol)}::text) IN ('registered','attended')`;

  let attendanceJoinSql;
  let presentSubquerySql;
  const attendanceEventCol = first('attendance', ['event_id']);
  const attendanceRegistrationCol = first('attendance', ['registration_id']);
  if (attendanceEventCol) {
    quoteIdent(attendanceEventCol);
    attendanceJoinSql = `JOIN "events" e ON ${qual('e', eventIdCol)} = ${qual('a', attendanceEventCol)}`;
    presentSubquerySql = `SELECT ${qual('a', attendanceEventCol)} AS event_id, COUNT(*)::int AS present
                          FROM "attendance" a
                          GROUP BY ${qual('a', attendanceEventCol)}`;
  } else if (attendanceRegistrationCol) {
    quoteIdent(attendanceRegistrationCol);
    attendanceJoinSql = `JOIN "registrations" r ON ${qual('r', registrationIdCol)} = ${qual('a', attendanceRegistrationCol)}
                         JOIN "events" e ON ${qual('e', eventIdCol)} = ${qual('r', regEventCol)}`;
    presentSubquerySql = `SELECT ${qual('r', regEventCol)} AS event_id, COUNT(*)::int AS present
                          FROM "attendance" a
                          JOIN "registrations" r ON ${qual('r', registrationIdCol)} = ${qual('a', attendanceRegistrationCol)}
                          GROUP BY ${qual('r', regEventCol)}`;
  } else {
    throw stageError('reports.schema.attendance', 'ATTENDANCE_LINK_MISSING', 'Attendance event link missing');
  }

  const userRoleCol = requireColumn('users', ['role'], 'USER_ROLE_COLUMN_MISSING', 'Users role column missing');

  return {
    eventIdCol,
    statusExpr,
    categoryExpr,
    categoryJoinSql,
    startsExpr,
    endsExpr,
    eventOrderSql,
    organizerScopeSql,
    regEventCol,
    registeredAtCol,
    activeRegistrationSql,
    attendanceJoinSql,
    presentSubquerySql,
    userRoleCol,
  };
}

async function getReportSchema() {
  if (reportSchemaCache.has(pool)) return reportSchemaCache.get(pool);
  const schemaPromise = detectReportSchema().catch((err) => {
    reportSchemaCache.delete(pool);
    throw err;
  });
  reportSchemaCache.set(pool, schemaPromise);
  return schemaPromise;
}

function scope(user, schema) {
  if (user.role !== 'organizer') return { sql: '', params: [] };
  return { sql: ` WHERE ${schema.organizerScopeSql}`, params: [user.id] };
}

function csvCell(value) {
  const s = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function eventReport(eventId) {
  const eventRes = await pool.query('SELECT * FROM events WHERE id=$1', [eventId]);
  if (!eventRes.rowCount) return null;
  const event = eventRes.rows[0];
  const attendees = await pool.query(
    `SELECT r.id AS registration_id, r.status, r.registration_code, r.registered_at,
            u.name, u.email, u.roll_number, u.department,
            a.checked_in_at, a.method AS attendance_method
     FROM registrations r
     JOIN users u ON u.id = r.user_id
     LEFT JOIN attendance a ON a.event_id = r.event_id AND a.user_id = r.user_id
     WHERE r.event_id=$1 ORDER BY r.registered_at DESC`,
    [eventId]
  );
  const registered = attendees.rows.filter((r) => r.status !== 'cancelled').length;
  const present = attendees.rows.filter((r) => r.checked_in_at).length;
  return {
    event,
    registered,
    present,
    absent: registered - present,
    participation: registered ? Math.round((present / registered) * 100) : 0,
    attendees: attendees.rows,
  };
}

router.get('/summary', requireAuth, requireRole('admin', 'organizer'), async (req, res, next) => {
  try {
    const user = req.session.user;
    const schema = await getReportSchema();
    const s = scope(user, schema);
    const where = s.sql;

    const eventTotals = await pool.query(`SELECT COUNT(*)::int AS count FROM "events" e${where}`, s.params);
    const regTotals = await pool.query(
      `SELECT COUNT(*)::int AS count
       FROM "registrations" r
       JOIN "events" e ON ${qual('e', schema.eventIdCol)} = ${qual('r', schema.regEventCol)}
       WHERE ${schema.activeRegistrationSql}${where ? ` AND ${schema.organizerScopeSql}` : ''}`,
      s.params
    );
    const attTotals = await pool.query(
      `SELECT COUNT(*)::int AS count
       FROM "attendance" a
       ${schema.attendanceJoinSql}
       ${where ? `WHERE ${schema.organizerScopeSql}` : ''}`,
      s.params
    );
    const studentTotals = await pool.query(
      `SELECT COUNT(*)::int AS count
       FROM "users" u
       WHERE LOWER(${qual('u', schema.userRoleCol)}::text) = 'student'`,
      []
    );

    const registrationCountSubquery = `SELECT ${qual('r', schema.regEventCol)} AS event_id, COUNT(*)::int AS registered
                                       FROM "registrations" r
                                       WHERE ${schema.activeRegistrationSql}
                                       GROUP BY ${qual('r', schema.regEventCol)}`;

    const registrationsPerEvent = await pool.query(
      `SELECT ${qual('e', schema.eventIdCol)} AS id, ${qual('e', 'title')},
              ${schema.categoryExpr} AS "category",
              ${schema.startsExpr} AS "starts_at",
              ${schema.endsExpr} AS "ends_at",
              ${qual('e', 'capacity')},
              ${schema.statusExpr} AS "status",
              COALESCE(rc.registered, 0)::int AS registered,
              COALESCE(ac.present, 0)::int AS present
       FROM "events" e
       ${schema.categoryJoinSql}
       LEFT JOIN (${registrationCountSubquery}) rc ON rc.event_id = ${qual('e', schema.eventIdCol)}
       LEFT JOIN (${schema.presentSubquerySql}) ac ON ac.event_id = ${qual('e', schema.eventIdCol)}
       ${where}
       ORDER BY ${schema.eventOrderSql}`,
      s.params
    ).then((r) => r.rows.map((row) => ({
      ...row,
      absent: row.registered - row.present,
      participation: row.registered ? Math.round((row.present / row.registered) * 100) : 0,
    })));

    const eventsPerCategory = await pool.query(
      `SELECT ${schema.categoryExpr} AS "category",
              COUNT(*)::int AS events,
              COALESCE(SUM(rc.registered), 0)::int AS registrations
       FROM "events" e
       ${schema.categoryJoinSql}
       LEFT JOIN (${registrationCountSubquery}) rc ON rc.event_id = ${qual('e', schema.eventIdCol)}
       ${where}
       GROUP BY ${schema.categoryExpr} ORDER BY events DESC`,
      s.params
    );

    const trendRows = await pool.query(
      `SELECT ${qual('r', schema.registeredAtCol)}
       FROM "registrations" r
       JOIN "events" e ON ${qual('e', schema.eventIdCol)} = ${qual('r', schema.regEventCol)}
       ${where ? `WHERE ${schema.organizerScopeSql} AND ` : 'WHERE '} ${qual('r', schema.registeredAtCol)} >= NOW() - INTERVAL '14 days'`,
      s.params
    );
    const trendMap = {};
    for (const row of trendRows.rows) {
      const registeredAt = row[schema.registeredAtCol];
      const day = new Date(registeredAt).toISOString().slice(0, 10);
      trendMap[day] = (trendMap[day] || 0) + 1;
    }
    const registrationTrend = Object.keys(trendMap).sort().map((day) => ({ day, count: trendMap[day] }));

    const totals = {
      events: eventTotals.rows[0].count,
      students: studentTotals.rows[0].count,
      registrations: regTotals.rows[0].count,
      attendance: attTotals.rows[0].count,
      attendanceRate: regTotals.rows[0].count
        ? Math.round((attTotals.rows[0].count / regTotals.rows[0].count) * 100)
        : 0,
    };

    res.json({
      totals,
      registrationsPerEvent,
      eventsPerCategory: eventsPerCategory.rows,
      registrationTrend,
      mostPopularEvents: [...registrationsPerEvent].sort((a, b) => b.registered - a.registered).slice(0, 5),
    });
  } catch (err) { next(err); }
});

router.get('/events/:id', requireAuth, requireRole('admin', 'organizer'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid event id' });
    const report = await eventReport(id);
    if (!report) return res.status(404).json({ error: 'Event not found' });
    if (req.session.user.role !== 'admin' && Number(report.event.organizer_id) !== Number(req.session.user.id)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    if (req.query.format === 'csv') {
      const lines = [
        ['Name', 'Roll number', 'Email', 'Department', 'Registration code', 'Status', 'Registered at', 'Checked in at', 'Method'],
        ...report.attendees.map((a) => [
          a.name, a.roll_number, a.email, a.department, a.registration_code, a.status,
          a.registered_at, a.checked_in_at, a.attendance_method,
        ]),
      ];
      const csv = lines.map((line) => line.map(csvCell).join(',')).join('\r\n');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="event-${id}-report.csv"`);
      return res.send(csv);
    }
    res.json(report);
  } catch (err) { next(err); }
});

module.exports = router;
