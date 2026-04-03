const crypto = require('crypto')

function base64UrlEncode(value) {
  return Buffer.from(value)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
}

function base64UrlDecode(value) {
  const normalized = String(value || '')
    .replace(/-/g, '+')
    .replace(/_/g, '/')
  const padded = normalized + '='.repeat((4 - (normalized.length % 4 || 4)) % 4)
  return Buffer.from(padded, 'base64').toString('utf8')
}

function safeJsonParse(value) {
  try {
    return JSON.parse(value)
  } catch (_error) {
    return null
  }
}

function signToken(secret, input) {
  return crypto.createHmac('sha256', secret).update(input).digest('base64url')
}

function extractBearerToken(headerValue) {
  const value = String(headerValue || '').trim()
  if (!value) return ''
  const match = value.match(/^Bearer\s+(.+)$/i)
  return match ? String(match[1] || '').trim() : ''
}

function createUserAccessTokenService({
  secret,
  expiresInSeconds = 12 * 60 * 60
} = {}) {
  const normalizedSecret = String(secret || '').trim()

  function issueToken({ mobile }) {
    if (!normalizedSecret) {
      throw new Error('User access token secret is not configured')
    }

    const normalizedMobile = String(mobile || '').trim()
    if (!normalizedMobile) {
      throw new Error('Mobile is required to issue user access token')
    }

    const nowSeconds = Math.floor(Date.now() / 1000)
    const payload = {
      mobile: normalizedMobile,
      iat: nowSeconds,
      exp: nowSeconds + Math.max(60, Number(expiresInSeconds || 0))
    }
    const encodedHeader = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'UAT' }))
    const encodedPayload = base64UrlEncode(JSON.stringify(payload))
    const signingInput = `${encodedHeader}.${encodedPayload}`
    const signature = signToken(normalizedSecret, signingInput)
    return {
      token: `${signingInput}.${signature}`,
      expiresAt: new Date(payload.exp * 1000).toISOString(),
      expiresInSeconds: payload.exp - payload.iat,
      payload
    }
  }

  function verifyToken(token) {
    if (!normalizedSecret) {
      return { valid: false, code: 'TOKEN_SECRET_MISSING', message: 'User access token secret is not configured' }
    }

    const parts = String(token || '').trim().split('.')
    if (parts.length !== 3) {
      return { valid: false, code: 'TOKEN_FORMAT_INVALID', message: 'Invalid access token format' }
    }

    const [encodedHeader, encodedPayload, providedSignature] = parts
    const signingInput = `${encodedHeader}.${encodedPayload}`
    const expectedSignature = signToken(normalizedSecret, signingInput)

    const providedBuffer = Buffer.from(providedSignature)
    const expectedBuffer = Buffer.from(expectedSignature)
    if (
      providedBuffer.length !== expectedBuffer.length
      || !crypto.timingSafeEqual(providedBuffer, expectedBuffer)
    ) {
      return { valid: false, code: 'TOKEN_SIGNATURE_INVALID', message: 'Invalid access token signature' }
    }

    const header = safeJsonParse(base64UrlDecode(encodedHeader))
    const payload = safeJsonParse(base64UrlDecode(encodedPayload))
    if (!header || !payload) {
      return { valid: false, code: 'TOKEN_PAYLOAD_INVALID', message: 'Invalid access token payload' }
    }

    if (String(header.alg || '').trim().toUpperCase() !== 'HS256') {
      return { valid: false, code: 'TOKEN_ALG_UNSUPPORTED', message: 'Unsupported access token algorithm' }
    }

    const nowSeconds = Math.floor(Date.now() / 1000)
    if (!Number.isFinite(Number(payload.exp)) || Number(payload.exp) <= nowSeconds) {
      return { valid: false, code: 'TOKEN_EXPIRED', message: 'Access token has expired' }
    }

    if (!String(payload.mobile || '').trim()) {
      return { valid: false, code: 'TOKEN_MOBILE_MISSING', message: 'Access token mobile is missing' }
    }

    return {
      valid: true,
      payload: {
        mobile: String(payload.mobile).trim(),
        iat: Number(payload.iat || 0),
        exp: Number(payload.exp || 0)
      }
    }
  }

  return {
    issueToken,
    verifyToken,
    extractBearerToken
  }
}

module.exports = {
  createUserAccessTokenService
}
