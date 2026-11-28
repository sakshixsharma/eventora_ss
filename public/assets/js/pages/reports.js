import { api } from '../api.js';
import { requireRole, el, setAlert, clear, formatDate } from '../ui.js';

const alertBox = document.getElementById('report-alert');
const select = document.getElementById('event-select');
const statsBox = document.getElementById('report-stats');
const rows = document.getElementById('report-rows');
const detail = document.getElementById('detail-report');

function stat(label, value) {
  return el('div', { className: 'card stat-card', children: [el('strong', { text: String(value) }), el('span', { text: label })] });
}

async function loadDetail() {
  clear(detail);
  if (!select.value) return;
  try {
    const report = await api.get(`/api/reports/events/${select.value}`);
    detail.append(
      el('p', { text: `${report.event.title} · ${formatDate(report.event.starts_at, true)} · ${report.event.venue}` }),
      el('p', { text: `Registered ${report.registered} · Present ${report.present} · Absent ${report.absent} · Participation ${report.participation}%` })
    );
  } catch (err) {
    setAlert(alertBox, err.message, 'error');
  }
}

async function load() {
  const user = await requireRole('admin');
  if (!user) return;
  try {
    const data = await api.get('/api/reports/summary');
    clear(statsBox);
    statsBox.append(
      stat('Events', data.totals.events),
      stat('Registrations', data.totals.registrations),
      stat('Checked in', data.totals.attendance),
      stat('Attendance rate', `${data.totals.attendanceRate}%`)
    );

    clear(rows);
    clear(select);
    for (const event of data.registrationsPerEvent) {
      select.append(el('option', { value: event.id, text: event.title }));
      const link = el('a', {
        className: 'btn btn-ghost btn-small',
        href: `/api/reports/events/${event.id}?format=csv`,
        attrs: { download: `event-${event.id}-report.csv` },
        text: 'CSV',
      });
      rows.append(el('tr', {
        children: [
          el('td', { text: event.title }),
          el('td', { text: event.category }),
          el('td', { text: String(event.registered) }),
          el('td', { text: String(event.present) }),
          el('td', { text: String(event.absent) }),
          el('td', { text: `${event.participation}%` }),
          el('td', { children: [link] }),
        ],
      }));
    }
    await loadDetail();
  } catch (err) {
    setAlert(alertBox, err.message, 'error');
  }
}

select.addEventListener('change', loadDetail);
load();
