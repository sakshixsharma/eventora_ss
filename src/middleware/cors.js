const isProd = process.env.NODE_ENV === 'production';

function parseOrigins(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

const allowedOrigins = new Set([
  ...parseOrigins(process.env.CLIENT_ORIGIN),
  ...parseOrigins(process.env.FRONTEND_URL),
]);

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
  if (!origin) return true; // Same-origin requests and non-browser clients.

  let requestOrigin;
  try {
    requestOrigin = new URL(origin);
  } catch {
    return false;
  }

  // The Express server also serves the frontend in local/dev deployments.
  if (host && requestOrigin.host.toLowerCase() === host.toLowerCase()) return true;
  if (allowedOrigins.has(origin.replace(/\/+$/, ''))) return true;
  return !isProd && isLocalOrigin(origin);
}

function cors(req, res, next) {
  const origin = req.get('Origin');
  if (!origin) return next();

  if (!isAllowed(origin, req.get('Host'))) {
    if (req.path.startsWith('/api')) {
      return res.status(403).json({ error: 'Origin not allowed' });
    }
    return res.status(403).send('Origin not allowed');
  }

  res.setHeader('Access-Control-Allow-Origin', origin.replace(/\/+$/, ''));
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-csrf-token');
  res.setHeader('Access-Control-Max-Age', '600');
  appendVary(res, 'Origin');

  if (req.method === 'OPTIONS') return res.status(204).end();
  return next();
}

module.exports = { cors, allowedOrigins };
