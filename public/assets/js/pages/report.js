import { api } from '../api.js';
import { requireRole, el, setAlert, clear, formatDate } from '../ui.js';

const alertBox = document.getElementById('report-alert');
const select = document.getElementById('event-select');
const statsBox = document.getElementById('report-stats');
const attendeesBox = document.getElementById('report-attendees');
const preset = new URLSearchParams(window.location.search).get('eventId');

function stat(label, value) {
  return el('div', { className: 'card stat-card', children: [el('strong', { text: String(value) }), el('span', { text: label })] });
}

async function loadEvents() {
  const [eventData, me] = await Promise.all([api.get('/api/events?limit=100'), api.get('/api/auth/me')]);
  const events = me.user.role === 'organizer'
    ? eventData.events.filter((e) => Number(e.organizer_id) === Number(me.user.id))
    : eventData.events;
  clear(select);
  for (const event of events) select.append(el('option', { value: event.id, text: event.title }));
  if (preset) select.value = preset;
}

async function loadReport() {
  setAlert(alertBox, '');
  clear(statsBox);
  clear(attendeesBox);
  if (!select.value) return;
  try {
    const report = await api.get(`/api/reports/events/${select.value}`);
    statsBox.append(
      stat('Registered', report.registered),
      stat('Present', report.present),
      stat('Absent', report.absent),
      stat('Participation', `${report.participation}%`)
    );
    const link = el('a', {
      className: 'btn btn-primary btn-small no-print',
      href: `/api/reports/events/${select.value}?format=csv`,
      attrs: { download: `event-${select.value}-report.csv` },
      text: 'Download CSV',
    });
    attendeesBox.append(link);
    const table = el('div', { className: 'table-wrap section-spaced' });
    const body = el('tbody');
    for (const a of report.attendees) {
      body.append(el('tr', {
        children: [
          el('td', { text: a.name }),
          el('td', { text: a.roll_number || '—' }),
          el('td', { text: a.registration_code || '—' }),
          el('td', { text: a.checked_in_at ? formatDate(a.checked_in_at, true) : 'Absent' }),
        ],
      }));
    }
    const head = el('thead', { children: [el('tr', {
      children: ['Student', 'Roll', 'Code', 'Attendance'].map((label) => el('th', { attrs: { scope: 'col' }, text: label })),
    })] });
    table.append(el('table', { children: [head, body] }));
    attendeesBox.append(table);
  } catch (err) {
    setAlert(alertBox, err.message, 'error');
  }
}

select.addEventListener('change', loadReport);

async function load() {
  const user = await requireRole('organizer', 'admin');
  if (!user) return;
  try {
    await loadEvents();
    await loadReport();
  } catch (err) {
    setAlert(alertBox, err.message, 'error');
  }
}

load();
