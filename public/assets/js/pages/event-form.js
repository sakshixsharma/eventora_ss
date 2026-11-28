import { api } from '../api.js';
import { requireRole, el, setAlert, showToast, clear, formatDate, statusBadge, toLocalInput, fromLocalInput, confirmAction } from '../ui.js';

const isAdmin = window.location.pathname.startsWith('/admin');
const form = document.getElementById('event-form');
const alertBox = document.getElementById('event-form-alert');
const listBox = document.getElementById('event-list');
const queryId = new URLSearchParams(window.location.search).get('id');
let editingId = queryId ? Number(queryId) : null;

function defaultTimes() {
  const start = Date.now() + 86400000;
  document.getElementById('starts_at').value = toLocalInput(new Date(start));
  document.getElementById('ends_at').value = toLocalInput(new Date(start + 3 * 3600000));
  document.getElementById('registration_deadline').value = toLocalInput(new Date(Date.now() + 3600000));
}

function buildFormData() {
  const data = new FormData(form);
  for (const key of ['starts_at', 'ends_at', 'registration_deadline']) {
    data.set(key, fromLocalInput(document.getElementById(key).value));
  }
  const file = document.getElementById('image');
  if (!file.files || !file.files.length) data.delete('image');
  return data;
}

async function loadOrganizers() {
  if (!isAdmin) return;
  const select = document.getElementById('organizer_id');
  if (!select) return;
  clear(select);
  const data = await api.get('/api/users');
  for (const user of data.users.filter((u) => u.role === 'organizer' && u.is_active)) {
    select.append(el('option', { value: user.id, text: user.name }));
  }
}

async function loadEvent() {
  if (!editingId) return;
  const { event } = await api.get(`/api/events/${editingId}`);
  document.getElementById('form-title').textContent = `Edit: ${event.title}`;
  for (const key of ['title', 'description', 'venue', 'category', 'status', 'capacity']) {
    const input = document.getElementById(key);
    if (input) input.value = event[key] ?? '';
  }
  document.getElementById('starts_at').value = toLocalInput(event.starts_at);
  document.getElementById('ends_at').value = toLocalInput(event.ends_at);
  document.getElementById('registration_deadline').value = toLocalInput(event.registration_deadline);
  const organizer = document.getElementById('organizer_id');
  if (organizer) organizer.value = String(event.organizer_id || '');
}

async function loadList() {
  const data = await api.get('/api/events?limit=100');
  const user = await api.get('/api/auth/me');
  const events = isAdmin
    ? data.events
    : data.events.filter((e) => Number(e.organizer_id) === Number(user.user.id));
  clear(listBox);
  if (!events.length) {
    listBox.append(el('div', { className: 'empty', text: 'No events found.' }));
    return;
  }
  for (const event of events) {
    const card = el('article', { className: 'card' });
    card.append(
      el('h2', { text: event.title }),
      statusBadge(event.status),
      el('p', { className: 'meta', text: `${formatDate(event.starts_at, true)} · ${event.registered_count}/${event.capacity} registered` })
    );
    const actions = el('div', { className: 'btn-row' });
    actions.append(el('a', { className: 'btn btn-ghost btn-small', href: `?id=${event.id}`, text: 'Edit' }));
    if (event.status !== 'cancelled') {
      const cancel = el('button', { className: 'btn btn-danger btn-small', type: 'button', text: 'Cancel event' });
      cancel.addEventListener('click', async () => {
        if (!(await confirmAction(`Cancel "${event.title}"? Registered students will be notified.`))) return;
        try {
          const data = new FormData();
          for (const [key, value] of Object.entries(event)) {
            if (value !== null && value !== undefined) data.set(key, String(value));
          }
          data.set('status', 'cancelled');
          data.delete('image');
          await api.putForm(`/api/events/${event.id}`, data);
          showToast('Event cancelled', 'success');
          await loadList();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
      actions.append(cancel);
    }
    card.append(actions);
    listBox.append(card);
  }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  setAlert(alertBox, '');
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const payload = buildFormData();
    const path = editingId ? `/api/events/${editingId}` : '/api/events';
    const result = editingId
      ? await api.putForm(path, payload)
      : await api.postForm(path, payload);
    showToast(editingId ? 'Event updated' : 'Event created', 'success');
    window.location.href = `${isAdmin ? '/admin' : '/organizer'}/events.html?id=${result.event.id}`;
  } catch (err) {
    setAlert(alertBox, err.message, 'error');
    button.disabled = false;
  }
});

document.getElementById('reset-form').addEventListener('click', () => {
  window.location.href = `${isAdmin ? '/admin' : '/organizer'}/events.html`;
});

async function load() {
  const user = await requireRole(...(isAdmin ? ['admin'] : ['organizer', 'admin']));
  if (!user) return;
  if (!editingId) defaultTimes();
  try {
    await loadOrganizers();
    await loadEvent();
    await loadList();
  } catch (err) {
    setAlert(alertBox, err.message, 'error');
  }
}

load();
