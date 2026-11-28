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
    showToast(`Welcome, ${data.user.name}`, 'success');
    window.location.href = dashboardFor(data.user.role);
  } catch (err) {
    // Safe console diagnostic for debugging deployed config issues.
    if (err && err.diagnostic) console.warn('Login request diagnostic:', err.diagnostic);
    setAlert(alertBox, formatLoginError(err), 'error');
    button.disabled = false;
  }
});

initNav();
