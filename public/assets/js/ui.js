import { api } from './api.js';

let navPromise = null;

export function el(tag, options = {}) {
  const node = document.createElement(tag);
  if (options.text !== undefined) node.textContent = String(options.text);
  if (options.className) node.className = options.className;
  if (options.href) node.setAttribute('href', options.href);
  if (options.type) node.setAttribute('type', options.type);
  if (options.id) node.id = options.id;
  if (options.attrs) {
    for (const [key, value] of Object.entries(options.attrs)) {
      if (value !== null && value !== undefined) node.setAttribute(key, String(value));
    }
  }
  if (options.children) {
    for (const child of options.children) if (child) node.append(child);
  }
  return node;
}

export function clear(node) {
  while (node && node.firstChild) node.removeChild(node.firstChild);
}

export function showToast(message, type = 'info') {
  let region = document.querySelector('.toast-region');
  if (!region) {
    region = el('div', { className: 'toast-region', attrs: { 'aria-live': 'polite' } });
    document.body.append(region);
  }
  const toast = el('div', { className: `toast ${type}`, text: message, attrs: { role: 'status' } });
  region.append(toast);
  setTimeout(() => toast.remove(), 5000);
}

export function setAlert(container, message, type = 'info') {
  clear(container);
  if (!message) return null;
  const node = el('div', { className: `alert ${type}`, text: message, attrs: { role: 'alert' } });
  container.append(node);
  return node;
}

export function formatDate(value, withTime = false) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    ...(withTime ? { timeStyle: 'short' } : {}),
  }).format(date);
}

export function toLocalInput(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function fromLocalInput(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function navLinks(user) {
  const links = [{ label: 'Events', href: '/' }];
  if (!user) {
    links.push({ label: 'Log in', href: '/login.html' }, { label: 'Sign up', href: '/register.html' });
    return links;
  }
  if (user.role === 'student') {
    links.push(
      { label: 'Dashboard', href: '/student/dashboard.html' },
      { label: 'My registrations', href: '/student/registrations.html' }
    );
  } else if (user.role === 'organizer') {
    links.push(
      { label: 'Dashboard', href: '/organizer/dashboard.html' },
      { label: 'Check-in', href: '/organizer/checkin.html' }
    );
  } else if (user.role === 'admin') {
    links.push(
      { label: 'Dashboard', href: '/admin/dashboard.html' },
      { label: 'Events', href: '/admin/events.html' },
      { label: 'Users', href: '/admin/users.html' },
      { label: 'Reports', href: '/admin/reports.html' }
    );
  }
  return links;
}

let currentUser = null;
let currentUserError = null;

export function getCurrentUser() {
  return currentUser;
}

export function resetAuthState() {
  currentUser = null;
  currentUserError = null;
  navPromise = null;
}

export function initNav({ force = false } = {}) {
  if (navPromise && !force) return navPromise;
  navPromise = (async () => {
    const nav = document.getElementById('site-nav');
    const userLabel = document.getElementById('nav-user');
    if (!nav) return null;
    clear(nav);

    let user = null;
    let authError = null;
    try {
      const data = await api.get('/api/auth/me');
      user = data && data.user ? data.user : null;
    } catch (err) {
      // Only treat explicit unauthenticated responses as logged out.
      // Transient/server errors should not force a false logout.
      if (err && err.status === 401) {
        user = null;
      } else {
        authError = err;
        user = null;
      }
    }
    currentUser = user;
    currentUserError = authError;

    nav.append(el('a', { className: 'brand', href: '/', text: 'EVENTORA' }));
    const links = navLinks(user);
    const list = el('div', { className: 'site-nav' });
    for (const link of links) {
      list.append(el('a', { href: link.href, text: link.label }));
    }
    if (user) {
      const logout = el('button', { type: 'button', text: 'Log out' });
      logout.addEventListener('click', async () => {
        try {
          await api.post('/api/auth/logout', {});
        } catch (err) {
          showToast(err.message, 'error');
        } finally {
          resetAuthState();
          window.location.href = '/login.html';
        }
      });
      list.append(logout);
    }
    nav.append(list);
    if (userLabel) userLabel.textContent = user && user.name && user.role ? `${user.name} · ${user.role}` : '';
    return user;
  })();
  return navPromise;
}

export async function requireRole(...roles) {
  const user = await initNav();
  if (user) {
    if (!roles.includes(user.role)) {
      window.location.href = '/';
      return null;
    }
    return user;
  }

  // If /me failed due to a transient/server issue, avoid redirect loop/login bounce.
  if (currentUserError && currentUserError.status !== 401) {
    const alertBox = document.querySelector('[data-auth-alert], #dash-alert, #admin-alert, #org-alert');
    if (alertBox) {
      setAlert(alertBox, `Unable to verify session: ${currentUserError.message || 'Request failed'}`, 'error');
    } else {
      showToast(`Unable to verify session: ${currentUserError.message || 'Request failed'}`, 'error');
    }
    return null;
  }

  window.location.href = '/login.html';
  return null;
}

export function confirmAction(message) {
  if (typeof HTMLDialogElement === 'undefined') return Promise.resolve(window.confirm(message));
  return new Promise((resolve) => {
    const dialog = el('dialog');
    const text = el('p', { text: message });
    const actions = el('div', { className: 'dialog-actions' });
    const cancel = el('button', { className: 'btn btn-ghost', type: 'button', text: 'Cancel' });
    const confirm = el('button', { className: 'btn btn-danger', type: 'button', text: 'Confirm' });
    cancel.addEventListener('click', () => { dialog.returnValue = 'no'; dialog.close(); });
    confirm.addEventListener('click', () => { dialog.returnValue = 'yes'; dialog.close(); });
    actions.append(cancel, confirm);
    dialog.append(text, actions);
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'yes'));
    document.body.append(dialog);
    dialog.showModal();
  });
}

export function badge(text, type = '') {
  return el('span', { className: `badge ${type}`.trim(), text });
}

export function statusBadge(status) {
  const map = {
    published: ['Published', 'success'],
    draft: ['Draft', 'muted'],
    cancelled: ['Cancelled', 'danger'],
    registered: ['Registered', 'success'],
    attended: ['Attended', 'success'],
    cancelled_reg: ['Cancelled', 'muted'],
  };
  const [label, type] = map[status] || [status || '—', 'muted'];
  return badge(label, type);
}
