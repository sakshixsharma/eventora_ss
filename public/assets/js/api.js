// API_BASE_URL is injected by public/assets/js/config.js at build time.
// An empty value means the frontend and API share one origin (Express serves both).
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

function runtimeMisconfigMessage() {
  if (typeof window === 'undefined') return '';
  const host = window.location.hostname || '';
  const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(host);
  if (!API_BASE && !isLocal) {
    return 'Frontend API base URL is not configured. Set Vercel environment variable API_BASE_URL to your Render backend URL and redeploy.';
  }
  if (API_BASE && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(API_BASE) && !isLocal) {
    return 'Frontend API base URL points to localhost in a deployed environment. Set API_BASE_URL to your Render backend URL.';
  }
  return '';
}

function contentTypeOf(response) {
  return String(response.headers.get('content-type') || '').toLowerCase();
}

function isJsonResponse(response) {
  const type = contentTypeOf(response);
  return type.includes('application/json') || type.includes('+json');
}

async function readResponseBody(response) {
  const contentType = contentTypeOf(response);
  if (isJsonResponse(response)) {
    try {
      return { data: await response.json(), isJson: true, isHtml: false, contentType };
    } catch {
      return { data: null, isJson: false, isHtml: false, contentType, parseError: 'Invalid JSON response' };
    }
  }

  const text = await response.text().catch(() => '');
  const looksHtml = /<!doctype html|<html[\s>]/i.test(text) || contentType.includes('text/html');
  return { data: null, isJson: false, isHtml: looksHtml, contentType, text };
}

function safeDiagnostic(url, response, body) {
  return {
    url,
    status: response.status,
    contentType: body.contentType || '',
    json: body.isJson,
    html: body.isHtml,
  };
}

function buildResponseError(url, response, body, fallback) {
  const diagnostic = safeDiagnostic(url, response, body);
  let message = (body.data && (body.data.error || body.data.message)) || fallback || `Request failed (${response.status})`;

  if (!body.isJson) {
    if (body.isHtml) {
      message = 'Server returned an HTML page instead of JSON. Check API_BASE_URL/Vercel configuration and backend availability.';
    } else if (body.parseError) {
      message = body.parseError;
    } else if (!message || /^Request failed/.test(message)) {
      message = `Unexpected response from server (${response.status}).`;
    }
  }

  const err = new Error(message);
  err.status = response.status;
  err.details = body.data && body.data.details;
  err.diagnostic = diagnostic;
  return err;
}

let csrfPromise = null;

async function fetchCsrf(force = false) {
  if (!force && csrfPromise) return csrfPromise;
  const configError = runtimeMisconfigMessage();
  if (configError) return Promise.reject(new Error(configError));

  const url = resolve('/api/csrf-token');
  csrfPromise = fetch(url, { credentials: CREDENTIALS })
    .then(async (response) => {
      const body = await readResponseBody(response);
      if (!response.ok || !body.isJson || !body.data || !body.data.csrfToken) {
        throw buildResponseError(url, response, body, 'Could not obtain CSRF token');
      }
      return body.data.csrfToken;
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

function isCsrfError(response, body) {
  if (response.status !== 403) return false;
  const data = body && body.data;
  return Boolean(data && (/csrf/i.test(String(data.error || '')) || data.code === 'EBADCSRFTOKEN'));
}

async function request(path, options = {}) {
  const configError = runtimeMisconfigMessage();
  if (configError) throw new Error(configError);

  const method = (options.method || 'GET').toUpperCase();
  const unsafe = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
  const headers = new Headers(options.headers || {});
  const body = options.body;

  if (body && !(body instanceof FormData) && !(body instanceof URLSearchParams) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const url = resolve(path);
  const send = async (token) => {
    const requestHeaders = new Headers(headers);
    if (unsafe && token) requestHeaders.set('x-csrf-token', token);
    return fetch(url, {
      ...options,
      method,
      headers: requestHeaders,
      credentials: CREDENTIALS,
    });
  };

  if (!unsafe) return send(null);

  let response = await send(await fetchCsrf());
  const firstBody = await readResponseBody(response.clone());
  if (isCsrfError(response, firstBody)) {
    response = await send(await fetchCsrf(true));
  }
  return response;
}

async function requestJson(path, options = {}) {
  const response = await request(path, options);
  const body = await readResponseBody(response);
  if (!response.ok) {
    throw buildResponseError(resolve(path), response, body);
  }
  if (!body.isJson) {
    throw buildResponseError(resolve(path), response, body, 'Unexpected non-JSON response');
  }
  return body.data;
}

const api = {
  request,
  requestJson,
  fetchCsrf,
  resetCsrf,
  resolve,
  runtimeMisconfigMessage,
  get: (path) => requestJson(path),
  post: (path, body) => requestJson(path, { method: 'POST', body: JSON.stringify(body) }),
  put: (path, body) => requestJson(path, { method: 'PUT', body: JSON.stringify(body) }),
  del: (path) => requestJson(path, { method: 'DELETE' }),
  postForm: (path, formData) => requestJson(path, { method: 'POST', body: formData }),
  putForm: (path, formData) => requestJson(path, { method: 'PUT', body: formData }),
};

export { api, assetUrl, fetchCsrf, resetCsrf, request, requestJson, resolve, runtimeMisconfigMessage };
