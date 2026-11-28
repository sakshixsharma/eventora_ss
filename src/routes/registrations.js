const express = require('express');
const QRCode = require('qrcode');
const { body } = require('express-validator');
const { pool } = require('../config/db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { handleValidation } = require('../utils/validate');
const { registrationCode, qrToken, isUniqueViolation } = require('../utils/codes');

const router = express.Router();

router.get('/me', requireAuth, async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT r.*, e.title, e.starts_at, e.ends_at, e.registration_deadline, e.venue, e.category,
              e.status AS event_status, e.image_path,
              CASE WHEN a.id IS NOT NULL THEN true ELSE false END AS checked_in
       FROM registrations r
       JOIN events e ON e.id = r.event_id
       LEFT JOIN attendance a ON a.event_id = r.event_id AND a.user_id = r.user_id
       WHERE r.user_id = $1 ORDER BY r.registered_at DESC`,
      [req.session.user.id]
    );
    res.json({ registrations: result.rows });
  } catch (err) { next(err); }
});

router.get('/event/:eventId', requireAuth, requireRole('admin', 'organizer'), async (req, res, next) => {
  try {
    const eventId = Number(req.params.eventId);
    if (!Number.isInteger(eventId)) return res.status(400).json({ error: 'Invalid event id' });
    const eventRes = await pool.query('SELECT * FROM events WHERE id=$1', [eventId]);
    if (!eventRes.rowCount) return res.status(404).json({ error: 'Event not found' });
    const event = eventRes.rows[0];
    const user = req.session.user;
    if (user.role !== 'admin' && Number(event.organizer_id) !== Number(user.id)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const regs = await pool.query(
      `SELECT r.*, u.name, u.email, u.department, u.roll_number,
              a.id AS attendance_id, a.checked_in_at, a.method AS attendance_method
       FROM registrations r
       JOIN users u ON u.id = r.user_id
       LEFT JOIN attendance a ON a.event_id = r.event_id AND a.user_id = r.user_id
       WHERE r.event_id=$1 ORDER BY r.registered_at DESC`,
      [eventId]
    );
    res.json({ registrations: regs.rows });
  } catch (err) { next(err); }
});

// A student may only open their own pass. The QR encodes the opaque token only.
router.get('/:id/pass', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid registration id' });
    const result = await pool.query(
      `SELECT r.*, u.name AS student_name, u.roll_number, u.department,
              e.title AS event_title, e.starts_at, e.ends_at, e.venue, e.category, e.status AS event_status
       FROM registrations r
       JOIN users u ON u.id = r.user_id
       JOIN events e ON e.id = r.event_id
       WHERE r.id = $1`,
      [id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Registration not found' });
    const pass = result.rows[0];
    if (Number(pass.user_id) !== Number(req.session.user.id)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    if (!pass.qr_token) return res.status(409).json({ error: 'Pass is not available for this registration' });
    const qrSvg = await QRCode.toString(pass.qr_token, { type: 'svg', margin: 1, width: 256 });
    res.json({ pass, qrSvg });
  } catch (err) { next(err); }
});

router.post(
  '/',
  requireAuth,
  requireRole('student'),
  [body('event_id').isInt({ min: 1 }).toInt()],
  handleValidation,
  async (req, res, next) => {
    const client = await pool.connect();
    try {
      const userId = req.session.user.id;
      const eventId = req.body.event_id;
      await client.query('BEGIN');
      const eventRes = await client.query('SELECT * FROM events WHERE id=$1 FOR UPDATE', [eventId]);
      if (!eventRes.rowCount) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Event not found' });
      }
      const event = eventRes.rows[0];
      const deadline = event.registration_deadline ? new Date(event.registration_deadline).getTime() : NaN;
      if (event.status !== 'published') {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Registration is closed' });
      }
      if (!Number.isNaN(deadline) && Date.now() >= deadline) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Registration deadline has passed' });
      }
      const existing = await client.query('SELECT * FROM registrations WHERE event_id=$1 AND user_id=$2', [eventId, userId]);
      if (existing.rowCount && existing.rows[0].status === 'registered') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Already registered' });
      }
      const countRes = await client.query(
        `SELECT COUNT(*)::int AS count FROM registrations WHERE event_id=$1 AND status='registered'`,
        [eventId]
      );
      if (countRes.rows[0].count >= event.capacity) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Event is full' });
      }

      // Re-check capacity inside the write itself. `SELECT ... FOR UPDATE`
      // above serializes competing transactions on real PostgreSQL; the
      // conditional write keeps the invariant even when row locks are not
      // emulated (for example in the in-memory test shim).
      let regId;
      if (existing.rowCount) {
        regId = existing.rows[0].id;
        const capacityCondition = `(SELECT COUNT(*)::int FROM registrations
            WHERE event_id=$4::int AND status='registered') < (SELECT capacity FROM events WHERE id=$4::int)`;
        const reactivated = await client.query(
          `UPDATE registrations
           SET status='registered', registered_at=NOW(), cancelled_at=NULL,
               registration_code=$1, qr_token=$2
           WHERE id=$3::int AND ${capacityCondition} RETURNING id`,
          [registrationCode(regId), qrToken(), regId, eventId]
        );
        if (!reactivated.rowCount) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: 'Event is full' });
        }
      } else {
        const capacityCondition = `(SELECT COUNT(*)::int FROM registrations
            WHERE event_id=$3::int AND status='registered') < (SELECT capacity FROM events WHERE id=$3::int)`;
        const inserted = await client.query(
          `INSERT INTO registrations (event_id,user_id,status)
           SELECT $1::int, $2::int, 'registered' WHERE ${capacityCondition} RETURNING id`,
          [eventId, userId, eventId]
        );
        if (!inserted.rowCount) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: 'Event is full' });
        }
        regId = inserted.rows[0].id;
        await client.query(
          `UPDATE registrations SET registration_code=$1, qr_token=$2 WHERE id=$3`,
          [registrationCode(regId), qrToken(), regId]
        );
      }
      await client.query(`INSERT INTO notifications (user_id,message) VALUES ($1,$2)`, [userId, `You registered for "${event.title}".`]);
      await client.query('COMMIT');
      const final = await pool.query('SELECT * FROM registrations WHERE id=$1', [regId]);
      res.status(201).json({ registration: final.rows[0] });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if (isUniqueViolation(err)) return res.status(409).json({ error: 'Already registered' });
      return next(err);
    } finally {
      client.release();
    }
  }
);

router.post('/:id/cancel', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid registration id' });
    const regRes = await pool.query(
      `SELECT r.*, e.title, e.registration_deadline FROM registrations r
       JOIN events e ON e.id = r.event_id WHERE r.id=$1`,
      [id]
    );
    if (!regRes.rowCount) return res.status(404).json({ error: 'Registration not found' });
    const reg = regRes.rows[0];
    const user = req.session.user;
    if (user.role !== 'admin' && Number(reg.user_id) !== Number(user.id)) return res.status(403).json({ error: 'Forbidden' });
    if (reg.status === 'cancelled') return res.json({ registration: reg });
    if (reg.status === 'attended') return res.status(400).json({ error: 'Attendance has already been recorded' });
    const deadline = reg.registration_deadline ? new Date(reg.registration_deadline).getTime() : NaN;
    if (!Number.isNaN(deadline) && Date.now() >= deadline) {
      return res.status(400).json({ error: 'Cancellation deadline has passed' });
    }
    const upd = await pool.query(
      `UPDATE registrations SET status='cancelled', cancelled_at=NOW() WHERE id=$1 RETURNING *`,
      [id]
    );
    await pool.query(
      `INSERT INTO notifications (user_id,message) VALUES ($1,$2)`,
      [reg.user_id, `Your registration for "${reg.title}" was cancelled.`]
    );
    res.json({ registration: upd.rows[0] });
  } catch (err) { next(err); }
});

module.exports = router;
