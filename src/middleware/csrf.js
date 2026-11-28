const crypto = require('crypto');
const { doubleCsrf } = require('csrf-csrf');
const { isProd, cookieSecure, cookieSameSite } = require('../config/security');

function getSecret() {
  const secret = process.env.CSRF_SECRET || process.env.SESSION_SECRET;
  if (!secret && isProd) {
    throw new Error('CSRF protection requires CSRF_SECRET or SESSION_SECRET in production.');
  }
  return secret || 'dev-csrf-secret-change-me';
}

function ensureCsrfSid(req) {
  if (!req.session) return '';
  if (typeof req.session.csrfSid !== 'string' || req.session.csrfSid.length < 32) {
    req.session.csrfSid = crypto.randomBytes(32).toString('hex');
  }
  return req.session.csrfSid;
}

const csrf = doubleCsrf({
  getSecret,
  // Bind CSRF to a per-session random identifier stored server-side in the session.
  // This remains valid across requests in the same session and is rotated on login/logout
  // by issuing a fresh token after session lifecycle changes.
  getSessionIdentifier: (req) => ensureCsrfSid(req),
  cookieName: 'eventora.x-csrf-token',
  cookieOptions: {
    httpOnly: false, // Browser client must read/echo this double-submit value.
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
  // Ensure session has CSRF binding before validation/generation paths.
  if (req.session) ensureCsrfSid(req);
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

function issueCsrfToken(req, res, overwrite = true) {
  ensureCsrfSid(req);
  return generateToken(req, res, overwrite);
}

function csrfTokenRoute(req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (!req.session) {
    return res.status(500).json({ error: 'Session unavailable' });
  }

  ensureCsrfSid(req);
  const sendToken = () => {
    try {
      const csrfToken = issueCsrfToken(req, res, true);
      return res.json({ csrfToken });
    } catch (err) {
      return next(err);
    }
  };

  // Persist session so CSRF binding is stable across requests.
  if (req.session.id && req.cookies && req.cookies['eventora.sid']) return sendToken();
  return req.session.save((err) => {
    if (err) return next(err);
    return sendToken();
  });
}

module.exports = { doubleCsrfProtection, csrfTokenRoute, generateToken, issueCsrfToken, ensureCsrfSid };
