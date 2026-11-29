// Temporary, stage-specific diagnostics for production auth failures.
// These helpers deliberately expose only a stage name, an error code, and a
// coarse error category. Error messages/stacks can contain SQL, identifiers,
// connection details, or other sensitive data, so they are never logged here.

function safeToken(value) {
  if (value === undefined || value === null || value === '') return 'unknown';
  const token = String(value).replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 64);
  return token || 'unknown';
}

function safeErrorCode(err) {
  if (!err) return 'unknown';
  const code = err.code ?? err.sqlstate ?? err.errno;
  return safeToken(code);
}

function safeErrorCategory(err) {
  if (!err) return 'unknown_error';
  if (err.safeCategory) return safeToken(err.safeCategory);

  const code = String(err.code ?? err.sqlstate ?? '').toUpperCase();
  const name = String(err.name ?? '');

  if (/^[0-9A-Z]{5}$/.test(code)) return 'database_error';
  if (['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EPIPE', 'ECONNABORTED'].includes(code)) {
    return 'connectivity_error';
  }
  if (Number.isInteger(err.status) && err.status >= 400 && err.status < 500) return 'client_error';
  if (name === 'ValidationError' || name === 'MulterError') return 'validation_error';
  if (err.stage) return 'stage_error';
  return 'unknown_error';
}

function stageDiagnostic(stage, err) {
  return `stage=${safeToken(stage)} code=${safeErrorCode(err)} category=${safeErrorCategory(err)}`;
}

function logStageError(stage, err) {
  console.error(stageDiagnostic(stage, err));
}

function markStage(err, stage) {
  if (err && typeof err === 'object' && !err.stage) err.stage = safeToken(stage);
  return err;
}

function stageError(stage, code, message, category = 'schema_error') {
  const err = new Error(message);
  err.stage = safeToken(stage);
  err.code = safeToken(code);
  err.safeCategory = safeToken(category);
  return err;
}

module.exports = {
  safeErrorCode,
  safeErrorCategory,
  stageDiagnostic,
  logStageError,
  markStage,
  stageError,
};
