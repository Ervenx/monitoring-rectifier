// Koneksi ke backend Cloudflare Workers API (/api/*).

export async function apiRequest(method, path, body) {
  const opts = {
    method,
    credentials: 'same-origin',
    headers: {},
  };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(path, opts);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = new Error((data && data.error) || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export const apiGet = (path) => apiRequest('GET', path);
export const apiPost = (path, body) => apiRequest('POST', path, body);
export const apiPut = (path, body) => apiRequest('PUT', path, body);
export const apiPatch = (path, body) => apiRequest('PATCH', path, body);
export const apiDelete = (path) => apiRequest('DELETE', path);
