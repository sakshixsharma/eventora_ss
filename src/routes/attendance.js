const express = require('express');
const { body } = require('express-validator');
const { pool } = require('../config/db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { handleValidation } = require('../utils/validate');

const router = express.Router();

async function canManageEvent(user, eventId) {
  const ev = await pool.query('SELECT * FROM events WHERE id=$1', [eventId]);
  if (!ev.rowCount) return { ok: false, status: 404, error: 'Event not found' };
  const event = ev.rows[0];
  if (user.role === 'admin' || Number(event.organizer_id) === Number(user.id)) return { ok: true, event };
  return { ok: false, status: 403, error: 'Forbidden' };
}

async function presentCount(eventId) {
  const r = await pool.query(`SELECT COUNT(*)::int AS count FROM attendance WHERE event_id=$1`, [eventId]);
  return r.rows[0].count;
}

function inCheckInWindow(event, now = new Date()) {
  const start = new Date(event.starts_at).getTime() - 2 * 60 * 60 * 1000;
  const end = new Date(event.ends_at).getTime();
  return now.getTime() >= start && now.getTime() <= end;
}

router.get('/event/:eventId', requireAuth, requireRole('admin', 'organizer'), async (req, res, next) => {
  try {
    const eventId = Number(req.params.eventId);
    if (!Number.isInteger(eventId)) return res.status(400).json({ error: 'Invalid event id' });
    const perm = await canManageEvent(req.session.user, eventId);
    if (!perm.ok) return res.status(perm.status).json({ error: perm.error });
    const rows = await pool.query(
      `SELECT a.*, u.name, u.email, u.roll_number FROM attendance a
       JOIN users u ON u.id = a.user_id WHERE a.event_id=$1 ORDER BY a.checked_in_at DESC`,
      [eventId]
    );
    res.json({ attendance: rows.rows });
  } catch (err) { next(err); }
});

// QR token verification and manual fallback share one server-side decision.
router.post(
  '/verify',
  requireAuth,
  requireRole('admin', 'organizer'),
  [
    body('event_id').isInt({ min: 1 }).toInt(),
    body('token').optional({ values: 'falsy' }).trim().isLength({ max: 100 }),
    body('reference').optional({ values: 'falsy' }).trim().isLength({ max: 100 }),
    body('method').optional().isIn(['QR', 'Manual']),
    body('override').optional().isBoolean().toBoolean(),
    body('note').optional({ values: 'falsy' }).trim().isLength({ max: 255 }),
  ],
  handleValidation,
  async (req, res, next) => {
    try {
      const { event_id: eventId, token, reference, method, override, note } = req.body;
      const perm = await canManageEvent(req.session.user, eventId);
      if (!perm.ok) return res.status(perm.status).json({ error: perm.error });

      let found;
      if (token) {
        const r = await pool.query(
          `SELECT r.*, u.name AS student, u.roll_number
           FROM registrations r JOIN users u ON u.id = r.user_id
           WHERE r.qr_token=$1`,
          [token]
        );
        found = r.rows[0];
      } else if (reference) {
        const r = await pool.query(
          `SELECT r.*, u.name AS student, u.roll_number
           FROM registrations r JOIN users u ON u.id = r.user_id
           WHERE r.event_id=$1 AND (r.registration_code=$2 OR u.roll_number=$2)
           ORDER BY r.registered_at DESC LIMIT 1`,
          [eventId, reference]
        );
        found = r.rows[0];
      }
      if (!found) return res.json({ status: 'invalid', message: 'Invalid pass' });

      if (Number(found.event_id) !== Number(eventId)) {
        return res.json({ status: 'rejected', message: 'This pass belongs to a different event' });
      }
      if (found.status === 'cancelled') {
        return res.json({ status: 'rejected', message: 'This registration was cancelled' });
      }
      if (perm.event.status === 'cancelled') {
        return res.json({ status: 'rejected', message: 'This event was cancelled' });
      }

      const prior = await pool.query(
        `SELECT * FROM attendance WHERE event_id=$1 AND user_id=$2`,
        [eventId, found.user_id]
      );
      if (prior.rowCount) {
        return res.json({
          status: 'duplicate',
          message: 'Already checked in',
          student: found.student,
          roll: found.roll_number,
          time: prior.rows[0].checked_in_at,
          present_count: await presentCount(eventId),
        });
      }

      const forced = Boolean(override) && req.session.user.role === 'admin';
      if (!forced && !inCheckInWindow(perm.event)) {
        return res.json({ status: 'rejected', message: 'Check-in window is closed' });
      }

      const methodValue = method || (token ? 'QR' : 'Manual');
      const ins = await pool.query(
        `INSERT INTO attendance (event_id,user_id,marked_by,method,note)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (event_id,user_id) DO NOTHING RETURNING *`,
        [eventId, found.user_id, req.session.user.id, methodValue, note || null]
      );
      if (!ins.rowCount) {
        const existing = await pool.query(
          `SELECT * FROM attendance WHERE event_id=$1 AND user_id=$2`, [eventId, found.user_id]
        );
        return res.json({
          status: 'duplicate',
          message: 'Already checked in',
          student: found.student,
          roll: found.roll_number,
          time: existing.rows[0].checked_in_at,
          present_count: await presentCount(eventId),
        });
      }
      await pool.query(
        `UPDATE registrations SET status='attended' WHERE event_id=$1 AND user_id=$2`,
        [eventId, found.user_id]
      );
      return res.status(201).json({
        status: 'success',
        message: 'Checked in',
        student: found.student,
        roll: found.roll_number,
        time: ins.rows[0].checked_in_at,
        present_count: await presentCount(eventId),
      });
    } catch (err) { next(err); }
  }
);

// Kept for compatibility with older clients that check in by user id.
router.post(
  '/check-in',
  requireAuth,
  requireRole('admin', 'organizer'),
  [body('event_id').isInt({ min: 1 }).toInt(), body('user_id').isInt({ min: 1 }).toInt()],
  handleValidation,
  async (req, res, next) => {
    try {
      const { event_id, user_id } = req.body;
      const perm = await canManageEvent(req.session.user, event_id);
      if (!perm.ok) return res.status(perm.status).json({ error: perm.error });
      const reg = await pool.query('SELECT * FROM registrations WHERE event_id=$1 AND user_id=$2 AND status=\'registered\'', [event_id, user_id]);
      if (!reg.rowCount) return res.status(400).json({ error: 'User is not registered for this event' });
      const existing = await pool.query('SELECT * FROM attendance WHERE event_id=$1 AND user_id=$2', [event_id, user_id]);
      if (existing.rowCount) return res.status(409).json({ error: 'Already checked in', attendance: existing.rows[0] });
      const ins = await pool.query(
        `INSERT INTO attendance (event_id, user_id, marked_by, method) VALUES ($1,$2,$3,'Manual') RETURNING *`,
        [event_id, user_id, req.session.user.id]
      );
      await pool.query(`UPDATE registrations SET status='attended' WHERE event_id=$1 AND user_id=$2`, [event_id, user_id]);
      res.status(201).json({ attendance: ins.rows[0] });
    } catch (err) { next(err); }
  }
);

router.post(
  '/unmark',
  requireAuth,
  requireRole('admin', 'organizer'),
  [body('event_id').isInt({ min: 1 }).toInt(), body('user_id').isInt({ min: 1 }).toInt()],
  handleValidation,
  async (req, res, next) => {
    try {
      const { event_id, user_id } = req.body;
      const perm = await canManageEvent(req.session.user, event_id);
      if (!perm.ok) return res.status(perm.status).json({ error: perm.error });
      await pool.query('DELETE FROM attendance WHERE event_id=$1 AND user_id=$2', [event_id, user_id]);
      await pool.query(`UPDATE registrations SET status='registered' WHERE event_id=$1 AND user_id=$2 AND status='attended'`, [event_id, user_id]);
      res.json({ ok: true });
    } catch (err) { next(err); }
  }
);

module.exports = router;
