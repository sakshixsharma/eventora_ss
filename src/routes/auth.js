const express = require('express');
const bcrypt = require('bcrypt');
const { body } = require('express-validator');
const { pool } = require('../config/db');
const { requireAuth } = require('../middleware/auth');
const { handleValidation } = require('../utils/validate');
const { isUniqueViolation } = require('../utils/codes');

const router = express.Router();

const USER_SELECT = 'id, name, email, role, department, roll_number, phone, is_active, created_at';

function safeUser(row) {
  if (!row) return null;
  const id = Number(row.id);
  const role = typeof row.role === 'string' ? row.role.trim().toLowerCase() : '';
  const email = typeof row.email === 'string' ? row.email.trim().toLowerCase() : '';
  const name = typeof row.name === 'string' ? row.name.trim() : '';
  if (!Number.isInteger(id) || id <= 0 || !email || !name || !role) return null;
  return {
    id,
    name,
    email,
    role,
    department: row.department ?? null,
    roll_number: row.roll_number ?? null,
    phone: row.phone ?? null,
    is_active: Boolean(row.is_active),
    created_at: row.created_at ?? null,
  };
}

router.post(
  '/register',
  [
    body('name').trim().notEmpty().withMessage('Name is required'),
    body('email').trim().isEmail().normalizeEmail().withMessage('Valid email required'),
    body('password').isLength({ min: 8 }).withMessage('Password must be at least 8 characters'),
    body('department').optional({ values: 'falsy' }).trim().isLength({ max: 120 }),
    body('roll_number').optional({ values: 'falsy' }).trim().isLength({ max: 50 }),
    body('phone').optional({ values: 'falsy' }).trim().isLength({ max: 30 }),
  ],
  handleValidation,
  async (req, res, next) => {
    try {
      const { name, password, department, roll_number, phone } = req.body;
      const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : req.body.email;
      const existing = await pool.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [email]);
      if (existing.rowCount) return res.status(409).json({ error: 'Email already registered' });
      if (roll_number) {
        const roll = await pool.query('SELECT id FROM users WHERE roll_number = $1', [roll_number]);
        if (roll.rowCount) return res.status(409).json({ error: 'Roll number already registered' });
      }
      const passwordHash = await bcrypt.hash(password, 12);
      const result = await pool.query(
        `INSERT INTO users (name, email, password_hash, role, department, roll_number, phone)
         VALUES ($1,$2,$3,'student',$4,$5,$6)
         RETURNING ${USER_SELECT}`,
        [name, email, passwordHash, department || null, roll_number || null, phone || null]
      );
      const user = safeUser(result.rows[0]);
      if (!user) {
        console.error('Register failed: inserted user row missing required fields');
        return res.status(500).json({ error: 'Registration failed' });
      }
      req.session.regenerate((err) => {
        if (err) return next(err);
        req.session.user = { id: user.id, role: user.role, email: user.email, name: user.name };
        req.session.save((saveErr) => {
          if (saveErr) return next(saveErr);
          return res.status(201).json({ user });
        });
      });
    } catch (err) {
      if (isUniqueViolation(err)) return res.status(409).json({ error: 'Email or roll number already registered' });
      return next(err);
    }
  }
);

router.post(
  '/login',
  [
    body('email').trim().isEmail().normalizeEmail().withMessage('Valid email required'),
    body('password').notEmpty().withMessage('Password is required'),
  ],
  handleValidation,
  async (req, res, next) => {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : req.body.email;
    const redactedEmail = typeof email === 'string' ? email.replace(/(^.).*(@.*$)/, '$1***$2') : 'invalid';
    try {
      const { password } = req.body;
      // Case-insensitive lookup handles legacy/mixed-case stored emails safely.
      const result = await pool.query(
        `SELECT ${USER_SELECT}, password_hash
         FROM users
         WHERE LOWER(email) = LOWER($1)
         LIMIT 1`,
        [email]
      );
      const user = result.rows[0];

      // Safe server-side diagnostics for ops logs; never log passwords or hashes.
      if (!user) {
        console.warn(`Login rejected: user_not_found email=${redactedEmail}`);
        return res.status(401).json({ error: 'Invalid credentials' });
      }
      if (!user.is_active) {
        console.warn(`Login rejected: inactive user_id=${user.id} role=${user.role}`);
        return res.status(401).json({ error: 'Invalid credentials' });
      }
      if (typeof user.password_hash !== 'string' || user.password_hash.length < 20) {
        console.warn(`Login rejected: invalid_password_hash user_id=${user.id} role=${user.role}`);
        return res.status(401).json({ error: 'Invalid credentials' });
      }
      let ok = false;
      try {
        ok = await bcrypt.compare(password, user.password_hash);
      } catch (err) {
        console.warn(`Login rejected: password_compare_error user_id=${user.id} role=${user.role} code=${err && err.code ? err.code : 'unknown'}`);
        return res.status(401).json({ error: 'Invalid credentials' });
      }
      if (!ok) {
        console.warn(`Login rejected: password_mismatch user_id=${user.id} role=${user.role}`);
        return res.status(401).json({ error: 'Invalid credentials' });
      }
      const safe = safeUser(user);
      if (!safe) {
        console.error('Login failed: user row missing required fields', { user_id: user.id });
        return res.status(500).json({ error: 'Authentication failed' });
      }
      if (!req.session) {
        console.error('Login failed: session unavailable');
        return res.status(500).json({ error: 'Authentication failed' });
      }
      return req.session.regenerate((regenErr) => {
        if (regenErr) {
          console.error(`Login failed: session_regenerate code=${regenErr.code || 'unknown'} name=${regenErr.name || 'Error'} message=${regenErr.message || 'unknown'}`);
          if (regenErr.stack) console.error(regenErr.stack);
          return res.status(500).json({ error: 'Authentication failed' });
        }
        req.session.user = { id: safe.id, role: safe.role, email: safe.email, name: safe.name };
        return req.session.save((saveErr) => {
          if (saveErr) {
            console.error(`Login failed: session_save code=${saveErr.code || 'unknown'} name=${saveErr.name || 'Error'} message=${saveErr.message || 'unknown'}`);
            if (saveErr.stack) console.error(saveErr.stack);
            return res.status(500).json({ error: 'Authentication failed' });
          }
          return res.json({ user: safe });
        });
      });
    } catch (err) {
      console.error(`Login failed: unhandled code=${err && err.code ? err.code : 'unknown'} name=${err && err.name ? err.name : 'Error'} message=${err && err.message ? err.message : 'unknown'} email=${redactedEmail}`);
      if (err && err.stack) console.error(err.stack);
      return res.status(500).json({ error: 'Authentication failed' });
    }
  }
);

router.post('/logout', (req, res, next) => {
  req.session.destroy((err) => {
    if (err) return next(err);
    res.clearCookie('eventora.sid');
    return res.json({ ok: true });
  });
});

router.get('/me', requireAuth, async (req, res, next) => {
  try {
    const sessionUser = req.session && req.session.user;
    const sessionUserId = Number(sessionUser && sessionUser.id);
    if (!Number.isInteger(sessionUserId) || sessionUserId <= 0) {
      console.warn('Auth /me rejected: invalid session user id');
      if (req.session) {
        return req.session.destroy(() => res.status(401).json({ error: 'Authentication required' }));
      }
      return res.status(401).json({ error: 'Authentication required' });
    }

    const result = await pool.query(`SELECT ${USER_SELECT} FROM users WHERE id = $1`, [sessionUserId]);
    if (!result.rowCount) {
      console.warn(`Auth /me rejected: session user missing user_id=${sessionUserId}`);
      if (req.session) {
        return req.session.destroy(() => res.status(401).json({ error: 'Authentication required' }));
      }
      return res.status(401).json({ error: 'Authentication required' });
    }

    const safe = safeUser(result.rows[0]);
    if (!safe || !safe.is_active) {
      console.warn(`Auth /me rejected: inactive/invalid user_id=${sessionUserId}`);
      if (req.session) {
        return req.session.destroy(() => res.status(401).json({ error: 'Authentication required' }));
      }
      return res.status(401).json({ error: 'Authentication required' });
    }

    // Keep session identity fresh for role/name changes without exposing secrets.
    req.session.user = { id: safe.id, role: safe.role, email: safe.email, name: safe.name };
    return res.json({ user: safe });
  } catch (err) {
    const code = err && err.code ? err.code : 'unknown';
    const name = err && err.name ? err.name : 'Error';
    console.error(`Auth /me failed: code=${code} name=${name} message=${err && err.message ? err.message : 'unknown'}`);
    if (err && err.stack) console.error(err.stack);
    return res.status(500).json({ error: 'Unable to load authenticated user' });
  }
});

module.exports = router;
