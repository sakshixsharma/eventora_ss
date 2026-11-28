import { api } from '../api.js';
import { requireRole, el, setAlert, clear, formatDate } from '../ui.js';

const alertBox = document.getElementById('admin-alert');

function stat(label, value) {
  return el('div', { className: 'card stat-card', children: [el('strong', { text: String(value) }), el('span', { text: label })] });
}

function bar(label, value, max) {
  const row = el('div', { className: 'bar-row' });
  const width = max ? Math.max(2, Math.round((value / max) * 100)) : 0;
  row.append(
    el('div', { className: 'bar-label', children: [el('span', { text: label }), el('span', { text: String(value) })] }),
    el('div', { className: 'bar-track', children: [el('div', { className: 'bar-fill', attrs: { style: `width:${width}%` } })] })
  );
  return row;
}

async function load() {
  const user = await requireRole('admin');
  if (!user) return;
  try {
    const data = await api.get('/api/reports/summary');
    const stats = document.getElementById('admin-stats');
    clear(stats);
    stats.append(
      stat('Events', data.totals.events),
      stat('Students', data.totals.students),
      stat('Registrations', data.totals.registrations),
      stat('Attendance rate', `${data.totals.attendanceRate}%`)
    );

    const trend = document.getElementById('admin-trend');
    clear(trend);
    if (!data.registrationTrend.length) {
      trend.append(el('div', { className: 'empty', text: 'No recent registrations.' }));
    } else {
      const max = Math.max(...data.registrationTrend.map((t) => t.count));
      for (const item of data.registrationTrend) {
        trend.append(bar(formatDate(item.day), item.count, max));
      }
    }

    const events = document.getElementById('admin-events');
    clear(events);
    if (!data.registrationsPerEvent.length) {
      events.append(el('div', { className: 'empty', text: 'No events yet.' }));
    } else {
      const max = Math.max(1, ...data.registrationsPerEvent.map((e) => e.registered));
      for (const event of data.registrationsPerEvent.slice(0, 8)) {
        events.append(bar(event.title, event.registered, max));
      }
    }
  } catch (err) {
    setAlert(alertBox, err.message, 'error');
  }
}

load();
