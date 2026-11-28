import { api } from '../api.js';
import { requireRole, el, setAlert, clear, formatDate } from '../ui.js';

const alertBox = document.getElementById('scan-alert');
const select = document.getElementById('event-select');
const resultBox = document.getElementById('scan-result');
const form = document.getElementById('manual-form');
const reference = document.getElementById('reference');
const video = document.getElementById('scanner-video');
const startButton = document.getElementById('start-camera');
const stopButton = document.getElementById('stop-camera');
const cameraNote = document.getElementById('camera-note');
const preset = new URLSearchParams(window.location.search).get('eventId');

let stream = null;
let detector = null;
let scanning = false;

function showResult(result) {
  resultBox.className = `scanner-result ${result.status || 'invalid'}`;
  clear(resultBox);
  const lines = [result.message || 'Result'];
  if (result.student) lines.push(`${result.student}${result.roll ? ` (${result.roll})` : ''}`);
  if (result.time) lines.push(`Time: ${formatDate(result.time, true)}`);
  if (result.present_count !== undefined) lines.push(`Present: ${result.present_count}`);
  for (const line of lines) resultBox.append(el('div', { text: line }));
}

async function refreshCount() {
  if (!select.value) return;
  const data = await api.get(`/api/attendance/event/${select.value}`);
  const count = data.attendance.length;
  if (resultBox.classList.contains('idle')) {
    showResult({ status: 'idle', message: `Ready · ${count} checked in` });
  }
}

async function verify(value) {
  const text = String(value || '').trim();
  if (!text || !select.value) return;
  setAlert(alertBox, '');
  const body = { event_id: Number(select.value) };
  if (/^[0-9a-f]{64}$/i.test(text)) body.token = text;
  else body.reference = text;
  try {
    const result = await api.post('/api/attendance/verify', body);
    showResult(result);
    await refreshCount();
  } catch (err) {
    showResult({ status: 'invalid', message: err.message });
  }
}

async function scanLoop() {
  if (!scanning || !detector || video.readyState < 2) return;
  try {
    const codes = await detector.detect(video);
    if (codes.length) {
      scanning = false;
      await verify(codes[0].rawValue);
      setTimeout(() => {
        if (stream) {
          scanning = true;
          scanLoop();
        }
      }, 2000);
      return;
    }
  } catch (err) {
    cameraNote.textContent = `Scanner error: ${err.message}`;
  }
  requestAnimationFrame(scanLoop);
}

async function startCamera() {
  if (!navigator.mediaDevices?.getUserMedia || typeof window.BarcodeDetector === 'undefined') {
    cameraNote.textContent = 'Camera QR scanning is unavailable in this browser. Use the manual field instead.';
    return;
  }
  try {
    detector = new window.BarcodeDetector({ formats: ['qr_code'] });
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    video.srcObject = stream;
    video.hidden = false;
    await video.play();
    scanning = true;
    startButton.disabled = true;
    stopButton.disabled = false;
    cameraNote.textContent = 'Camera active. Show a pass QR to the camera.';
    scanLoop();
  } catch (err) {
    cameraNote.textContent = `Camera unavailable: ${err.message}. Use the manual field.`;
  }
}

function stopCamera() {
  scanning = false;
  if (stream) {
    for (const track of stream.getTracks()) track.stop();
    stream = null;
  }
  video.srcObject = null;
  video.hidden = true;
  startButton.disabled = false;
  stopButton.disabled = true;
  cameraNote.textContent = 'Camera stopped.';
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  await verify(reference.value);
  reference.select();
});

select.addEventListener('change', () => {
  stopCamera();
  showResult({ status: 'idle', message: 'Ready' });
  refreshCount();
});
startButton.addEventListener('click', startCamera);
stopButton.addEventListener('click', stopCamera);
window.addEventListener('pagehide', stopCamera);

async function loadEvents() {
  const [eventData, me] = await Promise.all([api.get('/api/events?limit=100'), api.get('/api/auth/me')]);
  const events = me.user.role === 'organizer'
    ? eventData.events.filter((e) => Number(e.organizer_id) === Number(me.user.id))
    : eventData.events;
  clear(select);
  for (const event of events) {
    select.append(el('option', { value: event.id, text: `${event.title} — ${formatDate(event.starts_at, true)}` }));
  }
  if (preset) select.value = preset;
  await refreshCount();
}

async function load() {
  const user = await requireRole('organizer', 'admin');
  if (!user) return;
  try {
    await loadEvents();
  } catch (err) {
    setAlert(alertBox, err.message, 'error');
  }
}

load();
