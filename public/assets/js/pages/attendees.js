import { api } from '../api.js';
import { requireRole, el, setAlert, showToast, clear, formatDate } from '../ui.js';

const alertBox = document.getElementById('att-alert');
const select = document.getElementById('event-select');
const tbody = document.getElementById('attendee-rows');
const preset = new URLSearchParams(window.location.search).get('eventId');

async function loadEvents() {
  const [eventData, me] = await Promise.all([api.get('/api/events?limit=100'), api.get('/api/auth/me')]);
  const events = me.user.role === 'organizer'
    ? eventData.events.filter((e) => Number(e.organizer_id) === Number(me.user.id))
    : eventData.events;
  clear(select);
  for (const event of events) {
    select.append(el('option', { value: event.id, text: `${event.title} — ${formatDate(event.starts_at, true)}` }));
  }
  if (preset) select.value = preset;
}

async function loadAttendees() {
  setAlert(alertBox, '');
  clear(tbody);
  if (!select.value) return;
  try {
    const data = await api.get(`/api/registrations/event/${select.value}`);
    if (!data.registrations.length) {
      const row = el('tr', { children: [el('td', { attrs: { colspan: '6' }, children: [el('div', { className: 'empty', text: 'No registrations yet.' })] })] });
      tbody.append(row);
      return;
    }
    for (const r of data.registrations) {
      const action = el('td');
      if (r.attendance_id) {
        action.append(el('span', { className: 'badge success', text: 'Checked in' }));
      } else if (r.status === 'registered') {
        const button = el('button', {
          className: 'btn btn-success btn-small', type: 'button', text: 'Check in',
        });
        button.addEventListener('click', async () => {
          button.disabled = true;
          try {
            const result = await api.post('/api/attendance/verify', {
              event_id: Number(select.value),
              reference: r.registration_code || r.roll_number,
              method: 'Manual',
            });
            showToast(result.message || 'Checked in', result.status === 'success' ? 'success' : 'error');
            await loadAttendees();
          } catch (err) {
            showToast(err.message, 'error');
            button.disabled = false;
          }
        });
        action.append(button);
      } else {
        action.append(el('span', { className: 'badge muted', text: 'Not eligible' }));
      }
      tbody.append(el('tr', {
        children: [
          el('td', { text: r.name }),
          el('td', { text: r.roll_number || '—' }),
          el('td', { text: r.registration_code || '—' }),
          el('td', { text: r.status }),
          el('td', { text: r.checked_in_at ? formatDate(r.checked_in_at, true) : '—' }),
          action,
        ],
      }));
    }
  } catch (err) {
    setAlert(alertBox, err.message, 'error');
  }
}

select.addEventListener('change', loadAttendees);

async function load() {
  const user = await requireRole('organizer', 'admin');
  if (!user) return;
  try {
    await loadEvents();
    await loadAttendees();
  } catch (err) {
    setAlert(alertBox, err.message, 'error');
  }
}

load();
