import { api, resetCsrf, fetchCsrf } from '../api.js';
import { initNav, setAlert, showToast } from '../ui.js';

const form = document.getElementById('register-form');
const alertBox = document.getElementById('register-alert');

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  setAlert(alertBox, '');
  const button = form.querySelector('button[type="submit"]');
  if (button.disabled) return;
  button.disabled = true;
  const payload = {
    name: document.getElementById('name').value.trim(),
    email: document.getElementById('email').value.trim(),
    password: document.getElementById('password').value,
    department: document.getElementById('department').value.trim(),
    roll_number: document.getElementById('roll_number').value.trim(),
    phone: document.getElementById('phone').value.trim(),
  };
  try {
    await fetchCsrf();
    const data = await api.post('/api/auth/register', payload);
    if (data && data.csrfToken) {
      resetCsrf();
      await fetchCsrf(true);
    } else {
      resetCsrf();
    }
    const user = data && data.user ? data.user : null;
    if (!user || !user.role) throw new Error('Registration succeeded but session could not be verified.');
    const me = await api.get('/api/auth/me');
    const meUser = me && me.user ? me.user : null;
    if (!meUser || !meUser.role) throw new Error('Session could not be verified after registration.');
    showToast('Account created', 'success');
    window.location.href = dashboardFor(meUser.role);
  } catch (err) {
    setAlert(alertBox, err.message || 'Could not create account', 'error');
    button.disabled = false;
  }
});

function dashboardFor(role) {
  return role === 'admin'
    ? '/admin/dashboard.html'
    : role === 'organizer'
      ? '/organizer/dashboard.html'
      : '/student/dashboard.html';
}

initNav();
