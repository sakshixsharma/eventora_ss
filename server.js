const path = require('path');
const express = require('express');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const helmet = require('helmet');
const morgan = require('morgan');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const dotenv = require('dotenv');

// In production, platform environment variables are authoritative (e.g. Render).
// Load .env only for local/dev workflows, and never override existing env vars.
if (process.env.NODE_ENV !== 'production') {
  dotenv.config({ path: path.resolve(process.cwd(), '.env'), override: false });
}

const { isProd, cookieSecure, cookieSameSite } = require('./src/config/security');
const { pool, databaseDiagnostic, verifyDatabaseConnection, safeConnectionDetails } = require('./src/config/db');
const { requireAuth, requireRole } = require('./src/middleware/auth');
const { cors } = require('./src/middleware/cors');
const { doubleCsrfProtection, csrfTokenRoute } = require('./src/middleware/csrf');
const { notFound, errorHandler } = require('./src/middleware/errors');

const PORT = Number(process.env.PORT) || 5000;
const SESSION_SECRET = process.env.SESSION_SECRET;

function validateStartupConfig() {
  const problems = [];
  if (isProd && !SESSION_SECRET) problems.push('SESSION_SECRET is required in production');
  if (isProd) {
    const db = safeConnectionDetails();
    if (!db.present) problems.push('DATABASE_URL is required in production');
    else if (!db.valid) problems.push(`DATABASE_URL is invalid: ${db.reason || 'invalid format'}`);
  }
  if (problems.length) {
    console.error('Startup configuration error:');
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error('Set the missing variables in the hosting dashboard; no values are printed here.');
    process.exit(1);
  }
  if (!SESSION_SECRET) {
    console.warn('SESSION_SECRET is not set; using a development-only secret. Do not use this in production.');
  }
}

validateStartupConfig();

const authRoutes = require('./src/routes/auth');
const eventRoutes = require('./src/routes/events');
const registrationRoutes = require('./src/routes/registrations');
const attendanceRoutes = require('./src/routes/attendance');
const reportRoutes = require('./src/routes/reports');
const userRoutes = require('./src/routes/users');
const notificationRoutes = require('./src/routes/notifications');

const app = express();

app.set('trust proxy', 1);

app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: true,
    directives: {
      "default-src": ["'self'"],
      "script-src": ["'self'"],
      "style-src": ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      "img-src": ["'self'", "data:", "blob:"],
      "font-src": ["'self'", "data:", "https://fonts.gstatic.com"],
      "connect-src": ["'self'", "blob:"],
      "media-src": ["'self'", "blob:"],
      "worker-src": ["'self'", "blob:"],
      "frame-ancestors": ["'self'"],
      "object-src": ["'none'"],
    },
  },
  crossOriginEmbedderPolicy: false,
}));

app.use(morgan(isProd ? 'combined' : 'dev'));
app.use(cors);
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());

const sessionCookie = {
  httpOnly: true,
  sameSite: cookieSameSite(),
  secure: cookieSecure(),
  path: '/',
  maxAge: 1000 * 60 * 60 * 8,
};

app.use(session({
  store: new PgSession({
    pool,
    tableName: 'session',
    createTableIfMissing: false,
    // Avoid failing requests during transient idle cleanup errors.
    pruneSessionInterval: false,
  }),
  name: 'eventora.sid',
  secret: SESSION_SECRET || 'dev-session-secret-change-me',
  resave: false,
  saveUninitialized: false,
  proxy: true,
  cookie: sessionCookie,
}));

app.get('/api/csrf-token', csrfTokenRoute);

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Please try again later.' },
});
app.use('/api/auth/login', loginLimiter);

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again later.' },
});
app.use('/api', apiLimiter);

app.use('/api', (req, res, next) => {
  if (req.path === '/csrf-token') return next();
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  return doubleCsrfProtection(req, res, next);
});

app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    return res.status(200).json({ status: 'ok' });
  } catch (err) {
    console.error('Health check database failure:', err && err.message ? err.message : String(err));
    return res.status(503).json({ status: 'error', error: 'Database connection failed' });
  }
});

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    return res.json({ status: 'ok', ok: true, db: true, time: new Date().toISOString() });
  } catch (err) {
    console.error('Health check database failure:', err && err.message ? err.message : String(err));
    return res.status(503).json({ status: 'error', ok: false, db: false, error: 'Database connection failed' });
  }
});

app.use('/api/auth', authRoutes);
app.use('/api/events', eventRoutes);
app.use('/api/registrations', registrationRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/users', userRoutes);
app.use('/api/notifications', notificationRoutes);

// Role-guarded page directories BEFORE general static serving.
app.use('/admin', requireAuth, requireRole(['admin']), express.static(path.join(__dirname, 'public', 'admin'), { extensions: ['html'] }));
app.use('/organizer', requireAuth, requireRole(['organizer', 'admin']), express.static(path.join(__dirname, 'public', 'organizer'), { extensions: ['html'] }));
app.use('/student', requireAuth, requireRole(['student']), express.static(path.join(__dirname, 'public', 'student'), { extensions: ['html'] }));

app.use('/uploads', express.static(path.join(__dirname, 'public', 'uploads'), {
  index: false,
  dotfiles: 'deny',
  setHeaders: (res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'none'; script-src 'none'");
  },
}));

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'], index: 'index.html' }));

app.use(notFound);
app.use(errorHandler);

async function start() {
  try {
    await verifyDatabaseConnection();
    console.log(`Database connection OK (${databaseDiagnostic()})`);
  } catch (err) {
    console.error(`Database startup check failed: ${err.message}`);
    if (isProd) process.exit(1);
    console.warn('Continuing in development mode. Run `npm run db:init` and check DATABASE_URL.');
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`EVENTORA running on http://0.0.0.0:${PORT}`);
  });
}

start();
