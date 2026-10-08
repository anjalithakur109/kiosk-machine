/**
 * Provider client and payload helper service.
 *
 * Purpose:
 * - centralize MoneyOne, Finduit, and Hubble API client behavior
 * - keep provider auth caching and response parsing out of `server.js`
 * - expose shared payload extractors used across routes and background jobs
 *
 * Design notes:
 * - fetch, crypto, and env are injected so the module stays easy to test
 * - auth caches remain process-local exactly as before
 * - helper utilities are exported because other features reuse them too
 */

function createProviderClientService({ fetchImpl, crypto, env = process.env } = {}) {
  let finduitAuthCache = {
    token: '',
    expiresAtEpoch: 0
  }

  let hubbleAuthCache = {
    token: '',
    expiresAtEpoch: 0
  }

  const MONEYONE_BASE_URL = String(env.MONEYONE_BASE_URL || '').trim()
  const MONEYONE_CLIENT_ID = String(env.MONEYONE_CLIENT_ID || '').trim()
  const MONEYONE_CLIENT_SECRET = String(env.MONEYONE_CLIENT_SECRET || '').trim()
  const MONEYONE_ORGANISATION_ID = String(env.MONEYONE_ORGANISATION_ID || '').trim()
  const MONEYONE_APP_IDENTIFIER = String(env.MONEYONE_APP_IDENTIFIER || '').trim()
  const AA_PROVIDER = String(env.AA_PROVIDER || 'moneyone').trim().toLowerCase()
  const FINDUIT_BASE_URL = String(env.FINDUIT_BASE_URL || 'https://services.finduit.in').trim()
  const FINDUIT_FIU_ID = String(env.FINDUIT_FIU_ID || '').trim()
  const FINDUIT_REDIRECTION_KEY = String(env.FINDUIT_REDIRECTION_KEY || '').trim()
  const FINDUIT_USER_ID = String(env.FINDUIT_USER_ID || '').trim()
  const FINDUIT_BEARER_TOKEN = String(env.FINDUIT_BEARER_TOKEN || '').trim()
  const FINDUIT_AUTH_PATH = String(env.FINDUIT_AUTH_PATH || '/api/FIU/Authentication').trim()
  const HUBBLE_BASE_URL = String(env.HUBBLE_BASE_URL || 'https://api.dev.myhubble.money').trim()
  const HUBBLE_CLIENT_ID = String(env.HUBBLE_CLIENT_ID || '').trim()
  const HUBBLE_CLIENT_SECRET = String(env.HUBBLE_CLIENT_SECRET || '').trim()

  function extractProviderErrorMessage(payload, fallbackMessage) {
    const queue = [payload]
    const visited = new Set()

    while (queue.length) {
      const current = queue.shift()
      if (!current || typeof current !== 'object' || visited.has(current)) continue
      visited.add(current)

      if (typeof current.message === 'string' && current.message.trim()) return current.message.trim()
      if (typeof current.Message === 'string' && current.Message.trim()) return current.Message.trim()
      if (typeof current.error === 'string' && current.error.trim()) return current.error.trim()
      if (typeof current.reason === 'string' && current.reason.trim()) return current.reason.trim()
      if (typeof current.code === 'string' && current.code.trim()) return current.code.trim()
      if (typeof current.Code === 'string' && current.Code.trim()) return current.Code.trim()
      if (typeof current.__type === 'string' && current.__type.trim()) return current.__type.trim()

      if (current.message && typeof current.message === 'object') queue.push(current.message)
      if (current.Message && typeof current.Message === 'object') queue.push(current.Message)
      if (current.error && typeof current.error === 'object') queue.push(current.error)
      if (current.reason && typeof current.reason === 'object') queue.push(current.reason)
      if (current.result && typeof current.result === 'object') queue.push(current.result)
    }

    return fallbackMessage
  }

  function findNestedFirstValue(payload, matcher, visited = new Set()) {
    if (payload == null) return null
    if (typeof payload !== 'object') return null
    if (visited.has(payload)) return null
    visited.add(payload)

    if (Array.isArray(payload)) {
      for (const item of payload) {
        const nested = findNestedFirstValue(item, matcher, visited)
        if (nested != null) return nested
      }
      return null
    }

    for (const [key, value] of Object.entries(payload)) {
      if (matcher(key, value, payload)) {
        return value
      }
    }

    for (const value of Object.values(payload)) {
      const nested = findNestedFirstValue(value, matcher, visited)
      if (nested != null) return nested
    }

    return null
  }

  function collectNestedMatches(payload, matcher, visited = new Set(), matches = []) {
    if (payload == null || typeof payload !== 'object') return matches
    if (visited.has(payload)) return matches
    visited.add(payload)

    if (Array.isArray(payload)) {
      if (payload.some((item) => matcher(item))) {
        matches.push(payload)
      }
      payload.forEach((item) => collectNestedMatches(item, matcher, visited, matches))
      return matches
    }

    Object.values(payload).forEach((value) => collectNestedMatches(value, matcher, visited, matches))
    return matches
  }

  function decodeJwtExpiryEpoch(token) {
    const raw = String(token || '').trim()
    if (!raw || !raw.includes('.')) return 0
    try {
      const payload = raw.split('.')[1]
      const normalized = payload.replace(/-/g, '+').replace(/_/g, '/')
      const decoded = JSON.parse(Buffer.from(normalized, 'base64').toString('utf8'))
      return Number(decoded?.exp || 0)
    } catch (_error) {
      return 0
    }
  }

  function buildMoneyoneUrl(endpointPath) {
    if (!MONEYONE_BASE_URL) {
      throw new Error('Legacy AA provider base URL is not configured')
    }
    return new URL(endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`, MONEYONE_BASE_URL).toString()
  }

  function getMoneyoneHeaders() {
    if (!MONEYONE_CLIENT_ID || !MONEYONE_CLIENT_SECRET || !MONEYONE_ORGANISATION_ID || !MONEYONE_APP_IDENTIFIER) {
      throw new Error('Legacy AA provider credentials are not configured')
    }

    return {
      'Content-Type': 'application/json',
      client_id: MONEYONE_CLIENT_ID,
      client_secret: MONEYONE_CLIENT_SECRET,
      organisationId: MONEYONE_ORGANISATION_ID,
      appIdentifier: MONEYONE_APP_IDENTIFIER
    }
  }

  async function parseJsonOrText(response) {
    const rawText = await response.text()
    try {
      return rawText ? JSON.parse(rawText) : {}
    } catch (_error) {
      return { raw: rawText }
    }
  }

  async function callMoneyoneApi({ endpointPath, method = 'POST', body, headers = {} } = {}) {
    const response = await fetchImpl(buildMoneyoneUrl(endpointPath), {
      method,
      headers: {
        ...getMoneyoneHeaders(),
        ...headers
      },
      body: body == null ? undefined : JSON.stringify(body)
    })

    const payload = await parseJsonOrText(response)
    if (!response.ok) {
      const message = extractProviderErrorMessage(payload, `Legacy AA provider request failed with status ${response.status}`)
      const error = new Error(message)
      error.statusCode = response.status
      error.payload = payload
      throw error
    }

    return payload
  }

  function buildFinduitUrl(endpointPath) {
    if (!FINDUIT_BASE_URL) {
      throw new Error('Finduit base URL is not configured')
    }
    return new URL(endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`, FINDUIT_BASE_URL).toString()
  }

  async function callFinduitApi({ endpointPath, method = 'POST', body, token = '', headers = {} } = {}) {
    const response = await fetchImpl(buildFinduitUrl(endpointPath), {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers
      },
      body: body == null ? undefined : JSON.stringify(body)
    })

    const payload = await parseJsonOrText(response)
    if (!response.ok) {
      const message = extractProviderErrorMessage(payload, `Finduit request failed with status ${response.status}`)
      const error = new Error(message)
      error.statusCode = response.status
      error.payload = payload
      throw error
    }

    return payload
  }

  function buildHubbleUrl(endpointPath) {
    if (!HUBBLE_BASE_URL) {
      throw new Error('Hubble base URL is not configured')
    }
    return new URL(endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`, HUBBLE_BASE_URL).toString()
  }

  function createRequestTrackingId(prefix = 'req') {
    return `${prefix}_${Date.now()}_${crypto.randomUUID()}`
  }

  async function authenticateHubble() {
    if (!HUBBLE_CLIENT_ID || !HUBBLE_CLIENT_SECRET) {
      throw new Error('Hubble credentials are not configured')
    }

    const nowEpoch = Math.floor(Date.now() / 1000)
    if (hubbleAuthCache.token && hubbleAuthCache.expiresAtEpoch > nowEpoch + 60) {
      return hubbleAuthCache.token
    }

    const requestId = createRequestTrackingId('hubble_auth')
    const response = await fetchImpl(buildHubbleUrl('/v1/partners/auth/login'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-REQUEST-ID': requestId
      },
      body: JSON.stringify({
        clientId: HUBBLE_CLIENT_ID,
        clientSecret: HUBBLE_CLIENT_SECRET
      })
    })

    const payload = await parseJsonOrText(response)
    if (!response.ok) {
      const message = extractProviderErrorMessage(payload, `Hubble auth failed with status ${response.status}`)
      const error = new Error(message)
      error.statusCode = response.status
      error.payload = payload
      throw error
    }

    const token = String(payload?.token || '').trim()
    const expiresInSecs = Math.max(60, Number(payload?.expiresInSecs || 0) || 0)
    if (!token) {
      throw new Error('Hubble auth did not return a token')
    }

    hubbleAuthCache = {
      token,
      expiresAtEpoch: nowEpoch + expiresInSecs
    }
    return token
  }

  async function callHubbleApi({ endpointPath, method = 'GET', body, requestId, headers = {} } = {}) {
    const token = await authenticateHubble()
    const resolvedRequestId = String(requestId || createRequestTrackingId('hubble')).trim()
    const response = await fetchImpl(buildHubbleUrl(endpointPath), {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'X-REQUEST-ID': resolvedRequestId,
        ...headers
      },
      body: body == null ? undefined : JSON.stringify(body)
    })

    const payload = await parseJsonOrText(response)
    if (!response.ok) {
      const message = extractProviderErrorMessage(payload, `Hubble request failed with status ${response.status}`)
      const error = new Error(message)
      error.statusCode = response.status
      error.payload = payload
      error.requestId = resolvedRequestId
      throw error
    }

    return {
      payload,
      requestId: resolvedRequestId
    }
  }

  function extractFinduitToken(payload = {}) {
    const directCandidates = [
      payload?.token,
      payload?.accessToken,
      payload?.access_token,
      payload?.jwt,
      payload?.bearerToken,
      payload?.data?.token,
      payload?.data?.accessToken,
      payload?.data?.access_token
    ]

    for (const candidate of directCandidates) {
      const normalized = String(candidate || '').trim()
      if (normalized) return normalized
    }

    return findNestedFirstValue(payload, (_key, value) => {
      const normalized = String(value || '').trim()
      return normalized.split('.').length === 3 && normalized.length > 50
    })
  }

  function extractFinduitRedirectUrl(payload = {}) {
    const directCandidates = [
      payload?.redirectUrl,
      payload?.redirectionUrl,
      payload?.redirectURL,
      payload?.url,
      payload?.redirecturl,
      payload?.data?.redirectUrl,
      payload?.data?.redirectionUrl,
      payload?.data?.url
    ]

    for (const candidate of directCandidates) {
      const normalized = String(candidate || '').trim()
      if (/^https?:\/\//i.test(normalized)) return normalized
    }

    const nested = findNestedFirstValue(payload, (key, value) => {
      const normalized = String(value || '').trim()
      return /^https?:\/\//i.test(normalized) && /redirect|aa|finduit|webrd/i.test(String(key || ''))
    })
    return String(nested || '').trim() || null
  }

  function extractFinduitConsentId(payload = {}) {
    const nested = findNestedFirstValue(payload, (key, value) => {
      const normalizedKey = String(key || '').toLowerCase()
      const normalizedValue = String(value || '').trim()
      return normalizedValue && normalizedKey === 'consentid'
    })
    return String(nested || '').trim() || null
  }

  function extractFinduitSessionId(payload = {}) {
    const nested = findNestedFirstValue(payload, (key, value) => {
      const normalizedKey = String(key || '').toLowerCase()
      const normalizedValue = String(value || '').trim()
      return normalizedValue && normalizedKey === 'sessionid'
    })
    return String(nested || '').trim() || null
  }

  function extractFinduitStatus(payload = {}) {
    const directCandidates = [
      payload?.status,
      payload?.eventStatus,
      payload?.message,
      payload?.data?.status,
      payload?.data?.eventStatus,
      payload?.data?.message
    ]

    for (const candidate of directCandidates) {
      const normalized = String(candidate || '').trim()
      if (normalized) return normalized
    }

    return String(findNestedFirstValue(payload, (key, value) => {
      const normalizedKey = String(key || '').toLowerCase()
      const normalizedValue = String(value || '').trim()
      return normalizedValue && (normalizedKey === 'status' || normalizedKey === 'eventstatus')
    }) || '').trim() || null
  }

  function extractFinduitFiItems(payload = {}) {
    const arrays = collectNestedMatches(
      payload,
      (item) => item && typeof item === 'object' && (
        item.Profile ||
        item.Summary ||
        item.Transactions ||
        item.maskedAccountNumber ||
        item.linkReferenceNumber ||
        item.linkRefNumber ||
        item.fiType
      )
    )

    if (!arrays.length) return []

    const seen = new Set()
    return arrays
      .flatMap((items) => items)
      .filter((item) => item && typeof item === 'object')
      .filter((item) => {
        const key = JSON.stringify({
          linkReferenceNumber: item.linkReferenceNumber || item.linkRefNumber || null,
          maskedAccountNumber: item.maskedAccountNumber || null,
          fiType: item.fiType || null,
          bank: item.bank || null
        })
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
  }

  async function authenticateFinduit() {
    if (!FINDUIT_FIU_ID || !FINDUIT_REDIRECTION_KEY || !FINDUIT_USER_ID) {
      throw new Error('Finduit credentials are not configured')
    }

    if (FINDUIT_BEARER_TOKEN) {
      return FINDUIT_BEARER_TOKEN
    }

    const nowEpoch = Math.floor(Date.now() / 1000)
    if (finduitAuthCache.token && finduitAuthCache.expiresAtEpoch > nowEpoch + 60) {
      return finduitAuthCache.token
    }

    const payload = await callFinduitApi({
      endpointPath: FINDUIT_AUTH_PATH,
      method: 'POST',
      body: {
        fiuID: FINDUIT_FIU_ID,
        redirection_key: FINDUIT_REDIRECTION_KEY,
        userId: FINDUIT_USER_ID
      }
    })

    const token = extractFinduitToken(payload)
    if (!token) {
      throw new Error('Finduit authentication did not return a bearer token')
    }

    const exp = decodeJwtExpiryEpoch(token)
    finduitAuthCache = {
      token,
      expiresAtEpoch: exp || (Math.floor(Date.now() / 1000) + 900)
    }
    return token
  }

  function isFinduitProviderActive() {
    return AA_PROVIDER === 'finduit'
  }

  function extractMoneyoneRedirectUrl(payload = {}) {
    const candidates = [
      payload?.data?.webRedirectionUrl,
      payload?.data?.redirectUrl,
      payload?.data?.url,
      payload?.webRedirectionUrl,
      payload?.redirectUrl,
      payload?.url
    ]
    return candidates.map((value) => String(value || '').trim()).find(Boolean) || null
  }

  function addMonthsPreservingIso(date, monthsToAdd) {
    const value = new Date(date)
    if (Number.isNaN(value.getTime())) return null
    value.setUTCMonth(value.getUTCMonth() + Math.max(0, Number(monthsToAdd || 0)))
    return value
  }

  // Consent validity runs forward from now; the statement (data range) runs backwards from now.
  function buildDefaultFinduitConsentWindow(months = 12) {
    const start = new Date()
    const end = addMonthsPreservingIso(start, months)
    const dataFrom = addMonthsPreservingIso(start, -months)
    return {
      consentStartDate: start.toISOString(),
      consentEndDate: end ? end.toISOString() : null,
      dataRangeFrom: dataFrom ? dataFrom.toISOString() : null,
      dataRangeTo: start.toISOString()
    }
  }

  return {
    extractProviderErrorMessage,
    findNestedFirstValue,
    collectNestedMatches,
    decodeJwtExpiryEpoch,
    parseJsonOrText,
    createRequestTrackingId,
    callMoneyoneApi,
    callFinduitApi,
    callHubbleApi,
    extractFinduitRedirectUrl,
    extractFinduitSessionId,
    extractFinduitConsentId,
    extractFinduitStatus,
    extractFinduitFiItems,
    authenticateFinduit,
    isFinduitProviderActive,
    extractMoneyoneRedirectUrl,
    buildDefaultFinduitConsentWindow
  }
}

module.exports = {
  createProviderClientService
}
