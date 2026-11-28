import { api } from '../api.js';
import { requireRole, el, setAlert, showToast, clear, formatDate, badge } from '../ui.js';

const card = document.getElementById('pass-card');
const alertBox = document.getElementById('pass-alert');
const id = new URLSearchParams(window.location.search).get('id');
let qrDataUrl = '';

function svgToDataUrl(svg) {
  const bytes = new TextEncoder().encode(svg);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}

function field(label, value, className = '') {
  return el('div', { className, children: [el('small', { text: label }), el('p', { text: String(value || '—') })] });
}

async function load() {
  const user = await requireRole('student');
  if (!user) return;
  if (!id) {
    setAlert(alertBox, 'No registration was selected.', 'error');
    return;
  }
  try {
    const data = await api.get(`/api/registrations/${encodeURIComponent(id)}/pass`);
    const pass = data.pass;
    qrDataUrl = svgToDataUrl(data.qrSvg);

    clear(card);
    const head = el('div', { className: 'pass-head' });
    head.append(
      el('div', {}, [
        badge('EVENTORA', 'success'),
        el('h1', { className: 'section-title', text: 'Digital event pass' }),
        el('p', { className: 'pass-code', text: pass.registration_code || 'Pending' }),
      ]),
      badge(pass.status)
    );
    const grid = el('div', { className: 'grid grid-2' });
    grid.append(
      field('Student', pass.student_name),
      field('Roll number', pass.roll_number),
      field('Event', pass.event_title),
      field('Date', formatDate(pass.starts_at, true)),
      field('Venue', pass.venue),
      field('Department', pass.department)
    );
    card.append(head, grid);
    const qr = el('div', { className: 'pass-qr', children: [el('img', { attrs: { src: qrDataUrl, alt: 'QR code for this pass' } })] });
    card.append(qr, el('p', { className: 'section-subtitle', text: `Registration code: ${pass.registration_code || '—'}` }));
  } catch (err) {
    setAlert(alertBox, err.message, 'error');
  }
}

document.getElementById('print-pass').addEventListener('click', () => window.print());
document.getElementById('download-pass').addEventListener('click', () => {
  if (!qrDataUrl) {
    showToast('Pass is not ready yet', 'error');
    return;
  }
  const image = new Image();
  image.onload = () => {
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    canvas.getContext('2d').drawImage(image, 0, 0);
    const link = document.createElement('a');
    link.download = 'eventora-pass-qr.png';
    link.href = canvas.toDataURL('image/png');
    link.click();
  };
  image.src = qrDataUrl;
});

load();
