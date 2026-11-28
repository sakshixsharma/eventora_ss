import { api } from '../api.js';
import { requireRole, setAlert, showToast } from '../ui.js';

const form = document.getElementById('profile-form');
const alertBox = document.getElementById('profile-alert');

async function load() {
  const user = await requireRole('student', 'organizer', 'admin');
  if (!user) return;
  document.getElementById('name').value = user.name || '';
  document.getElementById('department').value = user.department || '';
  document.getElementById('roll_number').value = user.roll_number || '';
  document.getElementById('phone').value = user.phone || '';
  if (user.role !== 'student') {
    const roll = document.getElementById('roll_number');
    roll.readOnly = true;
  }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  setAlert(alertBox, '');
  const payload = {
    name: document.getElementById('name').value.trim(),
    department: document.getElementById('department').value.trim(),
    roll_number: document.getElementById('roll_number').value.trim(),
    phone: document.getElementById('phone').value.trim(),
  };
  const password = document.getElementById('password').value;
  if (password) payload.password = password;
  try {
    await api.put('/api/users/me', payload);
    document.getElementById('password').value = '';
    showToast('Profile saved', 'success');
  } catch (err) {
    setAlert(alertBox, err.message, 'error');
  }
});

load();
