const express = require('express');
const { pool } = require('../config/db');
const { requireAuth, requireRole } = require('../middleware/auth');

const router = express.Router();

function scope(user) {
  return user.role === 'organizer' ? { sql: ' WHERE e.organizer_id = $1', params: [user.id] } : { sql: '', params: [] };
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
    const s = scope(user);
    const where = s.sql;

    const eventTotals = await pool.query(`SELECT COUNT(*)::int AS count FROM events e${where}`, s.params);
    const regTotals = await pool.query(
      `SELECT COUNT(*)::int AS count FROM registrations r JOIN events e ON e.id=r.event_id
       WHERE r.status IN ('registered','attended')${where ? ' AND e.organizer_id = $1' : ''}`,
      s.params
    );
    const attTotals = await pool.query(
      `SELECT COUNT(*)::int AS count FROM attendance a JOIN events e ON e.id=a.event_id
       ${where ? 'WHERE e.organizer_id = $1' : ''}`,
      s.params
    );
    const studentTotals = await pool.query(`SELECT COUNT(*)::int AS count FROM users WHERE role='student'`);

    const registrationsPerEvent = await pool.query(
      `SELECT e.id, e.title, e.category, e.starts_at, e.ends_at, e.capacity, e.status,
              COALESCE(rc.registered, 0)::int AS registered,
              COALESCE(ac.present, 0)::int AS present
       FROM events e
       LEFT JOIN (
         SELECT event_id, COUNT(*)::int AS registered
         FROM registrations WHERE status IN ('registered','attended')
         GROUP BY event_id
       ) rc ON rc.event_id = e.id
       LEFT JOIN (
         SELECT event_id, COUNT(*)::int AS present
         FROM attendance GROUP BY event_id
       ) ac ON ac.event_id = e.id
       ${where}
       ORDER BY e.starts_at DESC`,
      s.params
    ).then((r) => r.rows.map((row) => ({
      ...row,
      absent: row.registered - row.present,
      participation: row.registered ? Math.round((row.present / row.registered) * 100) : 0,
    })));

    const eventsPerCategory = await pool.query(
      `SELECT e.category, COUNT(*)::int AS events,
              COALESCE(SUM(rc.registered), 0)::int AS registrations
       FROM events e
       LEFT JOIN (
         SELECT event_id, COUNT(*)::int AS registered
         FROM registrations WHERE status IN ('registered','attended')
         GROUP BY event_id
       ) rc ON rc.event_id = e.id
       ${where}
       GROUP BY e.category ORDER BY events DESC`,
      s.params
    );

    const trendRows = await pool.query(
      `SELECT r.registered_at FROM registrations r JOIN events e ON e.id=r.event_id
       ${where ? 'WHERE e.organizer_id = $1 AND ' : 'WHERE '} r.registered_at >= NOW() - INTERVAL '14 days'`,
      s.params
    );
    const trendMap = {};
    for (const row of trendRows.rows) {
      const day = new Date(row.registered_at).toISOString().slice(0, 10);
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
