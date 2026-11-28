const isProd = process.env.NODE_ENV === 'production';

function parseOrigins(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

function isValidHttpsOrigin(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && Boolean(url.hostname);
  } catch {
    return false;
  }
}

// Explicitly configured origins only. No wildcard *.vercel.app trust.
const configuredOrigins = new Set();
for (const origin of [...parseOrigins(process.env.CLIENT_ORIGIN), ...parseOrigins(process.env.FRONTEND_URL)]) {
  if (isValidHttpsOrigin(origin) || (!isProd && isLocalOrigin(origin))) {
    configuredOrigins.add(origin);
  }
}
// Known production frontend.
configuredOrigins.add('https://eventora-ss.vercel.app');

function appendVary(res, value) {
  const existing = res.getHeader('Vary');
  const values = new Set(String(existing || '').split(',').map((v) => v.trim()).filter(Boolean));
  values.add(value);
  res.setHeader('Vary', [...values].join(', '));
}

function isLocalOrigin(origin) {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin);
}

function isAllowed(origin, host) {
  if (!origin) return true; // No Origin: non-browser/server/health checks.

  let requestOrigin;
  try {
    requestOrigin = new URL(origin);
  } catch {
    return false;
  }

  const normalized = origin.replace(/\/+$/, '');
  // Express may serve frontend+API on same host in local/dev.
  if (host && requestOrigin.host.toLowerCase() === host.toLowerCase()) return true;
  if (configuredOrigins.has(normalized)) return true;
  return !isProd && isLocalOrigin(normalized);
}

function cors(req, res, next) {
  const origin = req.get('Origin');
  if (!origin) return next();

  appendVary(res, 'Origin');
  if (!isAllowed(origin, req.get('Host'))) {
    if (req.path.startsWith('/api')) {
      return res.status(403).json({ error: 'Origin not allowed' });
    }
    return res.status(403).send('Origin not allowed');
  }

  const normalized = origin.replace(/\/+$/, '');
  res.setHeader('Access-Control-Allow-Origin', normalized);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-csrf-token');
  res.setHeader('Access-Control-Max-Age', '600');

  if (req.method === 'OPTIONS') return res.status(204).end();
  return next();
}

module.exports = { cors, allowedOrigins: configuredOrigins, isAllowed, parseOrigins };
