/**
 * Rate limit service.
 *
 * Purpose:
 * - keep global and route-group API rate limiting out of `server.js`
 * - manage OTP/auth lock windows and request counters in one place
 * - persist admin-editable rate-limit settings in the admin database
 *
 * Design notes:
 * - DB and client-IP lookup are injected to avoid tight coupling
 * - in-memory counters remain process-local exactly as before
 * - the exported instance can be shared with routes and bootstrap code
 */

function createRateLimitService({ db, adminDbName = 'admin', getClientIp, env = process.env, logger = console } = {}) {
  const RATE_LIMIT_SETTINGS_CACHE_TTL_MS = Math.max(5 * 1000, Number(env.RATE_LIMIT_SETTINGS_CACHE_TTL_MS || 15 * 1000))
  const DEFAULT_RATE_LIMIT_CONFIG = {
    globalApiRateLimitWindowMs: Math.max(30 * 1000, Number(env.RATE_LIMIT_WINDOW_MS || 30 * 1000)),
    globalApiRateLimitMax: Math.max(300, Number(env.API_RATE_LIMIT_MAX || 600)),
    authApiRateLimitWindowMs: Math.max(30 * 1000, Number(env.RATE_LIMIT_WINDOW_MS || 30 * 1000)),
    authApiRateLimitMax: Math.max(20, Number(env.AUTH_RATE_LIMIT_MAX || 60)),
    otpApiRateLimitWindowMs: Math.max(30 * 1000, Number(env.RATE_LIMIT_WINDOW_MS || 30 * 1000)),
    otpApiRateLimitMax: Math.max(30, Number(env.OTP_RATE_LIMIT_MAX || 80)),
    verificationApiRateLimitWindowMs: Math.max(30 * 1000, Number(env.RATE_LIMIT_WINDOW_MS || 30 * 1000)),
    verificationApiRateLimitMax: Math.max(20, Number(env.VERIFICATION_RATE_LIMIT_MAX || 80)),
    journeyApiRateLimitWindowMs: Math.max(30 * 1000, Number(env.RATE_LIMIT_WINDOW_MS || 30 * 1000)),
    journeyApiRateLimitMax: Math.max(20, Number(env.JOURNEY_RATE_LIMIT_MAX || 80)),
    smsOtpRequestWindowMs: Math.max(30 * 1000, Number(env.OTP_RATE_WINDOW_MS || 30 * 1000)),
    smsOtpRequestMax: 5,
    emailOtpRequestWindowMs: Math.max(30 * 1000, Number(env.OTP_RATE_WINDOW_MS || 30 * 1000)),
    emailOtpRequestMax: 5,
    emailOtpVerifyWindowMs: Math.max(30 * 1000, Number(env.VERIFICATION_RATE_WINDOW_MS || 30 * 1000)),
    emailOtpVerifyMax: 12,
    loginAttemptWindowMs: Math.max(30 * 1000, Number(env.VERIFICATION_RATE_WINDOW_MS || 30 * 1000)),
    loginAttemptMax: 12,
    authLockWindowMs: Math.max(30 * 1000, Number(env.AUTH_LOCK_WINDOW_MS || 30 * 1000)),
    authLockMaxFailures: 5,
    otpExpiryMinutes: Math.max(1, Number(env.OTP_EXPIRY_MINUTES || 3))
  }

  const RATE_LIMIT_SETTING_DEFINITIONS = {
    globalApiRateLimitWindowMs: { category: 'global', valueType: 'number', min: 1000, description: 'Window for general /api rate limiting in milliseconds' },
    globalApiRateLimitMax: { category: 'global', valueType: 'number', min: 1, description: 'Maximum general /api requests allowed per window' },
    authApiRateLimitWindowMs: { category: 'auth', valueType: 'number', min: 1000, description: 'Window for /api/signup and /api/login route-group limiting in milliseconds' },
    authApiRateLimitMax: { category: 'auth', valueType: 'number', min: 1, description: 'Maximum auth route-group requests allowed per window' },
    otpApiRateLimitWindowMs: { category: 'otp', valueType: 'number', min: 1000, description: 'Window for OTP route-group limiting in milliseconds' },
    otpApiRateLimitMax: { category: 'otp', valueType: 'number', min: 1, description: 'Maximum OTP route-group requests allowed per window' },
    verificationApiRateLimitWindowMs: { category: 'verification', valueType: 'number', min: 1000, description: 'Window for verification route-group limiting in milliseconds' },
    verificationApiRateLimitMax: { category: 'verification', valueType: 'number', min: 1, description: 'Maximum verification route-group requests allowed per window' },
    journeyApiRateLimitWindowMs: { category: 'journey', valueType: 'number', min: 1000, description: 'Window for Digilocker/eSign journey route-group limiting in milliseconds' },
    journeyApiRateLimitMax: { category: 'journey', valueType: 'number', min: 1, description: 'Maximum journey route-group requests allowed per window' },
    smsOtpRequestWindowMs: { category: 'otp', valueType: 'number', min: 1000, description: 'Window for send OTP retries in milliseconds' },
    smsOtpRequestMax: { category: 'otp', valueType: 'number', min: 1, description: 'Maximum SMS OTP sends allowed in the send OTP window' },
    emailOtpRequestWindowMs: { category: 'otp', valueType: 'number', min: 1000, description: 'Window for email OTP retries in milliseconds' },
    emailOtpRequestMax: { category: 'otp', valueType: 'number', min: 1, description: 'Maximum email OTP sends allowed in the send window' },
    emailOtpVerifyWindowMs: { category: 'otp', valueType: 'number', min: 1000, description: 'Window for email OTP verification attempts in milliseconds' },
    emailOtpVerifyMax: { category: 'otp', valueType: 'number', min: 1, description: 'Maximum email OTP verification attempts allowed per window' },
    loginAttemptWindowMs: { category: 'auth', valueType: 'number', min: 1000, description: 'Window for login OTP verification attempts in milliseconds' },
    loginAttemptMax: { category: 'auth', valueType: 'number', min: 1, description: 'Maximum OTP login verification attempts allowed per window' },
    authLockWindowMs: { category: 'auth', valueType: 'number', min: 1000, description: 'Temporary lock duration after repeated failed auth or OTP verification attempts in milliseconds' },
    authLockMaxFailures: { category: 'auth', valueType: 'number', min: 1, description: 'Number of failed attempts before temporary auth lock is applied' },
    otpExpiryMinutes: { category: 'otp', valueType: 'number', min: 1, description: 'OTP validity duration in minutes for SMS and email OTPs' }
  }

  const requestCounters = new Map()
  const authFailures = new Map()
  const rateLimitSettingsCache = {
    config: { ...DEFAULT_RATE_LIMIT_CONFIG },
    loadedAt: 0,
    loading: null,
    failureCount: 0,
    retryAfterAt: 0
  }

  const captureRawBody = (req, _res, buf) => {
    if (buf?.length) req.rawBody = buf.toString('utf8')
  }

  const getRateLimitIdentity = (req) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {}
    const query = req.query && typeof req.query === 'object' ? req.query : {}

    const identityCandidates = [
      body.mobile,
      body.mobileNumber,
      body.beneficiaryMobile,
      body.email,
      body.userId,
      body.internalId,
      body.consentHandle,
      body.consentId,
      body.sessionId,
      query.mobile,
      query.email,
      query.userId,
      query.consentHandle
    ]
      .map((value) => String(value || '').trim().toLowerCase())
      .filter(Boolean)

    if (identityCandidates.length) return identityCandidates[0]

    const fallbackIp = typeof getClientIp === 'function'
      ? getClientIp(req)
      : req?.ip || req?.socket?.remoteAddress || req?.headers?.['x-forwarded-for'] || 'unknown'

    return String(fallbackIp || 'unknown').trim().toLowerCase()
  }

  const getRateLimitKey = (req) => {
    const routeKey = String(req.baseUrl || req.path || req.originalUrl || 'unknown').split('?')[0]
    return `${req.method}:${routeKey}:${getRateLimitIdentity(req)}`
  }

  function hitRateLimit(key, maxRequests, windowMs) {
    const now = Date.now()
    const state = requestCounters.get(key)
    if (!state || state.windowStart + windowMs <= now) {
      requestCounters.set(key, { count: 1, windowStart: now })
      return { blocked: false, retryAfterSec: 0 }
    }
    state.count += 1
    if (state.count > maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((state.windowStart + windowMs - now) / 1000))
      return { blocked: true, retryAfterSec }
    }
    return { blocked: false, retryAfterSec: 0 }
  }

  function getLockState(key) {
    const now = Date.now()
    const state = authFailures.get(key)
    if (!state) return { locked: false, retryAfterSec: 0 }
    if (!state.lockedUntil || state.lockedUntil <= now) return { locked: false, retryAfterSec: 0 }
    return { locked: true, retryAfterSec: Math.max(1, Math.ceil((state.lockedUntil - now) / 1000)) }
  }

  function noteAuthFailure(key, maxFailures, lockMs) {
    const now = Date.now()
    const state = authFailures.get(key) || { count: 0, firstFailureAt: now, lockedUntil: 0 }
    if (state.firstFailureAt + lockMs <= now) {
      state.count = 0
      state.firstFailureAt = now
      state.lockedUntil = 0
    }
    state.count += 1
    if (state.count >= maxFailures) {
      state.lockedUntil = now + lockMs
      state.count = 0
      state.firstFailureAt = now
    }
    authFailures.set(key, state)
  }

  function clearAuthFailures(key) {
    authFailures.delete(key)
  }

  function normalizeRateLimitSettingValue(settingKey, rawValue) {
    const definition = RATE_LIMIT_SETTING_DEFINITIONS[settingKey]
    if (!definition) {
      throw new Error(`Unsupported rate limit setting: ${settingKey}`)
    }
    const parsed = Number(rawValue)
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid numeric value for ${settingKey}`)
    }
    if (typeof definition.min === 'number' && parsed < definition.min) {
      throw new Error(`${settingKey} must be at least ${definition.min}`)
    }
    return String(Math.round(parsed))
  }

  async function ensureRateLimitSettingsTable() {
    await db.executeOnDatabase(adminDbName, `
      CREATE TABLE IF NOT EXISTS rate_limit_settings (
        setting_key VARCHAR(100) PRIMARY KEY,
        setting_value VARCHAR(255) NOT NULL,
        value_type ENUM('number') NOT NULL DEFAULT 'number',
        category VARCHAR(100) NULL,
        description VARCHAR(500) NULL,
        updated_by VARCHAR(100) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `)

    for (const [settingKey, definition] of Object.entries(RATE_LIMIT_SETTING_DEFINITIONS)) {
      await db.executeOnDatabase(
        adminDbName,
        `INSERT INTO rate_limit_settings (setting_key, setting_value, value_type, category, description, updated_by)
         VALUES (?, ?, 'number', ?, ?, 'system_seed')
         ON DUPLICATE KEY UPDATE
            value_type = VALUES(value_type),
            category = VALUES(category),
            description = VALUES(description)`,
        [settingKey, String(DEFAULT_RATE_LIMIT_CONFIG[settingKey]), definition.category, definition.description]
      )
    }
  }

  async function loadRateLimitConfigFromDb() {
    const rows = await db.queryOnDatabase(
      adminDbName,
      `SELECT setting_key, setting_value
       FROM rate_limit_settings
       WHERE setting_key IN (?)`,
      [Object.keys(RATE_LIMIT_SETTING_DEFINITIONS)]
    )

    const config = { ...DEFAULT_RATE_LIMIT_CONFIG }
    for (const row of rows) {
      const key = String(row.setting_key || '').trim()
      if (!Object.prototype.hasOwnProperty.call(DEFAULT_RATE_LIMIT_CONFIG, key)) continue
      const parsed = Number(row.setting_value)
      if (Number.isFinite(parsed)) {
        config[key] = parsed
      }
    }
    return config
  }

  async function refreshRateLimitSettingsCache(force = false) {
    const now = Date.now()
    if (!force && rateLimitSettingsCache.loadedAt && (now - rateLimitSettingsCache.loadedAt) < RATE_LIMIT_SETTINGS_CACHE_TTL_MS) {
      return rateLimitSettingsCache.config
    }
    if (!force && rateLimitSettingsCache.retryAfterAt && now < rateLimitSettingsCache.retryAfterAt) {
      return rateLimitSettingsCache.config
    }
    if (rateLimitSettingsCache.loading) {
      return rateLimitSettingsCache.loading
    }
    rateLimitSettingsCache.loading = (async () => {
      try {
        const config = await loadRateLimitConfigFromDb()
        rateLimitSettingsCache.config = config
        rateLimitSettingsCache.loadedAt = Date.now()
        rateLimitSettingsCache.failureCount = 0
        rateLimitSettingsCache.retryAfterAt = 0
        return config
      } catch (error) {
        logger.error('Rate limit settings load failed:', error.message)
        rateLimitSettingsCache.failureCount = Math.min(rateLimitSettingsCache.failureCount + 1, 6)
        const retryDelayMs = Math.min(5 * 60 * 1000, 30 * 1000 * (2 ** Math.max(0, rateLimitSettingsCache.failureCount - 1)));
        rateLimitSettingsCache.retryAfterAt = Date.now() + retryDelayMs
        return rateLimitSettingsCache.config
      } finally {
        rateLimitSettingsCache.loading = null
      }
    })()
    return rateLimitSettingsCache.loading
  }

  function getRateLimitConfigSnapshot() {
    const now = Date.now()
    if (!rateLimitSettingsCache.loadedAt || (now - rateLimitSettingsCache.loadedAt) >= RATE_LIMIT_SETTINGS_CACHE_TTL_MS) {
      refreshRateLimitSettingsCache().catch(() => {})
    }
    return rateLimitSettingsCache.config || DEFAULT_RATE_LIMIT_CONFIG
  }

  function getConfiguredRateLimitNumber(settingKey) {
    const config = getRateLimitConfigSnapshot()
    const definition = RATE_LIMIT_SETTING_DEFINITIONS[settingKey]
    const fallback = DEFAULT_RATE_LIMIT_CONFIG[settingKey]
    const parsed = Number(config[settingKey])
    if (!Number.isFinite(parsed)) return fallback
    if (typeof definition?.min === 'number' && parsed < definition.min) return definition.min
    return Math.round(parsed)
  }

  const createRateLimiter = (maxKey, windowKey, message) => (req, res, next) => {
    const max = getConfiguredRateLimitNumber(maxKey)
    const windowMs = getConfiguredRateLimitNumber(windowKey)
    const rateKey = `middleware:${maxKey}:${getRateLimitKey(req)}`
    const rateState = hitRateLimit(rateKey, max, windowMs)
    if (!rateState.blocked) {
      return next()
    }
    res.setHeader('Retry-After', String(rateState.retryAfterSec))
    return res.status(429).json({
      success: false,
      message: `${message} Retry in ${rateState.retryAfterSec}s.`
    })
  }

  function attachRateLimitMiddleware(app) {
    const apiLimiter = createRateLimiter('globalApiRateLimitMax', 'globalApiRateLimitWindowMs', 'Too many requests.')

    const applyLimiterToPaths = (paths, maxKey, windowKey, message) => {
      paths.forEach((routePath) => {
        app.use(routePath, createRateLimiter(maxKey, windowKey, message))
      })
    }

    app.use('/api', apiLimiter)
    applyLimiterToPaths([
      '/api/signup',
      '/api/login'
    ], 'authApiRateLimitMax', 'authApiRateLimitWindowMs', 'Too many login attempts. Please wait and retry.')

    applyLimiterToPaths([
      '/api/send-otp',
      '/api/verify-otp',
      '/api/send-email-otp',
      '/api/verify-email-otp'
    ], 'otpApiRateLimitMax', 'otpApiRateLimitWindowMs', 'Too many OTP attempts. Please wait and retry.')

    applyLimiterToPaths([
      '/api/verify-pan',
      '/api/check-eligibility',
      '/api/verify-bank-account',
      '/api/penny-drop'
    ], 'verificationApiRateLimitMax', 'verificationApiRateLimitWindowMs', 'Too many verification attempts. Please wait and retry.')

    applyLimiterToPaths([
      '/api/digilocker/create-url',
      '/api/digilocker/eaadhaar',
      '/api/esign',
      '/api/esign/certificate'
    ], 'journeyApiRateLimitMax', 'journeyApiRateLimitWindowMs', 'Too many journey attempts. Please wait and retry.')
  }

  return {
    DEFAULT_RATE_LIMIT_CONFIG,
    RATE_LIMIT_SETTING_DEFINITIONS,
    captureRawBody,
    hitRateLimit,
    getLockState,
    noteAuthFailure,
    clearAuthFailures,
    normalizeRateLimitSettingValue,
    ensureRateLimitSettingsTable,
    refreshRateLimitSettingsCache,
    getConfiguredRateLimitNumber,
    attachRateLimitMiddleware
  }
}

module.exports = {
  createRateLimitService
}
