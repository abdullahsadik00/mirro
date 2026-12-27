// Tiny API client + auth storage.
const KEY = 'mirro.auth'

export function getAuth () {
  try { return JSON.parse(localStorage.getItem(KEY)) } catch { return null }
}
export function setAuth (auth) {
  if (auth) localStorage.setItem(KEY, JSON.stringify(auth)); else localStorage.removeItem(KEY)
}

export class ApiError extends Error { constructor (status, message) { super(message); this.status = status } }

export async function api (path, { method = 'GET', body, token } = {}) {
  const t = token ?? getAuth()?.token
  const res = await fetch(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(t ? { authorization: `Bearer ${t}` } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/auth')) { setAuth(null); location.assign('/login?next=' + encodeURIComponent(location.pathname)) }
    throw new ApiError(res.status, json.error || res.statusText)
  }
  return json
}

export function navigate (to, { replace = false } = {}) {
  history[replace ? 'replaceState' : 'pushState']({}, '', to)
  window.dispatchEvent(new PopStateEvent('popstate'))
}
