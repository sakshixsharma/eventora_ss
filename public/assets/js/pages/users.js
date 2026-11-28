import { api } from '../api.js';
import { requireRole, el, setAlert, showToast, clear, formatDate, confirmAction } from '../ui.js';

const alertBox = document.getElementById('users-alert');
const form = document.getElementById('user-form');
const tbody = document.getElementById('user-rows');

async function loadUsers(me) {
  const data = await api.get('/api/users');
  clear(tbody);
  for (const user of data.users) {
    const roleSelect = el('select', { attrs: { 'aria-label': `Role for ${user.name}` } });
    for (const role of ['student', 'organizer', 'admin']) {
      const option = el('option', { value: role, text: role });
      if (user.role === role) option.selected = true;
      roleSelect.append(option);
    }
    const active = el('input', { type: 'checkbox', id: `active-${user.id}` });
    active.checked = Boolean(user.is_active);
    if (user.id === me.id) {
      active.disabled = true;
      roleSelect.disabled = true;
    }
    const activeLabel = el('label', { attrs: { for: `active-${user.id}` }, text: ' Active' });
    const save = el('button', { className: 'btn btn-primary btn-small', type: 'button', text: 'Save' });
    save.addEventListener('click', async () => {
      if (!active.checked && !(await confirmAction(`Deactivate ${user.name}?`))) {
        active.checked = true;
        return;
      }
      try {
        await api.put(`/api/users/${user.id}`, {
          role: roleSelect.value,
          is_active: active.checked,
        });
        showToast('User updated', 'success');
        await loadUsers(me);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
    tbody.append(el('tr', {
      children: [
        el('td', { children: [el('div', { text: user.name }), el('small', { text: formatDate(user.created_at) })] }),
        el('td', { text: user.email }),
        el('td', { children: [roleSelect] }),
        el('td', { children: [el('div', { className: 'checkbox-row', children: [active, activeLabel] })] }),
        el('td', { children: [save] }),
      ],
    }));
  }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  setAlert(alertBox, '');
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await api.post('/api/users', {
      name: document.getElementById('name').value.trim(),
      email: document.getElementById('email').value.trim(),
      password: document.getElementById('password').value,
      role: document.getElementById('role').value,
      department: document.getElementById('department').value.trim(),
    });
    showToast('User created', 'success');
    form.reset();
    const me = await api.get('/api/auth/me');
    await loadUsers(me.user);
  } catch (err) {
    setAlert(alertBox, err.message, 'error');
  } finally {
    button.disabled = false;
  }
});

async function load() {
  const user = await requireRole('admin');
  if (!user) return;
  try {
    await loadUsers(user);
  } catch (err) {
    setAlert(alertBox, err.message, 'error');
  }
}

load();
