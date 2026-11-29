const express = require('express');
const { body, query } = require('express-validator');
const { pool } = require('../config/db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { upload } = require('../middleware/upload');
const { handleValidation } = require('../utils/validate');

const router = express.Router();

function canManageEvent(user, event) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  return user.role === 'organizer' && Number(event.organizer_id) === Number(user.id);
}

const eventListSchemaCache = new WeakMap();

function quoteIdent(name) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
    throw new Error('Unsafe SQL identifier rejected');
  }
  return `"${name}"`;
}

function qual(alias, name) {
  return `${alias}.${quoteIdent(name)}`;
}

async function detectEventListSchema() {
  let colsResult;
  try {
    colsResult = await pool.query(
      `SELECT table_name, column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name IN ('users', 'events', 'registrations', 'categories', 'organizer_events')`
    );
  } catch (err) {
    throw err;
  }

  const available = new Map();
  for (const row of colsResult.rows) {
    if (!row.table_name || !row.column_name) continue;
    if (!available.has(row.table_name)) available.set(row.table_name, new Set());
    available.get(row.table_name).add(row.column_name);
  }

  const has = (table, column) => Boolean(available.get(table) && available.get(table).has(column));
  const requireColumn = (table, candidates, code) => {
    const found = candidates.find((candidate) => has(table, candidate));
    if (!found) {
      const err = new Error(`Required column missing for event listing: ${table}`);
      err.code = code;
      throw err;
    }
    quoteIdent(found);
    return found;
  };

  const eventIdCol = requireColumn('events', ['id', 'event_id'], 'EVENT_ID_COLUMN_MISSING');
  const eventStatusCol = requireColumn('events', ['status'], 'EVENT_STATUS_COLUMN_MISSING');
  const regEventCol = requireColumn('registrations', ['event_id'], 'REGISTRATION_EVENT_COLUMN_MISSING');
  const regStatusCol = requireColumn('registrations', ['status', 'registration_status'], 'REGISTRATION_STATUS_COLUMN_MISSING');
  const userNameCol = requireColumn('users', ['name', 'full_name'], 'USER_NAME_COLUMN_MISSING');

  for (const column of ['title', 'description', 'venue', 'capacity', 'registration_deadline', 'created_at']) {
    requireColumn('events', [column], `EVENT_${column.toUpperCase()}_COLUMN_MISSING`);
  }

  let categoryExpr;
  let categoryJoinSql = '';
  if (has('events', 'category')) {
    categoryExpr = qual('e', 'category');
  } else if (has('events', 'category_id') && has('categories', 'category_id') && has('categories', 'category_name')) {
    categoryJoinSql = `LEFT JOIN "categories" c ON ${qual('c', 'category_id')} = ${qual('e', 'category_id')}`;
    categoryExpr = qual('c', 'category_name');
  } else {
    const err = new Error('Required category columns missing for event listing');
    err.code = 'EVENT_CATEGORY_COLUMNS_MISSING';
    throw err;
  }

  let startsExpr;
  let endsExpr;
  if (has('events', 'starts_at') && has('events', 'ends_at')) {
    startsExpr = qual('e', 'starts_at');
    endsExpr = qual('e', 'ends_at');
  } else if (has('events', 'event_date') && has('events', 'start_time') && has('events', 'end_time')) {
    // Live schema stores date and time separately; combine them into timestamps.
    const eventDateExpr = qual('e', 'event_date');
    startsExpr = `(${eventDateExpr} + ${qual('e', 'start_time')})`;
    endsExpr = `(${eventDateExpr} + ${qual('e', 'end_time')})`;
  } else {
    const err = new Error('Required event time columns missing for event listing');
    err.code = 'EVENT_TIME_COLUMNS_MISSING';
    throw err;
  }

  let imageExpr;
  if (has('events', 'image_path')) {
    imageExpr = qual('e', 'image_path');
  } else if (has('events', 'poster')) {
    imageExpr = qual('e', 'poster');
  } else {
    const err = new Error('Required event image column missing for event listing');
    err.code = 'EVENT_IMAGE_COLUMN_MISSING';
    throw err;
  }

  let organizerJoinSql;
  let organizerIdExpr;
  if (has('events', 'organizer_id') && has('users', 'id')) {
    organizerJoinSql = `LEFT JOIN "users" u ON ${qual('u', 'id')} = ${qual('e', 'organizer_id')}`;
    organizerIdExpr = qual('e', 'organizer_id');
  } else if (
    has('organizer_events', 'organizer_id')
    && has('organizer_events', 'event_id')
    && has('users', 'user_id')
  ) {
    organizerJoinSql = `LEFT JOIN "organizer_events" oe ON ${qual('oe', 'event_id')} = ${qual('e', eventIdCol)}
                        LEFT JOIN "users" u ON ${qual('u', 'user_id')} = ${qual('oe', 'organizer_id')}`;
    organizerIdExpr = qual('oe', 'organizer_id');
  } else {
    const err = new Error('Required organizer columns missing for event listing');
    err.code = 'EVENT_ORGANIZER_COLUMNS_MISSING';
    throw err;
  }

  return {
    eventIdCol,
    statusExpr: `${qual('e', eventStatusCol)}::text`,
    publishedFilterSql: `LOWER(${qual('e', eventStatusCol)}::text) = 'published'`,
    categoryExpr,
    categoryJoinSql,
    startsExpr,
    endsExpr,
    imageExpr,
    organizerJoinSql,
    organizerIdExpr,
    organizerNameExpr: qual('u', userNameCol),
    regEventCol,
    activeRegistrationSql: `LOWER(${qual('r', regStatusCol)}::text) IN ('registered','attended')`,
  };
}

async function getEventListSchema() {
  if (eventListSchemaCache.has(pool)) return eventListSchemaCache.get(pool);
  const schemaPromise = detectEventListSchema().catch((err) => {
    eventListSchemaCache.delete(pool);
    throw err;
  });
  eventListSchemaCache.set(pool, schemaPromise);
  return schemaPromise;
}

router.get(
  '/',
  [
    query('search').optional().isString().trim().isLength({ max: 200 }),
    query('category').optional().isString().trim().isLength({ max: 80 }),
    query('upcoming').optional().isIn(['true', 'false', '1', '0']),
    query('date').optional().matches(/^\d{4}-\d{2}-\d{2}$/),
    query('page').optional().isInt({ min: 1 }).toInt(),
    query('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
  ],
  handleValidation,
  async (req, res, next) => {
    try {
      const schema = await getEventListSchema();
      const { search = '', category = '', upcoming, date } = req.query;
      const page = req.query.page || 1;
      const limit = req.query.limit || 20;
      const offset = (page - 1) * limit;
      const where = [];
      const params = [];
      let i = 1;
      if (!req.session.user || req.session.user.role === 'student') {
        where.push(schema.publishedFilterSql);
      }
      if (search) { params.push(`%${search}%`); where.push(`(${qual('e', 'title')} ILIKE $${i} OR ${qual('e', 'description')} ILIKE $${i})`); i++; }
      if (category) { params.push(category); where.push(`${schema.categoryExpr} = $${i}`); i++; }
      if (upcoming === 'true' || upcoming === '1') { where.push(`${schema.startsExpr} >= NOW()`); }
      if (date) {
        const dayStart = new Date(`${date}T00:00:00.000Z`);
        if (!Number.isNaN(dayStart.getTime())) {
          params.push(dayStart.toISOString(), new Date(dayStart.getTime() + 86400000).toISOString());
          where.push(`${schema.startsExpr} >= $${i} AND ${schema.startsExpr} < $${i + 1}`);
          i += 2;
        }
      }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const countRes = await pool.query(
        `SELECT COUNT(*)::int AS total FROM "events" e ${schema.categoryJoinSql} ${whereSql}`,
        params
      );
      params.push(limit, offset);
      const listRes = await pool.query(
        `SELECT ${qual('e', schema.eventIdCol)} AS "id",
                ${qual('e', 'title')} AS "title",
                ${qual('e', 'description')} AS "description",
                ${qual('e', 'venue')} AS "venue",
                ${schema.categoryExpr} AS "category",
                ${schema.startsExpr} AS "starts_at",
                ${schema.endsExpr} AS "ends_at",
                ${qual('e', 'registration_deadline')} AS "registration_deadline",
                ${qual('e', 'capacity')} AS "capacity",
                ${schema.organizerIdExpr} AS "organizer_id",
                ${schema.statusExpr} AS "status",
                ${schema.imageExpr} AS "image_path",
                ${qual('e', 'created_at')} AS "created_at",
                ${schema.organizerNameExpr} AS "organizer_name",
                COALESCE(rc.registered_count, 0)::int AS "registered_count"
         FROM "events" e
         ${schema.categoryJoinSql}
         ${schema.organizerJoinSql}
         LEFT JOIN (
           SELECT ${qual('r', schema.regEventCol)} AS "event_id", COUNT(*)::int AS registered_count
           FROM "registrations" r
           WHERE ${schema.activeRegistrationSql}
           GROUP BY ${qual('r', schema.regEventCol)}
         ) rc ON rc."event_id" = ${qual('e', schema.eventIdCol)}
         ${whereSql}
         ORDER BY ${schema.startsExpr} ASC
         LIMIT $${i} OFFSET $${i + 1}`,
        params
      );
      const events = listRes.rows.map((e) => ({ ...e, seats_left: Math.max(0, e.capacity - e.registered_count) }));
      res.json({ events, page, limit, total: countRes.rows[0].total });
    } catch (err) { next(err); }
  }
);

router.get('/:id', async (req, res, next) => {
  try {
    const identifier = String(req.params.id || '').trim();
    if (!identifier) return res.status(400).json({ error: 'Invalid event id' });

    if (/^\d+\.\d+$/.test(identifier)) {
      return res.status(400).json({ error: 'Invalid event id' });
    }
    const isNumericIdentifier = /^\d+$/.test(identifier);
    const numericId = isNumericIdentifier ? Number(identifier) : null;
    if (isNumericIdentifier && !Number.isSafeInteger(numericId)) {
      return res.status(400).json({ error: 'Invalid event id' });
    }

    const schema = await getEventListSchema();
    const lookupSql = isNumericIdentifier
      ? `${qual('e', schema.eventIdCol)} = $1`
      : `LOWER(${qual('e', 'title')}) = LOWER($1)`;
    const lookupValue = isNumericIdentifier ? numericId : identifier;

    const result = await pool.query(
      `SELECT ${qual('e', schema.eventIdCol)} AS "id",
              ${qual('e', 'title')} AS "title",
              ${qual('e', 'description')} AS "description",
              ${qual('e', 'venue')} AS "venue",
              ${schema.categoryExpr} AS "category",
              ${schema.startsExpr} AS "starts_at",
              ${schema.endsExpr} AS "ends_at",
              ${qual('e', 'registration_deadline')} AS "registration_deadline",
              ${qual('e', 'capacity')} AS "capacity",
              ${schema.organizerIdExpr} AS "organizer_id",
              ${schema.statusExpr} AS "status",
              ${schema.imageExpr} AS "image_path",
              ${qual('e', 'created_at')} AS "created_at",
              ${schema.organizerNameExpr} AS "organizer_name",
              COALESCE(rc.registered_count, 0)::int AS "registered_count"
       FROM "events" e
       ${schema.categoryJoinSql}
       ${schema.organizerJoinSql}
       LEFT JOIN (
         SELECT ${qual('r', schema.regEventCol)} AS "event_id", COUNT(*)::int AS registered_count
         FROM "registrations" r
         WHERE ${schema.activeRegistrationSql}
         GROUP BY ${qual('r', schema.regEventCol)}
       ) rc ON rc."event_id" = ${qual('e', schema.eventIdCol)}
       WHERE ${lookupSql}
       ORDER BY ${schema.startsExpr} ASC
       LIMIT 1`,
      [lookupValue]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Event not found' });
    const event = result.rows[0];
    const user = req.session.user;
    const isPublished = String(event.status || '').toLowerCase() === 'published';
    if (!isPublished && !(user && (user.role === 'admin' || (user.role === 'organizer' && Number(event.organizer_id) === Number(user.id))))) {
      return res.status(404).json({ error: 'Event not found' });
    }
    res.json({ event: { ...event, seats_left: Math.max(0, event.capacity - event.registered_count) } });
  } catch (err) { next(err); }
});

const eventValidators = [
  body('title').trim().notEmpty().isLength({ max: 200 }),
  body('description').optional({ values: 'falsy' }).trim().isLength({ max: 5000 }),
  body('venue').optional({ values: 'falsy' }).trim().isLength({ max: 200 }),
  body('category').optional({ values: 'falsy' }).trim().isLength({ max: 80 }),
  body('starts_at').isISO8601().toDate(),
  body('ends_at').isISO8601().toDate(),
  body('capacity').isInt({ min: 0 }).toInt(),
  body('registration_deadline').optional().isISO8601().toDate(),
  body('organizer_id').optional().isInt({ min: 1 }).toInt(),
  body('status').optional().isIn(['draft', 'published', 'cancelled']),
];

router.post('/', requireAuth, requireRole('admin', 'organizer'), upload.single('image'), eventValidators, handleValidation, async (req, res, next) => {
  try {
    const user = req.session.user;
    const { title, description, venue, category, starts_at, ends_at, capacity, status } = req.body;
    const registrationDeadline = req.body.registration_deadline || new Date(Date.now() + 7 * 86400000);
    if (new Date(ends_at) < new Date(starts_at)) return res.status(400).json({ error: 'ends_at must be after starts_at' });
    if (new Date(registrationDeadline) > new Date(starts_at)) return res.status(400).json({ error: 'registration_deadline must be before starts_at' });
    const organizerId = user.role === 'organizer' ? user.id : (req.body.organizer_id ? Number(req.body.organizer_id) : user.id);
    const imagePath = req.file ? `/uploads/${req.file.filename}` : null;
    const result = await pool.query(
      `INSERT INTO events (title,description,venue,category,starts_at,ends_at,registration_deadline,capacity,organizer_id,status,image_path)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [title, description || '', venue || '', category || 'General', starts_at, ends_at, registrationDeadline, capacity, organizerId, status || 'draft', imagePath]
    );
    res.status(201).json({ event: result.rows[0] });
  } catch (err) { next(err); }
});

router.put('/:id', requireAuth, requireRole('admin', 'organizer'), upload.single('image'), eventValidators, handleValidation, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid event id' });
    const existing = await pool.query('SELECT * FROM events WHERE id = $1', [id]);
    if (!existing.rowCount) return res.status(404).json({ error: 'Event not found' });
    const event = existing.rows[0];
    if (!canManageEvent(req.session.user, event)) return res.status(403).json({ error: 'Forbidden' });
    const { title, description, venue, category, starts_at, ends_at, capacity, status } = req.body;
    const registrationDeadline = req.body.registration_deadline || event.registration_deadline;
    if (new Date(ends_at) < new Date(starts_at)) return res.status(400).json({ error: 'ends_at must be after starts_at' });
    if (registrationDeadline && new Date(registrationDeadline) > new Date(starts_at)) return res.status(400).json({ error: 'registration_deadline must be before starts_at' });
    const imagePath = req.file ? `/uploads/${req.file.filename}` : event.image_path;
    const organizerId = req.session.user.role === 'admin' && req.body.organizer_id ? Number(req.body.organizer_id) : event.organizer_id;
    const result = await pool.query(
      `UPDATE events SET title=$1,description=$2,venue=$3,category=$4,starts_at=$5,ends_at=$6,registration_deadline=$7,capacity=$8,status=$9,image_path=$10,organizer_id=$11
       WHERE id=$12 RETURNING *`,
      [title, description || '', venue || '', category || 'General', starts_at, ends_at, registrationDeadline, capacity, status || event.status, imagePath, organizerId, id]
    );
    const updated = result.rows[0];
    if (status === 'cancelled' && event.status !== 'cancelled') {
      const regs = await pool.query(`SELECT user_id FROM registrations WHERE event_id=$1 AND status IN ('registered','attended')`, [id]);
      for (const r of regs.rows) {
        await pool.query(`INSERT INTO notifications (user_id, message) VALUES ($1,$2)`, [r.user_id, `Event "${updated.title}" was cancelled.`]);
      }
    }
    res.json({ event: updated });
  } catch (err) { next(err); }
});

router.delete('/:id', requireAuth, requireRole('admin', 'organizer'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid event id' });
    const existing = await pool.query('SELECT * FROM events WHERE id=$1', [id]);
    if (!existing.rowCount) return res.status(404).json({ error: 'Event not found' });
    if (!canManageEvent(req.session.user, existing.rows[0])) return res.status(403).json({ error: 'Forbidden' });
    await pool.query('DELETE FROM events WHERE id=$1', [id]);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

module.exports = router;
