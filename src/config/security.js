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
  // Same-origin Vercel proxy -> Render backend can use Lax. Cross-origin deployments
  // should explicitly set COOKIE_SAMESITE=none and COOKIE_SECURE=true.
  return 'lax';
}

module.exports = { isProd, cookieSecure, cookieSameSite };
