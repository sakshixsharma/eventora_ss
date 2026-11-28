const isProd = process.env.NODE_ENV === 'production';

function cookieSecure() {
  // Browsers reject SameSite=None cookies unless they are Secure.
  if (String(process.env.COOKIE_SAMESITE || '').toLowerCase() === 'none') return true;
  if (process.env.COOKIE_SECURE === undefined) return isProd;
  return String(process.env.COOKIE_SECURE).toLowerCase() === 'true';
}

function cookieSameSite() {
  const requested = String(process.env.COOKIE_SAMESITE || '').toLowerCase();
  if (['lax', 'strict', 'none'].includes(requested)) return requested;
  // Approved production architecture uses same-origin Vercel /api proxy -> Render.
  // SameSite=Lax is sufficient and safer; cross-site None is only for explicit override.
  return 'lax';
}

module.exports = { isProd, cookieSecure, cookieSameSite };
