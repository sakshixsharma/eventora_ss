import { api, resetCsrf } from '../api.js';
import { initNav, setAlert, showToast } from '../ui.js';

const form = document.getElementById('login-form');
const alertBox = document.getElementById('login-alert');

function dashboardFor(role) {
  if (role === 'admin') return '/admin/dashboard.html';
  if (role === 'organizer') return '/organizer/dashboard.html';
  return '/student/dashboard.html';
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
    setAlert(alertBox, err.message || 'Invalid email or password', 'error');
    button.disabled = false;
  }
});

initNav();
