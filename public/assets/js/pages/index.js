import { api, assetUrl } from '../api.js';
import { initNav, el, setAlert, formatDate, badge } from '../ui.js';

const list = document.getElementById('event-list');
const form = document.getElementById('event-filters');
const alertBox = document.getElementById('event-alert');

function eventCard(event) {
  const card = el('article', { className: 'event-card' });
  if (event.image_path) {
    card.append(el('img', { className: 'poster', attrs: { src: assetUrl(event.image_path), alt: `Poster for ${event.title}` } }));
  } else {
    card.append(el('div', { className: 'poster-placeholder', text: event.category || 'EVENTORA' }));
  }
  const body = el('div', { className: 'event-card-body' });
  body.append(
    badge(event.category || 'General'),
    el('h3', { children: [el('a', { href: `/event.html?id=${event.id}`, text: event.title })] }),
    el('p', { text: event.description || 'No description provided.' }),
    el('div', {
      className: 'meta',
      children: [
        el('span', { text: formatDate(event.starts_at, true) }),
        el('span', { text: event.venue || 'Venue to be announced' }),
        el('span', { text: `${event.seats_left ?? Math.max(0, event.capacity - event.registered_count)} seats left` }),
      ],
    }),
    el('a', { className: 'btn btn-primary btn-small', href: `/event.html?id=${event.id}`, text: 'View details' })
  );
  card.append(body);
  return card;
}

async function loadEvents() {
  setAlert(alertBox, '');
  const params = new URLSearchParams();
  const search = document.getElementById('search').value.trim();
  const category = document.getElementById('category').value;
  const date = document.getElementById('date').value;
  if (search) params.set('search', search);
  if (category) params.set('category', category);
  if (date) params.set('date', date);
  params.set('limit', '60');

  try {
    const data = await api.get(`/api/events?${params.toString()}`);
    while (list.firstChild) list.removeChild(list.firstChild);
    if (!data.events.length) {
      list.append(el('div', { className: 'empty', text: 'No events match these filters.' }));
      return;
    }
    for (const event of data.events) list.append(eventCard(event));
  } catch (err) {
    setAlert(alertBox, err.message, 'error');
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  loadEvents();
});

initNav();
loadEvents();
