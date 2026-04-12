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

function createAdminAccessTokenService({
  secret,
  expiresInSeconds = 8 * 60 * 60
} = {}) {
  const normalizedSecret = String(secret || '').trim()

  function issueToken({ admin }) {
    if (!normalizedSecret) {
      throw new Error('Admin access token secret is not configured')
    }

    const adminId = Number(admin?.id)
    const username = String(admin?.username || '').trim()
    if (!Number.isInteger(adminId) || adminId <= 0 || !username) {
      throw new Error('Admin identity is required to issue access token')
    }

    const nowSeconds = Math.floor(Date.now() / 1000)
    const payload = {
      sub: String(adminId),
      username,
      role: String(admin?.role || 'VIEW_ONLY').trim(),
      permissions: admin?.permissions ?? null,
      sessionVersion: Number(admin?.sessionVersion || 1),
      iat: nowSeconds,
      exp: nowSeconds + Math.max(60, Number(expiresInSeconds || 0))
    }
    const encodedHeader = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'AAT' }))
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
      return { valid: false, code: 'TOKEN_SECRET_MISSING', message: 'Admin access token secret is not configured' }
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

    if (String(header.alg || '').trim().toUpperCase() !== 'HS256' || String(header.typ || '').trim().toUpperCase() !== 'AAT') {
      return { valid: false, code: 'TOKEN_ALG_UNSUPPORTED', message: 'Unsupported access token type' }
    }

    const nowSeconds = Math.floor(Date.now() / 1000)
    if (!Number.isFinite(Number(payload.exp)) || Number(payload.exp) <= nowSeconds) {
      return { valid: false, code: 'TOKEN_EXPIRED', message: 'Access token has expired' }
    }

    const adminId = Number(payload.sub)
    if (!Number.isInteger(adminId) || adminId <= 0) {
      return { valid: false, code: 'TOKEN_ADMIN_ID_MISSING', message: 'Access token admin id is missing' }
    }

    const username = String(payload.username || '').trim()
    if (!username) {
      return { valid: false, code: 'TOKEN_USERNAME_MISSING', message: 'Access token username is missing' }
    }

    return {
      valid: true,
      payload: {
        adminId,
        username,
        role: String(payload.role || 'VIEW_ONLY').trim() || 'VIEW_ONLY',
        permissions: payload.permissions ?? null,
        sessionVersion: Number(payload.sessionVersion || 1),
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
  createAdminAccessTokenService
}
