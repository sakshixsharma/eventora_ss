/* eslint-disable no-console */
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const dotenv = require('dotenv');
if (process.env.NODE_ENV !== 'production') {
  dotenv.config({ path: require('path').resolve(process.cwd(), '.env'), override: false });
}
const { pool, resolveDatabaseConfig } = require('../src/config/db');

const day = 86400000;

function iso(offsetMs) {
  return new Date(Date.now() + offsetMs);
}

function codeFor(id) {
  return `EVT-${new Date().getUTCFullYear()}-${String(id).padStart(6, '0')}`;
}

async function seed() {
  const config = resolveDatabaseConfig();
  if (!config.valid) {
    throw new Error(`Invalid database configuration: ${config.reason} (source: ${config.source}). Set DATABASE_URL.`);
  }

  const seedPassword = process.env.SEED_PASSWORD;
  if (!seedPassword) {
    throw new Error('SEED_PASSWORD is required. Set it in .env or the deployment dashboard; the value is never printed.');
  }
  const passwordHash = await bcrypt.hash(seedPassword, 12);

  const users = [
    { name: 'Admin User', email: 'admin@eventora.edu', role: 'admin', department: 'Administration' },
    { name: 'Organizer One', email: 'organizer1@eventora.edu', role: 'organizer', department: 'Computer Science' },
    { name: 'Organizer Two', email: 'organizer2@eventora.edu', role: 'organizer', department: 'Electronics' },
    ...Array.from({ length: 10 }, (_, i) => ({
      name: `Student ${i + 1}`,
      email: `student${i + 1}@eventora.edu`,
      role: 'student',
      department: i % 2 ? 'Electronics' : 'Computer Science',
      roll_number: `BCA${String(i + 1).padStart(4, '0')}`,
    })),
  ];

  for (const u of users) {
    await pool.query(
      `INSERT INTO users (name, email, password_hash, role, department, roll_number)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (email) DO NOTHING`,
      [u.name, u.email, passwordHash, u.role, u.department, u.roll_number || null]
    );
  }

  const idOf = async (email) => {
    const r = await pool.query('SELECT id FROM users WHERE email=$1', [email]);
    return r.rows[0]?.id || null;
  };
  const org1 = await idOf('organizer1@eventora.edu');
  const org2 = await idOf('organizer2@eventora.edu');

  const events = [
    { title: 'AI Hackathon', description: 'Build practical AI solutions in teams.', venue: 'Lab 3', category: 'Technical', starts_at: iso(3 * day), ends_at: iso(3 * day + 3 * 3600000), registration_deadline: iso(2 * day), capacity: 50, organizer_id: org1, status: 'published' },
    { title: 'Cultural Night', description: 'Music, dance, and performances.', venue: 'Main Auditorium', category: 'Cultural', starts_at: iso(7 * day), ends_at: iso(7 * day + 4 * 3600000), registration_deadline: iso(6 * day), capacity: 200, organizer_id: org2, status: 'published' },
    { title: 'Robotics Workshop', description: 'Hands-on robot assembly session.', venue: 'Robotics Lab', category: 'Workshops', starts_at: iso(1 * day), ends_at: iso(1 * day + 2 * 3600000), registration_deadline: iso(12 * 3600000), capacity: 1, organizer_id: org1, status: 'published' },
    { title: 'Resume Review Clinic', description: 'Registration deadline has already passed.', venue: 'Career Cell', category: 'Seminars', starts_at: iso(10 * day), ends_at: iso(10 * day + 2 * 3600000), registration_deadline: iso(-1 * day), capacity: 30, organizer_id: org2, status: 'published' },
    { title: 'Alumni Talk', description: ' alumni sharing career journeys.', venue: 'Seminar Hall', category: 'Seminars', starts_at: iso(2 * 3600000), ends_at: iso(4 * 3600000), registration_deadline: iso(1 * 3600000), capacity: 100, organizer_id: org1, status: 'published' },
    { title: 'Coding Contest', description: 'A past inter-college coding contest.', venue: 'Computer Centre', category: 'Competitions', starts_at: iso(-5 * day), ends_at: iso(-5 * day + 3 * 3600000), registration_deadline: iso(-6 * day), capacity: 80, organizer_id: org2, status: 'published' },
    { title: 'Annual Fest', description: 'Cancelled event used for notification testing.', venue: 'Grounds', category: 'Cultural', starts_at: iso(14 * day), ends_at: iso(14 * day + 6 * 3600000), registration_deadline: iso(13 * day), capacity: 500, organizer_id: org1, status: 'cancelled' },
    { title: 'Database Systems Seminar', description: 'Draft seminar about database design.', venue: 'Room 204', category: 'Technical', starts_at: iso(5 * day), ends_at: iso(5 * day + 2 * 3600000), registration_deadline: iso(4 * day), capacity: 60, organizer_id: org2, status: 'draft' },
  ];

  for (const e of events) {
    await pool.query(
      `INSERT INTO events (title,description,venue,category,starts_at,ends_at,registration_deadline,capacity,organizer_id,status)
       SELECT $1,$2,$3,$4,$5::timestamptz,$6::timestamptz,$7::timestamptz,$8::int,$9::int,$10
       WHERE NOT EXISTS (SELECT 1 FROM events WHERE title=$1)`,
      [e.title, e.description, e.venue, e.category, e.starts_at, e.ends_at, e.registration_deadline, e.capacity, e.organizer_id, e.status]
    );
  }

  async function register(eventTitle, email) {
    const eventRes = await pool.query('SELECT id FROM events WHERE title=$1', [eventTitle]);
    const userRes = await pool.query('SELECT id FROM users WHERE email=$1', [email]);
    if (!eventRes.rowCount || !userRes.rowCount) return;
    const eventId = eventRes.rows[0].id;
    const userId = userRes.rows[0].id;
    const existing = await pool.query('SELECT id FROM registrations WHERE event_id=$1 AND user_id=$2', [eventId, userId]);
    if (existing.rowCount) return;
    const ins = await pool.query(
      `INSERT INTO registrations (event_id,user_id,status) VALUES ($1,$2,'registered') RETURNING id`,
      [eventId, userId]
    );
    const id = ins.rows[0].id;
    await pool.query(
      `UPDATE registrations SET registration_code=$1, qr_token=$2 WHERE id=$3`,
      [codeFor(id), crypto.randomBytes(32).toString('hex'), id]
    );
    return id;
  }

  await register('Robotics Workshop', 'student2@eventora.edu');
  await register('AI Hackathon', 'student3@eventora.edu');
  const attended = await register('Coding Contest', 'student4@eventora.edu');
  if (attended) {
    const reg = await pool.query('SELECT event_id, user_id FROM registrations WHERE id=$1', [attended]);
    const organizer = await idOf('organizer2@eventora.edu');
    if (reg.rowCount) {
      const { event_id: eventId, user_id: userId } = reg.rows[0];
      const existing = await pool.query(
        'SELECT id FROM attendance WHERE event_id=$1 AND user_id=$2', [eventId, userId]
      );
      if (!existing.rowCount) {
        await pool.query(
          `INSERT INTO attendance (event_id,user_id,marked_by,method,note)
           VALUES ($1,$2,$3,'Manual','Seeded attendance')`,
          [eventId, userId, organizer]
        );
      }
      await pool.query(`UPDATE registrations SET status='attended' WHERE id=$1`, [attended]);
    }
  }

  console.log('Seed complete.');
}

seed()
  .catch((err) => {
    console.error('Seed failed:', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end().catch(() => {});
  });
