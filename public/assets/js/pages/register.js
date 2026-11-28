import { api, resetCsrf } from '../api.js';
import { initNav, setAlert, showToast } from '../ui.js';

const form = document.getElementById('register-form');
const alertBox = document.getElementById('register-alert');

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  setAlert(alertBox, '');
  const button = form.querySelector('button[type="submit"]');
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
    const data = await api.post('/api/auth/register', payload);
    resetCsrf();
    showToast('Account created', 'success');
    window.location.href = dashboardFor(data.user.role);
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
