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
  getSessionIdentifier: (req) => (req.session && req.session.id ? req.session.id : ''),
  cookieName: 'eventora.x-csrf-token',
  cookieOptions: {
    httpOnly: false, // The browser client must read this value to echo the header.
    sameSite: cookieSameSite(),
    secure: cookieSecure(),
    path: '/',
  },
  getTokenFromRequest: (req) => req.get('x-csrf-token') || req.body?._csrf,
});

const doubleCsrfProtection = csrf.doubleCsrfProtection;
const generateToken = csrf.generateToken;

function csrfTokenRoute(req, res, next) {
  const issueToken = () => {
    try {
      // Issue a fresh token bound to the current session. Tokens issued before
      // login (or after an expiry) must not be reused.
      const csrfToken = generateToken(req, res, true);
      res.json({ csrfToken });
    } catch (err) {
      next(err);
    }
  };

  if (req.cookies && req.cookies['eventora.sid']) return issueToken();
  req.session.csrfIssued = true;
  return req.session.save((err) => {
    if (err) return next(err);
    return issueToken();
  });
}

module.exports = { doubleCsrfProtection, csrfTokenRoute, generateToken };
