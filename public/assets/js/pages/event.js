import { api, assetUrl } from '../api.js';
import { initNav, el, setAlert, showToast, formatDate, badge, statusBadge } from '../ui.js';

const root = document.getElementById('event-detail');
const alertBox = document.getElementById('detail-alert');
const id = new URLSearchParams(window.location.search).get('id');

function infoRow(label, value) {
  return el('p', { children: [el('strong', { text: `${label}: ` }), document.createTextNode(value || '—')] });
}

async function load() {
  setAlert(alertBox, '');
  if (!id) {
    setAlert(alertBox, 'No event was selected.', 'error');
    return;
  }
  try {
    const { event } = await api.get(`/api/events/${encodeURIComponent(id)}`);
    const user = await initNav();
    let alreadyRegistered = false;
    if (user && user.role === 'student') {
      const data = await api.get('/api/registrations/me');
      alreadyRegistered = data.registrations.some((r) => Number(r.event_id) === Number(event.id) && r.status !== 'cancelled');
    }

    const poster = event.image_path
      ? el('img', { className: 'detail-poster', attrs: { src: assetUrl(event.image_path), alt: `Poster for ${event.title}` } })
      : el('div', { className: 'poster-placeholder', text: event.category || 'EVENTORA' });

    const main = el('section', { className: 'card', children: [poster] });
    const details = el('section', { className: 'card' });
    details.append(
      statusBadge(event.status),
      badge(event.category || 'General', 'muted'),
      el('h1', { className: 'section-title', text: event.title }),
      el('p', { text: event.description || 'No description provided.' })
    );

    const deadlinePassed = event.registration_deadline && new Date(event.registration_deadline).getTime() <= Date.now();
    const open = event.status === 'published' && !deadlinePassed && event.seats_left > 0;

    details.append(
      infoRow('When', `${formatDate(event.starts_at, true)} – ${formatDate(event.ends_at, true)}`),
      infoRow('Venue', event.venue),
      infoRow('Organizer', event.organizer_name),
      infoRow('Registration deadline', formatDate(event.registration_deadline, true)),
      infoRow('Seats left', String(event.seats_left ?? 0))
    );

    if (!user) {
      details.append(el('p', { children: [document.createTextNode('Please '), el('a', { href: '/login.html', text: 'log in' }), document.createTextNode(' to register.')] }));
    } else if (user.role !== 'student') {
      details.append(el('p', { className: 'section-subtitle', text: 'Only student accounts can register.' }));
    } else {
      const button = el('button', { className: 'btn btn-primary', type: 'button', text: alreadyRegistered ? 'Already registered' : open ? 'Register now' : 'Registration closed' });
      button.disabled = alreadyRegistered || !open;
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          const data = await api.post('/api/registrations', { event_id: Number(event.id) });
          showToast(`Registered! Code: ${data.registration.registration_code}`, 'success');
          window.location.href = `/student/pass.html?id=${data.registration.id}`;
        } catch (err) {
          showToast(err.message, 'error');
          button.disabled = false;
        }
      });
      details.append(button);
      if (alreadyRegistered) {
        const reg = (await api.get('/api/registrations/me')).registrations.find((r) => Number(r.event_id) === Number(event.id));
        if (reg) details.append(el('a', { className: 'btn btn-ghost section-spaced', href: `/student/pass.html?id=${reg.id}`, text: 'View my pass' }));
      }
    }

    while (root.firstChild) root.removeChild(root.firstChild);
    root.append(main, details);
  } catch (err) {
    setAlert(alertBox, err.message, 'error');
  }
}

load();
