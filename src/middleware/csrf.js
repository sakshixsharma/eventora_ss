const { doubleCsrf } = require('csrf-csrf');
const { isProd, cookieSecure, cookieSameSite } = require('../config/security');

function getSecret() {
  const secret = process.env.CSRF_SECRET || process.env.SESSION_SECRET;
  if (!secret && isProd) {
    throw new Error('CSRF protection requires CSRF_SECRET or SESSION_SECRET in production.');
  }
  return secret || 'dev-csrf-secret-change-me';
}

const csrf = doubleCsrf({
  getSecret,
  getSessionIdentifier: (req) => (req.session && req.session.id ? String(req.session.id) : ''),
  cookieName: 'eventora.x-csrf-token',
  cookieOptions: {
    httpOnly: false, // The browser client must read this value to echo the header.
    sameSite: cookieSameSite(),
    secure: cookieSecure(),
    path: '/',
  },
  getTokenFromRequest: (req) => req.get('x-csrf-token') || req.body?._csrf,
});

const baseDoubleCsrfProtection = csrf.doubleCsrfProtection;
const generateToken = csrf.generateToken;

function safeCsrfDiagnostic(req) {
  const origin = req.get('origin') || '';
  return {
    method: req.method,
    path: req.originalUrl || req.path,
    hasSession: Boolean(req.session),
    hasSessionId: Boolean(req.session && req.session.id),
    hasSessionCookie: Boolean(req.cookies && req.cookies['eventora.sid']),
    hasCsrfCookie: Boolean(req.cookies && req.cookies['eventora.x-csrf-token']),
    hasCsrfHeader: Boolean(req.get('x-csrf-token')),
    originPresent: Boolean(origin),
  };
}

function doubleCsrfProtection(req, res, next) {
  return baseDoubleCsrfProtection(req, res, (err) => {
    if (!err) return next();
    const isCsrf = err.code === 'EBADCSRFTOKEN' || err.code === 'InvalidCsrfToken' || err.status === 403;
    if (isCsrf) {
      const d = safeCsrfDiagnostic(req);
      console.warn(
        `CSRF rejected: method=${d.method} path=${d.path} hasSession=${d.hasSession} hasSessionId=${d.hasSessionId} hasSessionCookie=${d.hasSessionCookie} hasCsrfCookie=${d.hasCsrfCookie} hasCsrfHeader=${d.hasCsrfHeader} origin=${d.originPresent ? 'present' : 'missing'}`
      );
      return res.status(403).json({ error: 'Invalid CSRF token' });
    }
    return next(err);
  });
}

function csrfTokenRoute(req, res, next) {
  res.set('Cache-Control', 'no-store');

  const issueToken = () => {
    try {
      // Issue a fresh token bound to the current session.
      const csrfToken = generateToken(req, res, true);
      return res.json({ csrfToken });
    } catch (err) {
      return next(err);
    }
  };

  if (!req.session) {
    return res.status(500).json({ error: 'Session unavailable' });
  }

  // Ensure session is persisted so CSRF/session identifiers are stable across requests.
  if (req.session.id && req.cookies && req.cookies['eventora.sid']) return issueToken();
  req.session.csrfIssued = true;
  return req.session.save((err) => {
    if (err) return next(err);
    return issueToken();
  });
}

module.exports = { doubleCsrfProtection, csrfTokenRoute, generateToken };
