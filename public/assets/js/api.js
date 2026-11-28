// API_BASE_URL is injected by public/assets/js/config.js at build time.
// An empty value means the frontend and API share one origin.
const API_BASE = String(
  (typeof window !== 'undefined' && window.EVENTORA_API_BASE) || ''
).replace(/\/+$/, '');

const CREDENTIALS = API_BASE ? 'include' : 'same-origin';

function resolve(path) {
  return API_BASE ? `${API_BASE}${path.startsWith('/') ? '' : '/'}${path}` : path;
}

// Uploaded images are stored by the API server, not by the static frontend.
function assetUrl(path) {
  if (!path) return '';
  if (/^(https?:)?\/\//i.test(path)) return path;
  if (!API_BASE) return path;
  return `${API_BASE}${path.startsWith('/') ? '' : '/'}${path}`;
}

let csrfPromise = null;

async function fetchCsrf(force = false) {
  if (!force && csrfPromise) return csrfPromise;
  csrfPromise = fetch(resolve('/api/csrf-token'), { credentials: CREDENTIALS })
    .then(async (response) => {
      if (!response.ok) throw new Error('Could not obtain CSRF token');
      const data = await response.json();
      if (!data.csrfToken) throw new Error('CSRF token missing');
      return data.csrfToken;
    })
    .catch((err) => {
      csrfPromise = null;
      throw err;
    });
  return csrfPromise;
}

function resetCsrf() {
  csrfPromise = null;
}

function isCsrfError(response) {
  if (response.status !== 403) return Promise.resolve(false);
  return response.clone().json()
    .then((data) => /csrf/i.test(String(data?.error || '')) || data?.code === 'EBADCSRFTOKEN')
    .catch(() => false);
}

async function request(path, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const unsafe = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
  const headers = new Headers(options.headers || {});
  const body = options.body;

  if (body && !(body instanceof FormData) && !(body instanceof URLSearchParams) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const send = async (token) => {
    const requestHeaders = new Headers(headers);
    if (unsafe && token) requestHeaders.set('x-csrf-token', token);
    return fetch(resolve(path), {
      ...options,
      method,
      headers: requestHeaders,
      credentials: CREDENTIALS,
    });
  };

  if (!unsafe) return send(null);

  let response = await send(await fetchCsrf());
  if (await isCsrfError(response)) {
    response = await send(await fetchCsrf(true));
  }
  return response;
}

async function requestJson(path, options = {}) {
  const response = await request(path, options);
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const message = data?.error || data?.message || `Request failed (${response.status})`;
    const err = new Error(message);
    err.status = response.status;
    err.details = data?.details;
    throw err;
  }
  return data;
}

const api = {
  request,
  requestJson,
  fetchCsrf,
  resetCsrf,
  get: (path) => requestJson(path),
  post: (path, body) => requestJson(path, { method: 'POST', body: JSON.stringify(body) }),
  put: (path, body) => requestJson(path, { method: 'PUT', body: JSON.stringify(body) }),
  del: (path) => requestJson(path, { method: 'DELETE' }),
  postForm: (path, formData) => requestJson(path, { method: 'POST', body: formData }),
  putForm: (path, formData) => requestJson(path, { method: 'PUT', body: formData }),
};

export { api, assetUrl, fetchCsrf, resetCsrf, request, requestJson };
