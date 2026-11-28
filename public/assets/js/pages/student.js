import { api } from '../api.js';
import { requireRole, el, setAlert, showToast, formatDate, statusBadge } from '../ui.js';

const alertBox = document.getElementById('dash-alert');

function stat(label, value) {
  return el('div', { className: 'card stat-card', children: [el('strong', { text: String(value) }), el('span', { text: label })] });
}

async function load() {
  const user = await requireRole('student');
  if (!user) return;
  try {
    const [regData, notifData, unread] = await Promise.all([
      api.get('/api/registrations/me'),
      api.get('/api/notifications'),
      api.get('/api/notifications/unread-count'),
    ]);
    const registrations = regData.registrations;
    const active = registrations.filter((r) => r.status === 'registered' || r.status === 'attended');
    const upcoming = active.filter((r) => new Date(r.starts_at).getTime() > Date.now());

    const stats = document.getElementById('student-stats');
    while (stats.firstChild) stats.removeChild(stats.firstChild);
    stats.append(
      stat('Active registrations', active.length),
      stat('Upcoming events', upcoming.length),
      stat('Unread notifications', unread.count)
    );

    const up = document.getElementById('student-upcoming');
    while (up.firstChild) up.removeChild(up.firstChild);
    if (!upcoming.length) {
      up.append(el('div', { className: 'empty', text: 'No upcoming registrations yet.' }));
    } else {
      for (const r of upcoming) {
        up.append(el('p', {
          children: [
            el('a', { href: `/event.html?id=${r.event_id}`, text: r.title }),
            document.createTextNode(` · ${formatDate(r.starts_at, true)} · ${r.venue}`),
          ],
        }));
      }
    }

    const list = document.getElementById('student-notifications');
    while (list.firstChild) list.removeChild(list.firstChild);
    document.getElementById('unread-count').textContent = String(unread.count);
    if (!notifData.notifications.length) {
      list.append(el('div', { className: 'empty', text: 'No notifications yet.' }));
    }
    for (const note of notifData.notifications) {
      const row = el('div', { className: 'alert info' });
      row.append(el('span', { text: note.message }), document.createTextNode(` ${formatDate(note.created_at, true)}`));
      if (!note.is_read) {
        const button = el('button', { className: 'btn btn-ghost btn-small', type: 'button', text: 'Mark read' });
        button.addEventListener('click', async () => {
          try {
            await api.post(`/api/notifications/${note.id}/read`, {});
            row.remove();
            const count = await api.get('/api/notifications/unread-count');
            document.getElementById('unread-count').textContent = String(count.count);
          } catch (err) {
            showToast(err.message, 'error');
          }
        });
        row.append(button);
      }
      list.append(row);
    }
  } catch (err) {
    setAlert(alertBox, err.message, 'error');
  }
}

load();
