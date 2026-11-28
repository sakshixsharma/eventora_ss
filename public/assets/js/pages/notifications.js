import { api } from '../api.js';
import { requireRole, el, setAlert, showToast, clear, formatDate } from '../ui.js';

const alertBox = document.getElementById('notif-alert');
const list = document.getElementById('notification-list');
const allButton = document.getElementById('mark-all-read');

async function load() {
  const user = await requireRole('student', 'organizer', 'admin');
  if (!user) return;
  try {
    const [data, unread] = await Promise.all([
      api.get('/api/notifications'),
      api.get('/api/notifications/unread-count'),
    ]);
    document.getElementById('notif-count').textContent = String(unread.count);
    allButton.hidden = unread.count === 0;
    clear(list);
    if (!data.notifications.length) {
      list.append(el('div', { className: 'empty', text: 'No notifications yet.' }));
      return;
    }
    for (const note of data.notifications) {
      const row = el('article', { className: `card notification${note.is_read ? '' : ' unread'}` });
      row.append(
        el('p', { text: note.message }),
        el('p', { className: 'meta', text: formatDate(note.created_at, true) })
      );
      if (!note.is_read) {
        const button = el('button', { className: 'btn btn-ghost btn-small', type: 'button', text: 'Mark as read' });
        button.addEventListener('click', async () => {
          try {
            await api.post(`/api/notifications/${note.id}/read`, {});
            await load();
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

allButton.addEventListener('click', async () => {
  try {
    await api.post('/api/notifications/read-all', {});
    showToast('All notifications marked as read', 'success');
    await load();
  } catch (err) {
    showToast(err.message, 'error');
  }
});

load();
