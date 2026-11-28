import { api, resetCsrf } from '../api.js';
import { initNav, setAlert, showToast } from '../ui.js';

const form = document.getElementById('login-form');
const alertBox = document.getElementById('login-alert');

function dashboardFor(role) {
  if (role === 'admin') return '/admin/dashboard.html';
  if (role === 'organizer') return '/organizer/dashboard.html';
  return '/student/dashboard.html';
}

function formatLoginError(err) {
  const d = err && err.diagnostic;
  const details = d
    ? ` (request: ${d.url}; status: ${d.status}; content-type: ${d.contentType || 'unknown'}; ${d.json ? 'json' : d.html ? 'html' : 'non-json'})`
    : '';
  const msg = err && err.message ? err.message : 'Login failed. Please try again.';
  // Do not expose secrets/stack traces; diagnostic contains only safe metadata.
  return `${msg}${details}`;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  setAlert(alertBox, '');
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const data = await api.post('/api/auth/login', {
      email: document.getElementById('email').value.trim(),
      password: document.getElementById('password').value,
    });
    resetCsrf();
    const user = data && data.user ? data.user : null;
    if (!user || !user.role) {
      throw new Error('Login succeeded but user profile was missing. Please try again.');
    }
    // Verify session is actually established before redirecting to a protected page.
    const me = await api.get('/api/auth/me');
    const meUser = me && me.user ? me.user : null;
    if (!meUser || !meUser.role) {
      throw new Error('Session could not be verified after login. Please try again.');
    }
    showToast(`Welcome, ${meUser.name || user.name || 'back'}`, 'success');
    window.location.href = dashboardFor(meUser.role);
  } catch (err) {
    // Safe console diagnostic for debugging deployed config issues.
    if (err && err.diagnostic) console.warn('Login request diagnostic:', err.diagnostic);
    setAlert(alertBox, formatLoginError(err), 'error');
    button.disabled = false;
  }
});

initNav();
