import { api } from '../api.js';
import { requireRole, el, setAlert, showToast, clear, formatDate, statusBadge, confirmAction } from '../ui.js';

const alertBox = document.getElementById('regs-alert');
const tbody = document.getElementById('reg-rows');

async function load() {
  const user = await requireRole('student');
  if (!user) return;
  try {
    const data = await api.get('/api/registrations/me');
    clear(tbody);
    if (!data.registrations.length) {
      const row = el('tr');
      const cell = el('td', { attrs: { colspan: '5' }, children: [el('div', { className: 'empty', text: 'You have no registrations yet.' })] });
      row.append(cell);
      tbody.append(row);
      return;
    }
    for (const r of data.registrations) {
      const actions = el('td');
      actions.append(el('a', { className: 'btn btn-ghost btn-small', href: `/student/pass.html?id=${r.id}`, text: 'View pass' }));
      if (r.status === 'registered') {
        const cancel = el('button', { className: 'btn btn-danger btn-small', type: 'button', text: 'Cancel' });
        cancel.addEventListener('click', async () => {
          if (!(await confirmAction(`Cancel your registration for "${r.title}"?`))) return;
          try {
            await api.post(`/api/registrations/${r.id}/cancel`, {});
            showToast('Registration cancelled', 'success');
            await load();
          } catch (err) {
            showToast(err.message, 'error');
          }
        });
        actions.append(cancel);
      }
      const row = el('tr', {
        children: [
          el('td', { children: [el('a', { href: `/event.html?id=${r.event_id}`, text: r.title })] }),
          el('td', { text: formatDate(r.starts_at, true) }),
          el('td', { text: r.venue || '—' }),
          el('td', {}),
          actions,
        ],
      });
      row.children[3].append(statusBadge(r.status === 'cancelled' ? 'cancelled_reg' : r.status));
      tbody.append(row);
    }
  } catch (err) {
    setAlert(alertBox, err.message, 'error');
  }
}

load();
