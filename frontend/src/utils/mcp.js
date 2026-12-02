// Only an opaque challenge crosses the login boundary, never a caller's
// redirect, account, client name, or proposed scope.
export function mcpChallenge(hash) {
  return /^#mcp_authorize=([A-Za-z0-9_-]{1,512})$/.exec(hash)?.[1] ?? ''
}

export function withMcpChallenge(path, challenge) {
  return challenge ? `${path}#mcp_authorize=${challenge}` : path
}

export function clearMcpChallenge() {
  const url = new URL(window.location.href)
  if (url.searchParams.has('mcp_authorize')) url.searchParams.delete('mcp_authorize')
  if (new URLSearchParams(url.hash.slice(1)).has('mcp_authorize')) url.hash = ''
  if (url.href !== window.location.href) window.history.replaceState(window.history.state, '', url.href)
}

export function takeMcpChallenge() {
  const challenge = mcpChallenge(window.location.hash)
  clearMcpChallenge()
  return challenge
}

export function consentCallbackURL(value) {
  if (typeof value !== 'string' || /[\s\\#]/.test(value)) return null
  try {
    const url = new URL(value)
    const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname)
    if (url.username || url.password || (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))) return null
    return url
  } catch {
    return null
  }
}

// The navigation destination must match the callback the owner reviewed.
// Only the authorization response parameters may be added to its query.
function verifiedCallback(preview, result, responseKey) {
  const expected = consentCallbackURL(preview)
  const actual = consentCallbackURL(result)
  if (!expected || !actual || expected.origin !== actual.origin || expected.pathname !== actual.pathname) return null
  if (['code', 'error', 'state', 'iss'].some(key => expected.searchParams.has(key))) return null
  const query = new URLSearchParams(actual.search)
  for (const key of [responseKey, 'state', 'iss']) {
    if (query.getAll(key).length > 1) return null
    query.delete(key)
  }
  query.sort()
  expected.searchParams.sort()
  return query.toString() === expected.searchParams.toString() ? actual : null
}

export function approvedCallback(preview, result) {
  const url = verifiedCallback(preview, result, 'code')
  return url?.searchParams.get('code') ? url.href : null
}

export function deniedCallback(preview, result) {
  const url = verifiedCallback(preview, result, 'error')
  return url?.searchParams.get('error') === 'access_denied' && url.searchParams.get('iss') ? url.href : null
}

// The detail endpoint supplies re-encoded raster bytes, never URLs. Do not
// treat filenames, HTML, SVG or arbitrary data: strings as image sources.
export function normalizedDraftImage(image) {
  if (!image || typeof image.mime_type !== 'string' || typeof image.data !== 'string' ||
      image.data.length % 4 !== 0 || image.data.trim() !== image.data) return ''
  const prefix = { 'image/jpeg': '/9j/', 'image/png': 'iVBORw0KGgo' }
  if (!Object.hasOwn(prefix, image.mime_type) || !image.data.startsWith(prefix[image.mime_type]) ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)) return ''
  return `data:${image.mime_type};base64,${image.data}`
}

export function draftScalars(tx) {
  const { account, date, time = '', item, type, amount, memo = '' } = tx
  return { account, date, time, item, type, amount, memo }
}
