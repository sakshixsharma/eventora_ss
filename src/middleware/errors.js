const { logStageError } = require('../utils/safe-diagnostics');

function notFound(req, res, _next) {
  if (req.originalUrl.startsWith('/api')) {
    return res.status(404).json({ error: 'Not found' });
  }
  return res.status(404).send('Not found');
}

function errorHandler(err, req, res, _next) {
  const isProd = process.env.NODE_ENV === 'production';
  const status = err.status || err.statusCode || 500;

  if (!isProd) {
    console.error(err);
  } else {
    // Safe production diagnostics: stage/code/category only. No messages,
    // stacks, request bodies, cookies, tokens, secrets, or DB URLs.
    logStageError('request.global', err);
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
