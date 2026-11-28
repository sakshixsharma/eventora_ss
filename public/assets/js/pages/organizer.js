import { api } from '../api.js';
import { requireRole, el, setAlert, clear, formatDate, statusBadge } from '../ui.js';

const alertBox = document.getElementById('org-alert');

function stat(label, value) {
  return el('div', { className: 'card stat-card', children: [el('strong', { text: String(value) }), el('span', { text: label })] });
}

async function load() {
  const user = await requireRole('organizer', 'admin');
  if (!user) return;
  try {
    const [eventData, summary] = await Promise.all([
      api.get('/api/events?limit=100'),
      api.get('/api/reports/summary'),
    ]);
    const mine = eventData.events.filter((e) => Number(e.organizer_id) === Number(user.id));
    const stats = document.getElementById('org-stats');
    clear(stats);
    stats.append(
      stat('Assigned events', mine.length),
      stat('Registrations', summary.totals.registrations),
      stat('Checked in', summary.totals.attendance)
    );

    const list = document.getElementById('org-events');
    clear(list);
    if (!mine.length) {
      list.append(el('div', { className: 'empty', text: 'No events are assigned to you yet.' }));
      return;
    }
    for (const event of mine) {
      const card = el('article', { className: 'card' });
      card.append(
        el('div', { className: 'btn-row' }, undefined),
        el('h2', { text: event.title }),
        statusBadge(event.status),
        el('p', { className: 'meta', text: `${formatDate(event.starts_at, true)} · ${event.venue} · ${event.registered_count}/${event.capacity} registered` })
      );
      const actions = el('div', { className: 'btn-row' });
      actions.append(
        el('a', { className: 'btn btn-ghost btn-small', href: `/organizer/events.html?id=${event.id}`, text: 'Edit' }),
        el('a', { className: 'btn btn-ghost btn-small', href: `/organizer/attendees.html?eventId=${event.id}`, text: 'Attendees' }),
        el('a', { className: 'btn btn-primary btn-small', href: `/organizer/checkin.html?eventId=${event.id}`, text: 'Check-in' }),
        el('a', { className: 'btn btn-ghost btn-small', href: `/organizer/report.html?eventId=${event.id}`, text: 'Report' })
      );
      card.append(actions);
      list.append(card);
    }
  } catch (err) {
    setAlert(alertBox, err.message, 'error');
  }
}

load();
