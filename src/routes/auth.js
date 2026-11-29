const express = require('express');
const bcrypt = require('bcrypt');
const { body } = require('express-validator');
const { pool } = require('../config/db');
const { requireAuth } = require('../middleware/auth');
const { handleValidation } = require('../utils/validate');
const { isUniqueViolation } = require('../utils/codes');
const { issueCsrfToken, ensureCsrfSid } = require('../middleware/csrf');
const { isProd } = require('../config/security');
const {
  logStageError,
  markStage,
  safeErrorCode,
  safeErrorCategory,
  stageError,
} = require('../utils/safe-diagnostics');

const router = express.Router();

const USER_SELECT_FIELDS = ['email', 'role', 'department', 'roll_number', 'phone', 'is_active', 'created_at'];
const NAME_CANDIDATES = ['name', 'full_name'];
const PASSWORD_CANDIDATES = ['password_hash', 'password', 'hashed_password', 'password_digest'];

let userSchemaPromise = null;

function quoteIdent(name) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
    throw new Error('Unsafe SQL identifier');
  }
  return `"${name}"`;
}

async function detectUserSchema() {
  let colsResult;
  try {
    colsResult = await pool.query(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'users'`
    );
  } catch (err) {
    throw markStage(err, 'schema.columns');
  }
  const available = new Set(colsResult.rows.map((r) => r.column_name).filter(Boolean));
  if (available.size === 0) {
    throw stageError('schema.columns', 'USERS_TABLE_NOT_FOUND', 'Users table not found');
  }

  let pkResult;
  try {
    pkResult = await pool.query(
      `SELECT kcu.column_name
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name
        AND tc.table_schema = kcu.table_schema
        AND tc.table_name = kcu.table_name
       WHERE tc.table_schema = 'public'
         AND tc.table_name = 'users'
         AND tc.constraint_type = 'PRIMARY KEY'
       ORDER BY kcu.ordinal_position`
    );
  } catch (err) {
    throw markStage(err, 'schema.primary_key');
  }
  const pks = pkResult.rows.map((r) => r.column_name).filter(Boolean);
  let idCol = null;
  if (pks.length === 1) {
    idCol = pks[0];
  } else if (pks.length > 1) {
    throw stageError('schema.primary_key', 'AMBIGUOUS_PRIMARY_KEY', 'Ambiguous users primary key');
  } else {
    // Metadata PK not found (can happen in limited test DBs); fall back to a single supported candidate.
    const candidates = ['id', 'user_id', 'uid', 'user_uuid', 'uuid'].filter((c) => available.has(c));
    if (candidates.length === 1) idCol = candidates[0];
    else if (candidates.length > 1) {
      throw stageError('schema.primary_key', 'AMBIGUOUS_PRIMARY_KEY_COLUMN', 'Ambiguous users primary key column');
    } else {
      throw stageError('schema.primary_key', 'PRIMARY_KEY_NOT_FOUND', 'Users primary key not found');
    }
  }
  try {
    quoteIdent(idCol);
  } catch (err) {
    throw markStage(err, 'schema.identifier');
  }
  if (!available.has(idCol)) {
    throw stageError('schema.identifier', 'PRIMARY_KEY_COLUMN_MISSING', 'Users primary key column missing');
  }

  const passwordCol = PASSWORD_CANDIDATES.find((c) => available.has(c));
  if (!passwordCol) {
    throw stageError('schema.password_column', 'PASSWORD_COLUMN_NOT_FOUND', 'Users password hash column not found');
  }

  const nameCol = NAME_CANDIDATES.find((c) => available.has(c));
  if (!nameCol) {
    throw stageError('schema.required_columns', 'NAME_COLUMN_MISSING', 'Users name column missing');
  }
  const selectCols = USER_SELECT_FIELDS.filter((c) => available.has(c) && c !== nameCol);
  for (const required of ['email', 'role']) {
    if (!available.has(required)) {
      throw stageError('schema.required_columns', 'REQUIRED_COLUMN_MISSING', 'Users required column missing');
    }
  }

  return { idCol, passwordCol, nameCol, selectCols };
}

async function getUserSchema() {
  if (!userSchemaPromise) {
    userSchemaPromise = detectUserSchema().catch((err) => {
      userSchemaPromise = null;
      throw err;
    });
  }
  return userSchemaPromise;
}

async function userSelectSql() {
  const schema = await getUserSchema();
  // Normalize alternate name columns (for example full_name) to the canonical
  // "name" field used by the rest of the auth flow and frontend.
  const cols = [
    quoteIdent(schema.idCol),
    ...schema.selectCols.map(quoteIdent),
    `${quoteIdent(schema.nameCol)} AS "name"`,
  ];
  return { ...schema, select: cols.join(', ') };
}

function rowUserId(row, schemaOrIdCol) {
  if (!row) return undefined;
  const idCol = typeof schemaOrIdCol === 'string' ? schemaOrIdCol : schemaOrIdCol && schemaOrIdCol.idCol;
  if (idCol && row[idCol] !== undefined) return row[idCol];
  if (row.id !== undefined) return row.id;
  if (row.user_id !== undefined) return row.user_id;
  return undefined;
}

function safeUser(row, schemaOrIdCol) {
  if (!row) return null;
  const schema = typeof schemaOrIdCol === 'object' ? schemaOrIdCol : { idCol: schemaOrIdCol };
  const rawId = rowUserId(row, schema);
  const id = Number(rawId);
  const role = typeof row.role === 'string' ? row.role.trim().toLowerCase() : '';
  const email = typeof row.email === 'string' ? row.email.trim().toLowerCase() : '';
  const name = typeof row.name === 'string' ? row.name.trim() : '';
  if (!Number.isInteger(id) || id <= 0 || !email || !name || !role) return null;
  const isActive = row.is_active === undefined ? true : Boolean(row.is_active);
  return {
    id,
    name,
    email,
    role,
    department: row.department ?? null,
    roll_number: row.roll_number ?? null,
    phone: row.phone ?? null,
    is_active: isActive,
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
      const schema = await userSelectSql();
      const existing = await pool.query(`SELECT ${quoteIdent(schema.idCol)} FROM users WHERE LOWER(email) = LOWER($1)`, [email]);
      if (existing.rowCount) return res.status(409).json({ error: 'Email already registered' });
      if (roll_number) {
        const roll = await pool.query(`SELECT ${quoteIdent(schema.idCol)} FROM users WHERE roll_number = $1`, [roll_number]);
        if (roll.rowCount) return res.status(409).json({ error: 'Roll number already registered' });
      }
      const passwordHash = await bcrypt.hash(password, 12);
      // Build insert safely using the detected name column and schema.
      const cols = [schema.nameCol, 'email', schema.passwordCol, 'role'];
      const vals = [name, email, passwordHash, 'student'];
      if (schema.selectCols.includes('department') || true) { cols.push('department'); vals.push(department || null); }
      if (schema.selectCols.includes('roll_number') || true) { cols.push('roll_number'); vals.push(roll_number || null); }
      if (schema.selectCols.includes('phone') || true) { cols.push('phone'); vals.push(phone || null); }
      const placeholders = cols.map((_, i) => `$${i + 1}`).join(',');
      const result = await pool.query(
        `INSERT INTO users (${cols.map(quoteIdent).join(', ')})
         VALUES (${placeholders})
         RETURNING ${schema.select}`,
        vals
      );
      const user = safeUser(result.rows[0], schema);
      if (!user) {
        console.error('Register failed: inserted user row missing required fields');
        return res.status(500).json({ error: 'Registration failed' });
      }
      req.session.regenerate((err) => {
        if (err) return next(err);
        req.session.user = { id: user.id, role: user.role, email: user.email, name: user.name };
        ensureCsrfSid(req);
        req.session.save((saveErr) => {
          if (saveErr) return next(saveErr);
          try {
            const csrfToken = issueCsrfToken(req, res, true);
            return res.status(201).json({ user, csrfToken });
          } catch (csrfErr) {
            return next(csrfErr);
          }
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
    try {
      const { password } = req.body;
      const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : req.body.email;
      let schema;
      try {
        schema = await userSelectSql();
      } catch (err) {
        throw markStage(err, 'schema.detect');
      }
      let pwCol;
      try {
        pwCol = quoteIdent(schema.passwordCol);
      } catch (err) {
        throw markStage(err, 'login.query_build');
      }
      let result;
      try {
        // Case-insensitive lookup handles legacy/mixed-case stored emails safely.
        result = await pool.query(
          `SELECT ${schema.select}, ${pwCol} AS "password_hash"
           FROM users
           WHERE LOWER(email) = LOWER($1)
           LIMIT 1`,
          [email]
        );
      } catch (err) {
        throw markStage(err, 'user.lookup');
      }
      const user = result.rows[0];

      if (!user) {
        console.warn('stage=login.user_lookup code=none category=user_not_found');
        return res.status(401).json({ error: 'Invalid credentials' });
      }
      if (user.is_active === false) {
        console.warn('stage=login.user_active code=none category=inactive_user');
        return res.status(401).json({ error: 'Invalid credentials' });
      }
      if (typeof user.password_hash !== 'string' || user.password_hash.length < 20) {
        console.warn('stage=login.password_hash code=none category=invalid_hash');
        return res.status(401).json({ error: 'Invalid credentials' });
      }
      let ok = false;
      try {
        ok = await bcrypt.compare(password, user.password_hash);
      } catch (err) {
        console.warn(`stage=login.password_compare code=${safeErrorCode(err)} category=${safeErrorCategory(err)}`);
        return res.status(401).json({ error: 'Invalid credentials' });
      }
      if (!ok) {
        console.warn('stage=login.password_compare code=none category=password_mismatch');
        return res.status(401).json({ error: 'Invalid credentials' });
      }
      const safe = safeUser(user, schema);
      if (!safe) {
        logStageError('login.user_serialize', stageError('login.user_serialize', 'USER_ROW_INVALID', 'User row missing required fields', 'auth_error'));
        return res.status(500).json({ error: 'Authentication failed' });
      }
      if (!req.session) {
        logStageError('login.session_available', stageError('login.session_available', 'SESSION_UNAVAILABLE', 'Session unavailable', 'session_error'));
        return res.status(500).json({ error: 'Authentication failed' });
      }
      return req.session.regenerate((regenErr) => {
        if (regenErr) {
          logStageError('login.session_regenerate', regenErr);
          return res.status(500).json({ error: 'Authentication failed' });
        }
        req.session.user = { id: safe.id, role: safe.role, email: safe.email, name: safe.name };
        ensureCsrfSid(req);
        return req.session.save((saveErr) => {
          if (saveErr) {
            logStageError('login.session_save', saveErr);
            return res.status(500).json({ error: 'Authentication failed' });
          }
          try {
            // Rotate CSRF token after session regeneration to keep it bound to current session.
            const csrfToken = issueCsrfToken(req, res, true);
            return res.json({ user: safe, csrfToken });
          } catch (csrfErr) {
            logStageError('login.csrf_rotate', csrfErr);
            return res.status(500).json({ error: 'Authentication failed' });
          }
        });
      });
    } catch (err) {
      logStageError(err && err.stage ? err.stage : 'login.unhandled', err);
      return res.status(500).json({ error: 'Authentication failed' });
    }
  }
);

router.post('/logout', (req, res, next) => {
  if (!req.session) {
    res.clearCookie('eventora.sid');
    return res.json({ ok: true });
  }
  req.session.destroy((err) => {
    if (err) return next(err);
    const secure = isProd ? '; Secure' : '';
    const sameSite = isProd ? 'None' : 'Lax';
    res.setHeader('Set-Cookie', [
      `eventora.sid=; Path=/; Max-Age=0; HttpOnly; SameSite=${sameSite}${secure}`,
      `eventora.x-csrf-token=; Path=/; Max-Age=0; SameSite=${sameSite}${secure}`,
    ]);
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

    const schema = await userSelectSql();
    const result = await pool.query(`SELECT ${schema.select} FROM users WHERE ${quoteIdent(schema.idCol)} = $1`, [sessionUserId]);
    if (!result.rowCount) {
      console.warn(`Auth /me rejected: session user missing user_id=${sessionUserId}`);
      if (req.session) {
        return req.session.destroy(() => res.status(401).json({ error: 'Authentication required' }));
      }
      return res.status(401).json({ error: 'Authentication required' });
    }

    const safe = safeUser(result.rows[0], schema);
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
