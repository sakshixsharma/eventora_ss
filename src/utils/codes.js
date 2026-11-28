const crypto = require('crypto');

// The numeric part is derived from the registration id, so it is unique even
// when two registrations are created concurrently in different transactions.
function registrationCode(id, date = new Date()) {
  const year = date.getUTCFullYear();
  return `EVT-${year}-${String(id).padStart(6, '0')}`;
}

function qrToken() {
  return crypto.randomBytes(32).toString('hex');
}

function isUniqueViolation(err) {
  return err && (err.code === '23505' || err.code === '23P01');
}

module.exports = { registrationCode, qrToken, isUniqueViolation };
