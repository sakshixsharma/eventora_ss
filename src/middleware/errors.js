function notFound(req, res, _next) {
  if (req.originalUrl.startsWith('/api')) {
    return res.status(404).json({ error: 'Not found' });
  }
  return res.status(404).send('Not found');
}

function errorHandler(err, req, res, _next) {
  const isProd = process.env.NODE_ENV === 'production';
  const status = err.status || err.statusCode || 500;
  const code = err.code || 'unknown';
  const name = err.name || 'Error';
  const reqPath = req.originalUrl || req.path || 'unknown';
  const method = req.method || 'UNKNOWN';

  if (!isProd) {
    console.error(err);
  } else {
    // Safe production diagnostics: no request bodies, cookies, tokens, secrets, or DB URLs.
    console.error(`Request error: method=${method} path=${reqPath} status=${status} code=${code} name=${name} message=${err.message || 'unknown'}`);
    if (status >= 500 && err.stack) {
      // Stack is logged server-side only for diagnosis; response stays generic.
      console.error(err.stack);
    }
  }

  let message = err.message || 'Request failed';
  if (status >= 500 && isProd) message = 'Internal server error';
  if (err.code === 'EBADCSRFTOKEN' || err.code === 'InvalidCsrfToken') {
    return res.status(403).json({ error: 'Invalid CSRF token' });
  }
  if (req.originalUrl.startsWith('/api')) {
    return res.status(status).json({ error: message, ...(err.details ? { details: err.details } : {}) });
  }
  return res.status(status).send(status >= 500 && isProd ? 'Internal server error' : message);
}

module.exports = { notFound, errorHandler };
