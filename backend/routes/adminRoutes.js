const crypto = require('crypto')
const { createLoanLedgerService } = require('../services/loanLedgerService')

/**
 * Admin and kiosk operations routes.
 *
 * Purpose:
 * - serve admin dashboard, reporting, audit, and configuration endpoints
 * - keep kiosk heartbeat and setup operations grouped with admin tooling
 */

function parseJsonSafely(value, fallback = null) {
  if (value == null) return fallback
  if (typeof value === 'object') return value
  try {
    return JSON.parse(value)
  } catch (_error) {
    return fallback
  }
}

function normalizeBrePassMode(value) {
  const normalized = String(value || '').trim().toUpperCase()
  if (['FULL_APPROVE', 'FEATURE_OVERRIDE_ONLY', 'DECLINE_OVERRIDE'].includes(normalized)) return normalized
  return 'FULL_APPROVE'
}

function normalizeOptionalInteger(value) {
  if (value === '' || value == null) return null
  const parsed = Number(value)
  return Number.isInteger(parsed) ? parsed : null
}

function normalizeScopeValue(value) {
  if (value == null || value === '') return null
  if (Array.isArray(value)) {
    const normalized = value.map((item) => String(item || '').trim()).filter(Boolean)
    return normalized.length ? normalized.join(',') : null
  }
  const normalized = String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  return normalized.length ? normalized.join(',') : null
}

function normalizePanNumber(value) {
  const normalized = String(value || '').trim().toUpperCase()
  return normalized || null
}

function normalizeMobileNumber(value) {
  const normalized = String(value || '').trim()
  return normalized || null
}

function parseRepaymentDate(value) {
  const text = String(value || '').trim()
  if (!text) return null
  const [day, month, year] = text.split(/[/-]/).map((item) => Number(item))
  if (day && month && year) {
    const parsed = new Date(year, month - 1, day)
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }
  const direct = new Date(text)
  if (!Number.isNaN(direct.getTime())) return direct
  return null
}

const ADMIN_PASSWORD_HASH_PREFIX = 'pbkdf2_sha256'
const ADMIN_PASSWORD_HASH_ITERATIONS = 210000
const ADMIN_PASSWORD_HASH_KEYLEN = 32

function hashAdminPassword(password) {
  const normalizedPassword = String(password || '')
  const salt = crypto.randomBytes(16).toString('base64url')
  const derived = crypto.pbkdf2Sync(
    normalizedPassword,
    salt,
    ADMIN_PASSWORD_HASH_ITERATIONS,
    ADMIN_PASSWORD_HASH_KEYLEN,
    'sha256'
  ).toString('base64url')
  return `${ADMIN_PASSWORD_HASH_PREFIX}$${ADMIN_PASSWORD_HASH_ITERATIONS}$${salt}$${derived}`
}

function verifyAdminPassword(storedPassword, candidatePassword) {
  const stored = String(storedPassword || '')
  const candidate = String(candidatePassword || '')
  const parts = stored.split('$')

  if (parts.length === 4 && parts[0] === ADMIN_PASSWORD_HASH_PREFIX) {
    const iterations = Number(parts[1])
    const salt = parts[2]
    const expectedHash = parts[3]
    if (!Number.isFinite(iterations) || !salt || !expectedHash) {
      return { valid: false, isLegacy: false }
    }

    const candidateHash = crypto.pbkdf2Sync(
      candidate,
      salt,
      iterations,
      ADMIN_PASSWORD_HASH_KEYLEN,
      'sha256'
    ).toString('base64url')
    const candidateBuffer = Buffer.from(candidateHash)
    const expectedBuffer = Buffer.from(expectedHash)
    return {
      valid: candidateBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(candidateBuffer, expectedBuffer),
      isLegacy: false
    }
  }

  return {
    valid: stored === candidate,
    isLegacy: true
  }
}

function normalizeBrePassPayload(rawPayload = {}) {
  const featureOverrides = rawPayload.feature_overrides && typeof rawPayload.feature_overrides === 'object'
    ? rawPayload.feature_overrides
    : (rawPayload.metadata?.featureOverrides && typeof rawPayload.metadata.featureOverrides === 'object'
      ? rawPayload.metadata.featureOverrides
      : {})

  const decisionOverrides = rawPayload.decision_overrides && typeof rawPayload.decision_overrides === 'object'
    ? rawPayload.decision_overrides
    : (rawPayload.decision_override_payload && typeof rawPayload.decision_override_payload === 'object'
      ? rawPayload.decision_override_payload
      : null)

  const conditions = rawPayload.conditions && typeof rawPayload.conditions === 'object'
    ? rawPayload.conditions
    : (rawPayload.conditions_json && typeof rawPayload.conditions_json === 'object'
      ? rawPayload.conditions_json
      : null)

  const normalized = {
    user_id: normalizeOptionalInteger(rawPayload.user_id),
    mobile_number: normalizeMobileNumber(rawPayload.mobile_number),
    pan_number: normalizePanNumber(rawPayload.pan_number),
    pass_mode: normalizeBrePassMode(rawPayload.pass_mode),
    priority: Number.isFinite(Number(rawPayload.priority)) ? Number(rawPayload.priority) : 0,
    rule_scope: normalizeScopeValue(rawPayload.rule_scope),
    engine_scope: normalizeScopeValue(rawPayload.engine_scope),
    valid_from: rawPayload.valid_from ? String(rawPayload.valid_from).trim() : null,
    expires_at: rawPayload.expires_at ? String(rawPayload.expires_at).trim() : null,
    max_usage_count: normalizeOptionalInteger(rawPayload.max_usage_count),
    is_active: rawPayload.is_active == null ? true : Boolean(rawPayload.is_active),
    remarks: String(rawPayload.remarks || '').trim() || null,
    created_by: String(rawPayload.created_by || rawPayload.performedBy || 'System').trim() || 'System',
    approved_by: String(rawPayload.approved_by || '').trim() || null,
    reference_id: String(rawPayload.reference_id || '').trim() || null,
    metadata: { featureOverrides },
    decision_override_payload: decisionOverrides,
    conditions_json: conditions
  }

  return normalized
}

function validateBrePassPayload(payload = {}, { isCreate = false } = {}) {
  if (!payload.user_id && !payload.mobile_number && !payload.pan_number) {
    return 'At least one of user_id, mobile_number, or pan_number is required'
  }
  if (payload.pass_mode === 'FEATURE_OVERRIDE_ONLY') {
    const hasFeatureOverrides = Object.keys(payload.metadata?.featureOverrides || {}).length > 0
    const hasDecisionOverrides = Boolean(payload.decision_override_payload && Object.keys(payload.decision_override_payload).length)
    if (!hasFeatureOverrides && !hasDecisionOverrides) {
      return 'FEATURE_OVERRIDE_ONLY requires feature_overrides or decision_overrides'
    }
  }
  if (payload.max_usage_count !== null && payload.max_usage_count <= 0) {
    return 'max_usage_count must be greater than 0 when provided'
  }
  if (isCreate && !payload.created_by) {
    return 'created_by or performedBy is required'
  }
  return null
}

function mapBrePassRow(row = {}) {
  const metadata = parseJsonSafely(row.metadata, {}) || {}
  const conditions = parseJsonSafely(row.conditions_json, null)
  const decisionOverrides = parseJsonSafely(row.decision_override_payload, null)
  const now = Date.now()
  const validFromTs = row.valid_from ? new Date(row.valid_from).getTime() : null
  const expiresAtTs = row.expires_at ? new Date(row.expires_at).getTime() : null
  const usedCount = Number(row.used_count || 0)
  const maxUsageCount = row.max_usage_count == null ? null : Number(row.max_usage_count)

  return {
    id: Number(row.id),
    user_id: row.user_id == null ? null : Number(row.user_id),
    mobile_number: row.mobile_number || null,
    pan_number: row.pan_number || null,
    pass_mode: normalizeBrePassMode(row.pass_mode),
    priority: Number(row.priority || 0),
    rule_scope: row.rule_scope ? String(row.rule_scope).split(',').map((item) => item.trim()).filter(Boolean) : [],
    engine_scope: row.engine_scope ? String(row.engine_scope).split(',').map((item) => item.trim()).filter(Boolean) : [],
    valid_from: row.valid_from || null,
    expires_at: row.expires_at || null,
    remarks: row.remarks || null,
    created_by: row.created_by || null,
    approved_by: row.approved_by || null,
    reference_id: row.reference_id || null,
    is_active: Boolean(row.is_active),
    max_usage_count: maxUsageCount,
    used_count: usedCount,
    last_used_at: row.last_used_at || null,
    metadata,
    feature_overrides: metadata.featureOverrides && typeof metadata.featureOverrides === 'object' ? metadata.featureOverrides : {},
    conditions_json: conditions,
    conditions,
    decision_override_payload: decisionOverrides,
    created_at: row.created_at || null,
    updated_at: row.updated_at || null,
    status: {
      is_expired: expiresAtTs != null && expiresAtTs < now,
      is_scheduled: validFromTs != null && validFromTs > now,
      usage_exhausted: maxUsageCount != null && usedCount >= maxUsageCount
    }
  }
}

function registerAdminRoutes(app, deps) {
  const {
    db,
    faceMatchService = null,
    processEnv,
    upsertPaymentTransaction,
    formatPayuAmount,
    verifyPayuResponseHash,
    createApprovalRequest,
    logAudit,
    validateApproval,
    getPaginationQuery,
    safeLikeValue,
    buildPagedResponse,
    toCsv,
    normalizeKioskIdInput,
    resolveKioskId,
    parseInteger,
    runtimeMetrics,
    buildSmsProviderConfig,
    dispatchSms,
    getBreRuleConfigFromDb,
    BRE_SETTING_DEFINITIONS,
    normalizeBreSettingValue,
    getRuntimeFeatureConfigFromDb,
    RUNTIME_FEATURE_SETTING_DEFINITIONS,
    normalizeRuntimeFeatureSettingValue,
    refreshRateLimitSettingsCache,
    RATE_LIMIT_SETTING_DEFINITIONS,
    normalizeRateLimitSettingValue,
    ADMIN_DB_NAME,
    hitRateLimit,
    getLockState,
    noteAuthFailure,
    clearAuthFailures,
    getConfiguredRateLimitNumber,
    issueAdminAccessToken,
    verifyAdminAccessToken,
    extractBearerToken,
    appendLoanLedgerEntry,
    resolveKioskLocationFromReadings,
    reverseGeocodeKioskLocation,
    KIOSK_COORDINATE_PRECISION,
    KIOSK_MAX_LOCATION_ACCURACY_M,
    KIOSK_LOCATION_ROLLING_WINDOW
  } = deps
  const loanLedgerService = createLoanLedgerService({
    db,
    defaultPenalInterestRate: 0.01,
    appendLoanLedgerEntry
  })

  const adminLoginMaxAttempts = Math.max(1, Number(getConfiguredRateLimitNumber?.('loginAttemptMax') || 12))
  const adminLoginWindowMs = Math.max(1000, Number(getConfiguredRateLimitNumber?.('loginAttemptWindowMs') || 5 * 60 * 1000))
  const adminLockMaxFailures = Math.max(1, Number(getConfiguredRateLimitNumber?.('authLockMaxFailures') || 5))
  const adminLockWindowMs = Math.max(1000, Number(getConfiguredRateLimitNumber?.('authLockWindowMs') || 15 * 60 * 1000))

  const normalizePaymentPayload = (body = {}) => {
    const rawPayload = body && typeof body.payload === 'object' && body.payload !== null
      ? body.payload
      : body

    return {
      loanId: String(rawPayload.loanId || rawPayload.udf1 || '').trim(),
      userId: rawPayload.userId ? Number(rawPayload.userId) : (rawPayload.udf2 ? Number(rawPayload.udf2) : null),
      mobileNumber: String(rawPayload.mobile || rawPayload.udf3 || rawPayload.mobileNumber || '').trim() || null,
      email: String(rawPayload.email || '').trim() || null,
      txnid: String(rawPayload.txnid || '').trim(),
      amount: rawPayload.amount ?? rawPayload.txnAmount ?? rawPayload.paymentAmount ?? 0,
      status: String(rawPayload.status || 'SUCCESS').trim().toUpperCase() || 'SUCCESS',
      providerReferenceId: String(rawPayload.mihpayid || rawPayload.providerReferenceId || '').trim() || null,
      firstname: String(rawPayload.firstname || rawPayload.customerName || '').trim() || null,
      productinfo: String(rawPayload.productinfo || rawPayload.productInfo || '').trim() || null,
      hash: String(rawPayload.hash || '').trim() || null,
      requestPayload: rawPayload,
      responsePayload: rawPayload
    }
  }

  const upsertPaymentAllocationsForSuccess = async (txnid) => loanLedgerService.rebuildPaymentAllocationsForTransaction(txnid)

  const refreshLoanOperationalState = async (loanId) => loanLedgerService.syncLoanOperationalState(loanId)

  const getAdminLoginRateKey = (req, username) => `admin-login:${String(username || 'unknown').trim().toLowerCase()}:${String(req.ip || req.socket?.remoteAddress || 'unknown').trim().toLowerCase()}`

  function requireAdminAuth(req, res, next) {
    const accessToken = extractBearerToken?.(req.headers.authorization)
    if (!accessToken) {
      return res.status(401).json({
        success: false,
        message: 'Missing bearer token'
      })
    }

    const verification = verifyAdminAccessToken?.(accessToken)
    if (!verification?.valid) {
      return res.status(401).json({
        success: false,
        message: verification?.message || 'Invalid bearer token',
        code: verification?.code || 'TOKEN_INVALID'
      })
    }

    req.adminAuth = verification.payload
    return next()
  }

  async function loadAdminByUsername(username) {
    const rows = await db.query(
      `SELECT id, username, role, permissions, is_active, expires_at, session_version, password_hash
       FROM admins
       WHERE username = ?
       LIMIT 1`,
      [username]
    )
    return rows[0] || null
  }

  async function ensureAdminTokenContext(req, res, next) {
    try {
      const accessToken = extractBearerToken?.(req.headers.authorization)
      if (!accessToken) {
        return res.status(401).json({ success: false, message: 'Missing bearer token' })
      }

      const verification = verifyAdminAccessToken?.(accessToken)
      if (!verification?.valid) {
        return res.status(401).json({
          success: false,
          message: verification?.message || 'Invalid bearer token',
          code: verification?.code || 'TOKEN_INVALID'
        })
      }

      const adminRow = await db.query(
        `SELECT id, username, role, permissions, is_active, expires_at, session_version
         FROM admins
         WHERE id = ?
         LIMIT 1`,
        [verification.payload.adminId]
      )
      const admin = adminRow[0] || null
      if (!admin) {
        return res.status(401).json({ success: false, message: 'Admin session not found' })
      }
      if (admin.is_active === 0) {
        return res.status(403).json({ success: false, message: 'Your account is inactive. Please contact Super Admin.' })
      }
      if (admin.expires_at && new Date(admin.expires_at) < new Date()) {
        return res.status(403).json({ success: false, message: 'Your account has expired. Please contact Super Admin.' })
      }
      const currentSessionVersion = Number(admin.session_version || 1)
      if (Number(verification.payload.sessionVersion || 1) !== currentSessionVersion) {
        return res.status(401).json({ success: false, message: 'Admin session expired. Please sign in again.' })
      }
      req.adminAuth = {
        adminId: Number(admin.id),
        username: admin.username,
        role: admin.role || verification.payload.role || 'VIEW_ONLY',
        permissions: parseJsonSafely(admin.permissions, admin.permissions),
        sessionVersion: currentSessionVersion
      }
      return next()
    } catch (_error) {
      return res.status(500).json({ success: false, message: 'Unable to verify admin session' })
    }
  }

  app.post('/api/admin/login', async (req, res) => {
    const { username, password } = req.body
    const loginRateKey = getAdminLoginRateKey(req, username)
    const lockState = getLockState?.(loginRateKey)
    if (lockState?.locked) {
      return res.status(429).json({
        success: false,
        message: `Too many failed attempts. Retry in ${lockState.retryAfterSec}s.`
      })
    }

    const loginLimitState = hitRateLimit?.(loginRateKey, adminLoginMaxAttempts, adminLoginWindowMs)
    if (loginLimitState?.blocked) {
      return res.status(429).json({
        success: false,
        message: `Too many login attempts. Retry in ${loginLimitState.retryAfterSec}s.`
      })
    }

    try {
      const admin = await loadAdminByUsername(username)
      const passwordCheck = admin ? verifyAdminPassword(admin.password_hash, password) : { valid: false, isLegacy: false }

      if (admin && passwordCheck.valid) {
        if (admin.is_active === 0) {
          console.warn(`Admin Login Blocked: ${username} (Account Inactive)`)
          return res.status(403).json({ success: false, message: 'Your account is inactive. Please contact Super Admin.' })
        }

        if (admin.expires_at && new Date(admin.expires_at) < new Date()) {
          console.warn(`Admin Login Blocked: ${username} (Account Expired)`)
          return res.status(403).json({ success: false, message: 'Your account has expired. Please contact Super Admin.' })
        }

        let adminSessionVersion = Number(admin.session_version || 1)
        if (passwordCheck.isLegacy) {
          await db.execute(
            'UPDATE admins SET password_hash = ?, session_version = COALESCE(session_version, 1) + 1 WHERE id = ?',
            [hashAdminPassword(password), admin.id]
          )
          adminSessionVersion += 1
        }

        clearAuthFailures?.(loginRateKey)
        const session = issueAdminAccessToken?.({
          admin: {
            id: admin.id,
            username: admin.username,
            role: admin.role,
            permissions: parseJsonSafely(admin.permissions, admin.permissions),
            sessionVersion: adminSessionVersion
          }
        }) || null

        console.log(`Admin Login Success: ${username} (Role: ${admin.role})`)
        res.json({
          success: true,
          message: 'Credentials verified',
          mobile: admin.mobile_number,
          role: admin.role,
          username: admin.username,
          permissions: parseJsonSafely(admin.permissions, admin.permissions),
          sessionVersion: adminSessionVersion,
          token: session?.token || null,
          expiresAt: session?.expiresAt || null,
          expiresInSeconds: session?.expiresInSeconds || null
        })
      } else {
        console.warn(`Admin Login Invalid: ${username}`)
        noteAuthFailure?.(loginRateKey, adminLockMaxFailures, adminLockWindowMs)
        res.status(401).json({ success: false, message: 'Invalid credentials' })
      }
    } catch (err) {
      console.error('Admin Login DB Error:', err.message)
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.use('/api/admin', ensureAdminTokenContext)

  // Loans held at initiate because face match or DOB could not be confirmed. Disbursal stays
  // blocked until a reviewer clears them here.
  app.get('/api/admin/kyc-reviews', async (req, res) => {
    const status = String(req.query?.status || 'PENDING').trim().toUpperCase()
    if (!['PENDING', 'CLEARED', 'REJECTED'].includes(status)) {
      return res.status(400).json({ success: false, message: 'status must be PENDING, CLEARED or REJECTED' })
    }
    try {
      const rows = await db.query(
        `SELECT lj.loan_id, lj.user_id, lj.customer_name, lj.mobile_number, lj.pan_number, lj.date_of_birth,
                lj.aadhaar_request_id, lj.stage, lj.final_disbursement, lj.kyc_review_status, lj.kyc_review_reason,
                lj.kyc_reviewed_by, lj.kyc_reviewed_at, lj.created_at,
                (SELECT fm.similarity_score FROM face_match_logs fm
                  WHERE fm.aadhaar_request_id = lj.aadhaar_request_id ORDER BY fm.id DESC LIMIT 1) AS latest_face_similarity,
                (SELECT fm.match_status FROM face_match_logs fm
                  WHERE fm.aadhaar_request_id = lj.aadhaar_request_id ORDER BY fm.id DESC LIMIT 1) AS latest_face_status,
                (SELECT fm.selfie_image_url FROM face_match_logs fm
                  WHERE fm.aadhaar_request_id = lj.aadhaar_request_id ORDER BY fm.id DESC LIMIT 1) AS latest_selfie_url,
                (SELECT fm.aadhaar_image_url FROM face_match_logs fm
                  WHERE fm.aadhaar_request_id = lj.aadhaar_request_id ORDER BY fm.id DESC LIMIT 1) AS aadhaar_image_url
         FROM loan_journeys lj
         WHERE lj.kyc_review_status = ?
         ORDER BY lj.created_at DESC
         LIMIT 200`,
        [status]
      )
      return res.json({ success: true, reviews: rows })
    } catch (error) {
      console.error('KYC review list error:', error.message)
      return res.status(500).json({ success: false, message: 'Unable to load KYC reviews' })
    }
  })

  // Re-run the selfie-vs-Aadhaar comparison for every loan held as FACE_MATCH_NOT_CONFIRMED and
  // clear the ones that match (the scheduler does the same every few minutes; this is the
  // on-demand button). ?dryRun=1 reports what would change without writing.
  app.post('/api/admin/kyc-face-match/retry', async (req, res) => {
    if (!faceMatchService) return res.status(503).json({ success: false, message: 'Face match service is not available' })
    if (String(req.adminAuth?.role || '').toUpperCase() === 'VIEW_ONLY') {
      return res.status(403).json({ success: false, message: 'View-only admins cannot run KYC automation' })
    }
    const dryRun = ['1', 'true', 'yes'].includes(String(req.query?.dryRun || req.body?.dryRun || '').trim().toLowerCase())
    const limit = Math.min(200, Math.max(1, Number(req.body?.limit || req.query?.limit || 50) || 50))
    try {
      const summary = await faceMatchService.retryHeldLoans({ limit, dryRun })
      if (!dryRun && summary.cleared.length) {
        await logAudit(req, req.adminAuth?.username, null, 'KYC_FACE_MATCH_AUTO_CLEAR', { cleared: summary.cleared, mismatched: summary.mismatched }, null, null)
      }
      return res.json({ success: true, dryRun, ...summary })
    } catch (error) {
      console.error('KYC face match retry error:', error.message)
      return res.status(500).json({ success: false, message: 'Face match retry failed' })
    }
  })

  app.post('/api/admin/kyc-reviews/:loanId', async (req, res) => {
    const loanId = String(req.params.loanId || '').trim()
    const decision = String(req.body?.decision || '').trim().toUpperCase()
    const note = String(req.body?.note || '').trim().slice(0, 200)
    const reviewer = req.adminAuth?.username
    if (String(req.adminAuth?.role || '').toUpperCase() === 'VIEW_ONLY') {
      return res.status(403).json({ success: false, message: 'View-only admins cannot decide KYC reviews' })
    }
    if (!['CLEARED', 'REJECTED'].includes(decision)) {
      return res.status(400).json({ success: false, message: 'decision must be CLEARED or REJECTED' })
    }
    if (decision === 'REJECTED' && !note) {
      return res.status(400).json({ success: false, message: 'A note is required when rejecting' })
    }
    try {
      const rows = await db.query(
        'SELECT loan_id, kyc_review_status, kyc_review_reason FROM loan_journeys WHERE loan_id = ? LIMIT 1',
        [loanId]
      )
      const before = rows[0] || null
      if (!before) return res.status(404).json({ success: false, message: 'Loan not found' })
      if (String(before.kyc_review_status || '').toUpperCase() !== 'PENDING') {
        return res.status(409).json({ success: false, message: 'This loan is not awaiting KYC review' })
      }
      await db.execute(
        `UPDATE loan_journeys
         SET kyc_review_status = ?, kyc_reviewed_by = ?, kyc_reviewed_at = NOW()
         WHERE loan_id = ? AND kyc_review_status = 'PENDING'`,
        [decision, reviewer, loanId]
      )
      await logAudit(req, reviewer, null, `KYC_REVIEW_${decision}`, { loanId, note, reason: before.kyc_review_reason }, before, {
        loan_id: loanId,
        kyc_review_status: decision,
        kyc_reviewed_by: reviewer
      })
      return res.json({ success: true, loanId, kycReviewStatus: decision })
    } catch (error) {
      console.error('KYC review decision error:', error.message)
      return res.status(500).json({ success: false, message: 'Unable to save KYC review decision' })
    }
  })

  // Bank verification name mismatch reviews held for admin clearance.
  app.get('/api/admin/bank-reviews', async (req, res) => {
    const status = String(req.query?.status || 'PENDING').trim().toUpperCase()
    try {
      const where = status === 'ALL' ? '1=1' : 'b.match_status = ?'
      const params = status === 'ALL' ? [] : [status]
      const rows = await db.query(
        `SELECT b.id, b.user_id, b.mobile_number, b.pan_number, b.account_number, b.account_last4,
                b.ifsc_code, b.pan_holder_name, b.account_holder_name, b.match_status, b.review_reason,
                b.reviewed_by, b.reviewed_at, b.notes, b.created_at, b.updated_at,
                u.full_name AS user_full_name
         FROM bank_account_approvals b
         LEFT JOIN users u ON u.id = b.user_id
         WHERE ${where}
         ORDER BY b.created_at DESC
         LIMIT 200`,
        params
      )
      return res.json({ success: true, reviews: rows })
    } catch (error) {
      console.error('Bank review list error:', error.message)
      return res.status(500).json({ success: false, message: 'Unable to load bank reviews' })
    }
  })

  app.post('/api/admin/bank-reviews/:id/decision', async (req, res) => {
    const reviewId = Number(req.params.id)
    const decision = String(req.body?.decision || '').trim().toUpperCase()
    const note = String(req.body?.note || '').trim().slice(0, 500)
    const reviewer = req.adminAuth?.username || 'admin'
    if (String(req.adminAuth?.role || '').toUpperCase() === 'VIEW_ONLY') {
      return res.status(403).json({ success: false, message: 'View-only admins cannot decide bank reviews' })
    }
    if (!['APPROVED', 'REJECTED'].includes(decision)) {
      return res.status(400).json({ success: false, message: 'decision must be APPROVED or REJECTED' })
    }
    try {
      const rows = await db.query(
        'SELECT * FROM bank_account_approvals WHERE id = ? LIMIT 1',
        [reviewId]
      )
      const before = rows[0] || null
      if (!before) return res.status(404).json({ success: false, message: 'Bank review not found' })

      await db.execute(
        `UPDATE bank_account_approvals
         SET match_status = ?, reviewed_by = ?, reviewed_at = NOW(), notes = ?
         WHERE id = ?`,
        [decision, reviewer, note || before.notes, reviewId]
      )
      await logAudit(req, reviewer, null, `BANK_REVIEW_${decision}`, { reviewId, note, mobile: before.mobile_number, accountLast4: before.account_last4 }, before, {
        id: reviewId,
        match_status: decision,
        reviewed_by: reviewer
      })
      return res.json({ success: true, id: reviewId, matchStatus: decision })
    } catch (error) {
      console.error('Bank review decision error:', error.message)
      return res.status(500).json({ success: false, message: 'Unable to save bank review decision' })
    }
  })

  app.post('/api/admin/client/:id/approve-bank', async (req, res) => {
    const clientId = Number(req.params.id)
    const reviewer = req.adminAuth?.username || 'admin'
    const note = String(req.body?.note || 'Approved via CRM Client Details').trim()
    if (String(req.adminAuth?.role || '').toUpperCase() === 'VIEW_ONLY') {
      return res.status(403).json({ success: false, message: 'View-only admins cannot approve bank accounts' })
    }
    try {
      const users = await db.query('SELECT id, mobile_number FROM users WHERE id = ? LIMIT 1', [clientId])
      if (!users.length) return res.status(404).json({ success: false, message: 'Client not found' })
      const mobile = users[0].mobile_number
      await db.execute(
        `UPDATE bank_account_approvals
         SET match_status = 'APPROVED', reviewed_by = ?, reviewed_at = NOW(), notes = ?
         WHERE (user_id = ? OR mobile_number = ?) AND match_status = 'PENDING'`,
        [reviewer, note, clientId, mobile]
      )
      await logAudit(req, reviewer, null, 'CLIENT_BANK_APPROVE', { clientId, mobile, note }, null, { status: 'APPROVED' })
      return res.json({ success: true, message: 'Bank account approved successfully for client' })
    } catch (error) {
      return res.status(500).json({ success: false, message: error.message })
    }
  })

  const ensureIdentityApprovalsTable = async () => {
    try {
      await db.execute(`
        CREATE TABLE IF NOT EXISTS identity_approvals (
          id INT AUTO_INCREMENT PRIMARY KEY,
          user_id INT NULL,
          mobile_number VARCHAR(20) NULL,
          pan_number VARCHAR(20) NULL,
          pan_holder_name VARCHAR(255) NULL,
          aadhaar_name VARCHAR(255) NULL,
          match_status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
          review_reason VARCHAR(64) NULL DEFAULT 'NAME_MISMATCH',
          reviewed_by VARCHAR(128) NULL,
          reviewed_at DATETIME NULL,
          notes TEXT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_identity_approvals_user (user_id),
          INDEX idx_identity_approvals_mobile (mobile_number),
          INDEX idx_identity_approvals_status (match_status)
        )
      `)
    } catch (err) {
      console.warn('[identity_approvals] ensure table error:', err.message)
    }
  }
  ensureIdentityApprovalsTable().catch(() => {})

  app.post('/api/admin/client/:id/approve-identity', async (req, res) => {
    const clientId = Number(req.params.id)
    const reviewer = req.adminAuth?.username || 'admin'
    const note = String(req.body?.note || 'Approved PAN-Aadhaar name mismatch via CRM').trim()
    const decision = String(req.body?.decision || 'APPROVED').toUpperCase()
    if (String(req.adminAuth?.role || '').toUpperCase() === 'VIEW_ONLY') {
      return res.status(403).json({ success: false, message: 'View-only admins cannot approve identity mismatch' })
    }
    if (!['APPROVED', 'REJECTED'].includes(decision)) {
      return res.status(400).json({ success: false, message: 'Decision must be APPROVED or REJECTED' })
    }
    try {
      await ensureIdentityApprovalsTable()
      const users = await db.query('SELECT id, full_name, mobile_number, pan_number FROM users WHERE id = ? LIMIT 1', [clientId])
      if (!users.length) return res.status(404).json({ success: false, message: 'Client not found' })
      const mobile = users[0].mobile_number
      const normalizedMobile = String(mobile || '').replace(/\D/g, '').slice(-10)

      const panRows = await db.query(
        `SELECT fullname, pan FROM pan_details
         WHERE user_id = ? OR mobile_number = ? OR (RIGHT(REGEXP_REPLACE(mobile_number, '[^0-9]', ''), 10) = ?)
         ORDER BY id DESC LIMIT 1`,
        [clientId, mobile, normalizedMobile]
      )
      const aadhaarRows = await db.query(
        `SELECT name FROM e_aadhaar_verifications
         WHERE user_id = ? OR mobile_number = ? OR (RIGHT(REGEXP_REPLACE(mobile_number, '[^0-9]', ''), 10) = ?)
         ORDER BY id DESC LIMIT 1`,
        [clientId, mobile, normalizedMobile]
      )

      const panName = panRows[0]?.fullname || users[0].full_name || ''
      const panNumber = panRows[0]?.pan || users[0].pan_number || ''
      const aadhaarName = aadhaarRows[0]?.name || ''

      const existing = await db.query(
        `SELECT * FROM identity_approvals
         WHERE user_id = ? OR mobile_number = ? OR (RIGHT(REGEXP_REPLACE(mobile_number, '[^0-9]', ''), 10) = ?)
         ORDER BY id DESC LIMIT 1`,
        [clientId, mobile, normalizedMobile]
      )

      if (existing && existing.length > 0) {
        await db.execute(
          `UPDATE identity_approvals
           SET match_status = ?, reviewed_by = ?, reviewed_at = NOW(), notes = ?,
               pan_holder_name = COALESCE(NULLIF(?, ''), pan_holder_name),
               aadhaar_name = COALESCE(NULLIF(?, ''), aadhaar_name)
           WHERE id = ?`,
          [decision, reviewer, note, panName, aadhaarName, existing[0].id]
        )
      } else {
        await db.execute(
          `INSERT INTO identity_approvals
           (user_id, mobile_number, pan_number, pan_holder_name, aadhaar_name, match_status, review_reason, reviewed_by, reviewed_at, notes)
           VALUES (?, ?, ?, ?, ?, ?, 'NAME_MISMATCH', ?, NOW(), ?)`,
          [clientId, mobile, panNumber, panName, aadhaarName, decision, reviewer, note]
        )
      }

      const updatedRows = await db.query(
        `SELECT * FROM identity_approvals
         WHERE user_id = ? OR mobile_number = ? OR (RIGHT(REGEXP_REPLACE(mobile_number, '[^0-9]', ''), 10) = ?)
         ORDER BY id DESC`,
        [clientId, mobile, normalizedMobile]
      )

      await logAudit(req, reviewer, null, 'CLIENT_IDENTITY_APPROVE', { clientId, mobile, decision, note }, null, { status: decision })
      return res.json({
        success: true,
        message: `Identity ${decision.toLowerCase()} successfully for client`,
        identityApprovals: updatedRows
      })
    } catch (error) {
      console.error('[approve-identity] error:', error)
      return res.status(500).json({ success: false, message: error.message })
    }
  })

  app.get('/api/admin/client/:id/identity-approvals', async (req, res) => {
    const clientId = Number(req.params.id)
    try {
      await ensureIdentityApprovalsTable()
      const users = await db.query('SELECT mobile_number FROM users WHERE id = ? LIMIT 1', [clientId])
      const mobile = users[0]?.mobile_number || ''
      const normalizedMobile = String(mobile || '').replace(/\D/g, '').slice(-10)
      const rows = await db.query(
        `SELECT * FROM identity_approvals
         WHERE user_id = ? OR mobile_number = ? OR (RIGHT(REGEXP_REPLACE(mobile_number, '[^0-9]', ''), 10) = ?)
         ORDER BY id DESC`,
        [clientId, mobile, normalizedMobile]
      )
      return res.json({ success: true, identityApprovals: rows })
    } catch (error) {
      return res.status(500).json({ success: false, message: error.message })
    }
  })

  app.get('/api/identity-approval-status', async (req, res) => {
    const rawMobile = String(req.query?.mobile || '').trim()
    let userId = Number(req.query?.userId || 0)
    const normalizedMobile = String(rawMobile || '').replace(/\D/g, '').slice(-10)

    if (!normalizedMobile && (!userId || userId <= 0)) {
      return res.status(400).json({ success: false, message: 'mobile or userId is required' })
    }

    try {
      await ensureIdentityApprovalsTable()

      // Resolve user details if one is missing to maximize match reliability
      if ((!userId || userId <= 0) && normalizedMobile) {
        try {
          const userRows = await db.query(
            `SELECT id, mobile_number FROM users
             WHERE mobile_number = ? OR (RIGHT(REGEXP_REPLACE(mobile_number, '[^0-9]', ''), 10) = ?)
             LIMIT 1`,
            [rawMobile, normalizedMobile]
          )
          if (userRows.length > 0 && userRows[0]?.id) {
            userId = Number(userRows[0].id)
          }
        } catch (_uErr) {}
      }

      // Check if there is ANY approved record for this user / mobile
      const approvedRows = await db.query(
        `SELECT * FROM identity_approvals
         WHERE ((user_id = ? AND ? > 0)
            OR mobile_number = ?
            OR (RIGHT(REGEXP_REPLACE(mobile_number, '[^0-9]', ''), 10) = ? AND ? != ''))
           AND match_status = 'APPROVED'
         ORDER BY id DESC LIMIT 1`,
        [userId, userId, rawMobile, normalizedMobile, normalizedMobile]
      )

      if (approvedRows && approvedRows.length > 0) {
        return res.json({
          success: true,
          isApproved: true,
          approval: approvedRows[0]
        })
      }

      // If no approved record, fetch the latest record to report status (PENDING / REJECTED)
      const latestRows = await db.query(
        `SELECT * FROM identity_approvals
         WHERE (user_id = ? AND ? > 0)
            OR mobile_number = ?
            OR (RIGHT(REGEXP_REPLACE(mobile_number, '[^0-9]', ''), 10) = ? AND ? != '')
         ORDER BY id DESC LIMIT 1`,
        [userId, userId, rawMobile, normalizedMobile, normalizedMobile]
      )

      const latest = latestRows[0] || null
      return res.json({
        success: true,
        isApproved: false,
        approval: latest
      })
    } catch (error) {
      console.error('[identity-approval-status] error:', error)
      return res.status(500).json({ success: false, message: error.message })
    }
  })

  app.post('/api/admin/approval/request', async (req, res) => {
    const { action, targetAdminId, requestedBy, secondApprover } = req.body
    if (!action || !requestedBy || !secondApprover) {
      return res.status(400).json({ success: false, message: 'action, requestedBy, secondApprover are required' })
    }
    try {
      await createApprovalRequest({ action, targetAdminId, requestedBy, secondApprover })
      await logAudit(req, requestedBy, secondApprover, 'REQUEST_APPROVAL', { action, targetAdminId }, null, null)
      res.json({
        success: true,
        message: 'Approval OTP generated'
      })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/create', async (req, res) => {
    const { username, password, mobile, role, expires_at, performedBy } = req.body
    try {
      const sql = `INSERT INTO admins (username, password_hash, mobile_number, role, expires_at) VALUES (?, ?, ?, ?, ?)`
      const result = await db.execute(sql, [username, hashAdminPassword(password), mobile, role || 'VIEW_ONLY', expires_at || null])

      await logAudit(req, performedBy || 'System', username, 'CREATE_ADMIN', { role, mobile }, null, {
        id: result.insertId,
        username,
        role: role || 'VIEW_ONLY',
        mobile_number: mobile,
        expires_at: expires_at || null
      })

      res.json({ success: true, message: 'Admin created successfully' })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/update-profile', async (req, res) => {
    const { id, role, permissions, expires_at, performedBy, secondApprover, approvalCode } = req.body
    try {
      const check = await db.query('SELECT id, username, role, permissions, expires_at FROM admins WHERE id = ?', [id])
      if (!check[0]) return res.status(404).json({ success: false, message: 'Admin not found' })

      const requiresApproval = check[0].role !== 'SUPER_ADMIN' && role === 'SUPER_ADMIN'
      if (requiresApproval) {
        if (!secondApprover || !approvalCode) {
          return res.status(403).json({ success: false, message: 'Second approver OTP required for role escalation' })
        }
        const approved = await validateApproval({
          action: 'ROLE_ESCALATION',
          targetAdminId: id,
          secondApprover,
          otpCode: approvalCode
        })
        if (!approved) {
          return res.status(403).json({ success: false, message: 'Invalid or expired approval OTP' })
        }
      }

      await db.execute(
        'UPDATE admins SET role = ?, permissions = ?, expires_at = ?, session_version = COALESCE(session_version, 1) + 1 WHERE id = ?',
        [role, JSON.stringify(permissions), expires_at || null, id]
      )
      await logAudit(req, performedBy || 'System', check[0].username, 'UPDATE_PROFILE', { role, permissions, expires_at }, {
        role: check[0].role,
        permissions: check[0].permissions,
        expires_at: check[0].expires_at
      }, {
        role,
        permissions,
        expires_at: expires_at || null
      })
      res.json({ success: true, message: 'Profile saved successfully' })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/toggle-status', async (req, res) => {
    const { id, is_active, performedBy } = req.body
    try {
      const check = await db.query('SELECT username, is_active FROM admins WHERE id = ?', [id])
      if (!check[0]) return res.status(404).json({ success: false, message: 'Admin not found' })
      await db.execute('UPDATE admins SET is_active = ?, session_version = COALESCE(session_version, 1) + 1 WHERE id = ?', [is_active ? 1 : 0, id])
      await logAudit(req, performedBy || 'System', check[0]?.username, is_active ? 'ACTIVATE_ACCOUNT' : 'DEACTIVATE_ACCOUNT', {}, {
        is_active: check[0].is_active
      }, {
        is_active: is_active ? 1 : 0
      })
      res.json({ success: true, message: `Status updated to ${is_active ? 'Active' : 'Inactive'}` })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/reset-password', async (req, res) => {
    const { id, password, performedBy } = req.body
    try {
      const check = await db.query('SELECT username FROM admins WHERE id = ?', [id])
      if (!check[0]) return res.status(404).json({ success: false, message: 'Admin not found' })
      await db.execute('UPDATE admins SET password_hash = ?, session_version = COALESCE(session_version, 1) + 1 WHERE id = ?', [hashAdminPassword(password), id])
      await logAudit(req, performedBy || 'System', check[0]?.username, 'RESET_PASSWORD', {}, null, { password_reset: true })
      res.json({ success: true, message: 'Password reset successfully' })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/delete', async (req, res) => {
    const { id, performedBy, secondApprover, approvalCode } = req.body
    try {
      const check = await db.query('SELECT id, username, role, mobile_number, is_active, expires_at FROM admins WHERE id = ?', [id])
      if (!check[0]) return res.status(404).json({ success: false, message: 'Admin not found' })

      if (check[0].username === 'superadmin') {
        return res.status(403).json({ success: false, message: 'Cannot delete the primary superadmin account' })
      }

      if (!secondApprover || !approvalCode) {
        return res.status(403).json({ success: false, message: 'Second approver OTP required for delete' })
      }
      const approved = await validateApproval({
        action: 'DELETE_ADMIN',
        targetAdminId: id,
        secondApprover,
        otpCode: approvalCode
      })
      if (!approved) {
        return res.status(403).json({ success: false, message: 'Invalid or expired approval OTP' })
      }

      await db.execute('DELETE FROM admins WHERE id = ?', [id])

      await logAudit(req, performedBy || 'System', check[0].username, 'DELETE_ADMIN', {}, check[0], null)

      res.json({ success: true, message: 'Account deleted successfully' })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/payments/replay-payu', async (req, res) => {
    const performedBy = String(req.body?.performedBy || req.adminAuth?.username || 'System').trim() || 'System'
    const normalized = normalizePaymentPayload(req.body || {})
    const isVerified = Boolean(normalized.hash) ? verifyPayuResponseHash(normalized.requestPayload) : false

    if (!normalized.loanId) {
      return res.status(400).json({ success: false, message: 'loanId or udf1 is required' })
    }
    if (!normalized.txnid) {
      return res.status(400).json({ success: false, message: 'txnid is required' })
    }

    try {
      const amount = formatPayuAmount(normalized.amount)
      const paymentStatus = ['SUCCESS', 'CAPTURED'].includes(normalized.status) ? 'SUCCESS' : (normalized.status || 'SUCCESS')
      const shouldSettleAsPaid = paymentStatus === 'SUCCESS'

      if (typeof upsertPaymentTransaction === 'function') {
        await upsertPaymentTransaction({
          loanId: normalized.loanId,
          userId: normalized.userId,
          mobileNumber: normalized.mobileNumber,
          email: normalized.email,
          txnid: normalized.txnid,
          amount,
          status: paymentStatus,
          providerName: 'PAYU',
          providerReferenceId: normalized.providerReferenceId,
          requestPayload: normalized.requestPayload,
          responsePayload: normalized.responsePayload,
          errorMessage: isVerified ? null : (normalized.hash ? 'Hash mismatch' : null)
        })
      } else {
        return res.status(500).json({ success: false, message: 'Payment persistence helper is unavailable' })
      }

      if (shouldSettleAsPaid) {
        await upsertPaymentAllocationsForSuccess(normalized.txnid)
        await refreshLoanOperationalState(normalized.loanId)
      }

      const auditTarget = `payment:${normalized.txnid}`
      await logAudit(
        req,
        performedBy,
        auditTarget,
        'REPLAY_PAYU_PAYMENT',
        {
          loanId: normalized.loanId,
          txnid: normalized.txnid,
          amount,
          status: paymentStatus,
          verified: isVerified
        },
        null,
        {
          loanId: normalized.loanId,
          txnid: normalized.txnid,
          amount,
          status: paymentStatus,
          verified: isVerified
        }
      )

      return res.json({
        success: true,
        message: paymentStatus === 'SUCCESS' ? 'Payment marked as paid' : 'Payment recorded',
        loanId: normalized.loanId,
        txnid: normalized.txnid,
        status: paymentStatus,
        verified: isVerified
      })
    } catch (err) {
      return res.status(500).json({ success: false, message: 'Failed to replay payment', error: err.message })
    }
  })

  app.get('/api/admin/otp-leads', async (req, res) => {
    try {
      const { page, pageSize, offset } = getPaginationQuery(req)
      const search = String(req.query.search || '').trim()
      const sortDir = String(req.query.sortDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC'
      const allowedSort = { last_otp_at: 'last_otp_at', otp_count: 'otp_count', mobile_number: 'mobile_number' }
      const sortBy = allowedSort[req.query.sortBy] || 'last_otp_at'
      const whereSql = search ? 'AND o.mobile_number LIKE ?' : ''
      const params = search ? [safeLikeValue(search)] : []

      const countSql = `
          SELECT COUNT(*) AS total
          FROM (
              SELECT o.mobile_number
              FROM otps o
              LEFT JOIN users u ON o.mobile_number = u.mobile_number
              WHERE u.id IS NULL ${whereSql}
              GROUP BY o.mobile_number
          ) t
      `
      const totalRows = await db.query(countSql, params)

      const sql = `
          SELECT o.mobile_number, MAX(o.created_at) as last_otp_at, COUNT(o.id) as otp_count
          FROM otps o
          LEFT JOIN users u ON o.mobile_number = u.mobile_number
          WHERE u.id IS NULL ${whereSql}
          GROUP BY o.mobile_number
          ORDER BY ${sortBy} ${sortDir}
          LIMIT ? OFFSET ?
      `
      const results = await db.query(sql, [...params, pageSize, offset])
      const paged = buildPagedResponse(results, totalRows[0]?.total || 0, page, pageSize)
      res.json({ success: true, leads: paged.rows, rows: paged.rows, pagination: paged })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/admins', async (req, res) => {
    try {
      const { page, pageSize, offset } = getPaginationQuery(req)
      const search = String(req.query.search || '').trim()
      const status = String(req.query.status || '').trim().toLowerCase()
      const sortDir = String(req.query.sortDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC'
      const allowedSort = { created_at: 'created_at', username: 'username', role: 'role', expires_at: 'expires_at' }
      const sortBy = allowedSort[req.query.sortBy] || 'created_at'
      const where = []
      const params = []
      if (search) {
        where.push('(username LIKE ? OR mobile_number LIKE ?)')
        params.push(safeLikeValue(search), safeLikeValue(search))
      }
      if (status === 'active') where.push('(is_active = 1 AND (expires_at IS NULL OR expires_at >= NOW()))')
      if (status === 'inactive') where.push('is_active = 0')
      if (status === 'expired') where.push('(expires_at IS NOT NULL AND expires_at < NOW())')
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''

      const totalRows = await db.query(`SELECT COUNT(*) AS total FROM admins ${whereSql}`, params)
      const results = await db.query(
        `SELECT id, username, mobile_number, role, permissions, is_active, expires_at, created_at, session_version
         FROM admins ${whereSql} ORDER BY ${sortBy} ${sortDir} LIMIT ? OFFSET ?`,
        [...params, pageSize, offset]
      )
      const paged = buildPagedResponse(results, totalRows[0]?.total || 0, page, pageSize)
      res.json({ success: true, admins: paged.rows, rows: paged.rows, pagination: paged })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/audit-logs', async (req, res) => {
    try {
      const { page, pageSize, offset } = getPaginationQuery(req)
      const search = String(req.query.search || '').trim()
      const action = String(req.query.action || '').trim()
      const sortDir = String(req.query.sortDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC'
      const allowedSort = { created_at: 'created_at', action: 'action', performed_by: 'performed_by' }
      const sortBy = allowedSort[req.query.sortBy] || 'created_at'
      const where = []
      const params = []
      if (search) {
        where.push('(performed_by LIKE ? OR target_admin LIKE ? OR action LIKE ?)')
        params.push(safeLikeValue(search), safeLikeValue(search), safeLikeValue(search))
      }
      if (action) {
        where.push('action = ?')
        params.push(action)
      }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''

      const totalRows = await db.query(`SELECT COUNT(*) AS total FROM admin_audit_logs ${whereSql}`, params)
      const results = await db.query(
        `SELECT id, performed_by, target_admin, action, details, ip_address, user_agent, before_state, after_state, state_diff, created_at
         FROM admin_audit_logs ${whereSql} ORDER BY ${sortBy} ${sortDir} LIMIT ? OFFSET ?`,
        [...params, pageSize, offset]
      )

      const anomalyRows = await db.query(`
          SELECT performed_by, action, COUNT(*) AS count_24h
          FROM admin_audit_logs
          WHERE created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)
            AND action IN ('RESET_PASSWORD','DELETE_ADMIN')
          GROUP BY performed_by, action
          HAVING COUNT(*) >= 3
          ORDER BY count_24h DESC
      `)
      const anomalies = anomalyRows.map((r) => ({
        severity: r.count_24h >= 8 ? 'high' : 'medium',
        performedBy: r.performed_by,
        action: r.action,
        count24h: Number(r.count_24h)
      }))
      const paged = buildPagedResponse(results, totalRows[0]?.total || 0, page, pageSize)
      res.json({ success: true, logs: paged.rows, rows: paged.rows, anomalies, pagination: paged })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/audit-logs/export.csv', async (_req, res) => {
    try {
      const logs = await db.query(
        `SELECT created_at, performed_by, target_admin, action, ip_address, user_agent, details
         FROM admin_audit_logs
         ORDER BY created_at DESC LIMIT 2000`
      )
      const csv = toCsv(logs)
      res.setHeader('Content-Type', 'text/csv; charset=utf-8')
      res.setHeader('Content-Disposition', `attachment; filename="admin-audit-${Date.now()}.csv"`)
      res.send(csv)
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/kiosk/setup', async (req, res) => {
    const { kioskId, city, state, landmark, coordinates, mobile, otp } = req.body
    try {
      const otpCheck = await db.query('SELECT * FROM otps WHERE mobile_number = ? AND otp_code = ? AND usage_count < 2 AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1', [mobile, otp])

      if (otpCheck.length === 0) {
        console.warn('Kiosk Setup Invalid OTP/Mobile')
        return res.status(401).json({ success: false, message: 'Invalid or expired OTP' })
      }

      await db.execute('UPDATE otps SET usage_count = usage_count + 1, is_used = CASE WHEN usage_count + 1 >= 2 THEN TRUE ELSE FALSE END WHERE id = ?', [otpCheck[0].id])
      console.log(`OTP Verified for Kiosk Setup: ${mobile}`)

      const sql = `INSERT INTO kiosks (kiosk_uuid, location_name, city, state, landmark, coordinates) 
                   VALUES (?, ?, ?, ?, ?, ?) 
                   ON DUPLICATE KEY UPDATE city=?, state=?, landmark=?, coordinates=?, location_name=?`

      const locName = `${landmark}, ${city}`
      await db.execute(sql, [kioskId, locName, city, state, landmark, coordinates, city, state, landmark, coordinates, locName])
      console.log(`Kiosk Registered/Updated Success: ${kioskId}`)

      res.json({ success: true, message: 'Kiosk setup successfully' })
    } catch (err) {
      console.error('Kiosk Setup Error:', err.message)
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/kiosk/ping', async (req, res) => {
    const kioskUuid = String(req.body?.kioskUuid || '').trim()
    const coordinates = String(req.body?.coordinates || '').trim()
    const city = String(req.body?.city || '').trim().slice(0, 100) || null
    const area = String(req.body?.area || '').trim().slice(0, 100) || null
    const lastClientMobile = String(req.body?.lastClientMobile || '').trim().slice(0, 20) || null
    const lastClientName = String(req.body?.lastClientName || '').trim().slice(0, 200) || null
    const event = String(req.body?.event || 'app_open').trim()

    if (!coordinates && !kioskUuid) {
      return res.status(400).json({ success: false, message: 'coordinates or kioskUuid required' })
    }

    try {
      const resolvedUuid = kioskUuid || `ksk-auto-${Date.now()}`
      const locName = [area, city].filter(Boolean).join(', ') || resolvedUuid

      await db.execute(
        `INSERT INTO kiosks (kiosk_uuid, location_name, city, landmark, coordinates, last_seen_at)
         VALUES (?, ?, ?, ?, ?, NOW())
         ON DUPLICATE KEY UPDATE
           last_seen_at = NOW(),
           coordinates = COALESCE(?, coordinates),
           city = COALESCE(?, city),
           landmark = COALESCE(?, landmark),
           location_name = COALESCE(?, location_name)`,
        [resolvedUuid, locName, city, area, coordinates, coordinates, city, area, locName]
      )

      const kioskRows = await db.query(
        `SELECT id FROM kiosks WHERE kiosk_uuid = ? LIMIT 1`,
        [resolvedUuid]
      )
      const kioskDbId = kioskRows[0]?.id || null

      if (event === 'client_login' && lastClientMobile && kioskDbId) {
        await db.execute(
          `UPDATE kiosks SET last_client_mobile = ?, last_client_name = ?, last_client_login_at = NOW() WHERE id = ?`,
          [lastClientMobile, lastClientName, kioskDbId]
        ).catch(() => {})
      }

      res.json({ success: true, kioskUuid: resolvedUuid, receivedAt: new Date().toISOString() })
    } catch (err) {

      console.error('Kiosk Ping Error:', err.message)
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/kiosk/heartbeat', async (req, res) => {
    const kioskIdRaw = normalizeKioskIdInput(req.body?.kioskId)
    const reason = String(req.body?.reason || 'heartbeat').trim().slice(0, 32)
    const routePath = String(req.body?.path || '').trim().slice(0, 255)
    const source = String(req.body?.source || 'kiosk-main-ui').trim().slice(0, 64)
    const appVersion = String(req.body?.appVersion || req.body?.app_version || 'browser-test').trim().slice(0, 50)
    const deviceStatus = String(req.body?.deviceStatus || req.body?.device_status || 'RUNNING').trim().slice(0, 50)
    const payload = req.body?.payload && typeof req.body.payload === 'object' ? req.body.payload : {}
    const ipAddress = String(
      req.headers['x-forwarded-for']?.toString().split(',')[0]?.trim()
      || req.ip
      || req.socket?.remoteAddress
      || ''
    ).slice(0, 64) || null

    if (!kioskIdRaw) {
      return res.status(400).json({ success: false, message: 'kioskId is required' })
    }

    // GPS fields are optional and best-effort — a client that omits them (permission denied, no
    // GPS hardware) still gets a normal heartbeat. Malformed values are just dropped, not an
    // error, so a bad GPS payload never fails the heartbeat the kiosk depends on to show "online".
    const gpsLat = Number(req.body?.latitude)
    const gpsLng = Number(req.body?.longitude)
    const gpsAccuracyM = Number(req.body?.accuracyM)
    const hasGpsFix = Number.isFinite(gpsLat) && gpsLat >= -90 && gpsLat <= 90
      && Number.isFinite(gpsLng) && gpsLng >= -180 && gpsLng <= 180
      && Number.isFinite(gpsAccuracyM) && gpsAccuracyM > 0 && gpsAccuracyM <= KIOSK_MAX_LOCATION_ACCURACY_M

    try {
      const kioskId = await resolveKioskId(kioskIdRaw)
      if (!kioskId) {
        return res.status(404).json({ success: false, message: 'Kiosk not found' })
      }

      await db.execute(
        `UPDATE kiosks
         SET last_seen_at = NOW(),
             last_heartbeat_at = NOW(),
             last_heartbeat_ip = ?,
             device_version = ?
         WHERE id = ?`,
        [ipAddress, appVersion, kioskId]
      )
      await db.execute(
        `INSERT INTO kiosk_heartbeats
         (kiosk_id, heartbeat_at, ip_address, app_version, device_status, payload, gps_lat, gps_lng, gps_accuracy_m)
         VALUES (?, NOW(), ?, ?, ?, ?, ?, ?, ?)`,
        [
          kioskId,
          ipAddress,
          appVersion,
          deviceStatus,
          JSON.stringify({
            source,
            route: routePath || null,
            reason: reason || null,
            ...payload
          }),
          hasGpsFix ? gpsLat : null, hasGpsFix ? gpsLng : null, hasGpsFix ? Math.round(gpsAccuracyM) : null
        ]
      )

      // Re-resolve the kiosk's live location from its recent GPS-bearing heartbeats (accuracy-
      // weighted, outlier-rejecting) whenever this ping contributed a usable fix. This is now the
      // single, authoritative location path — it replaces the old one-shot /api/kiosk/ping flow,
      // which had no outlier protection and never captured `state` at all.
      let locationResolved = null
      if (hasGpsFix) {
        const recentFixes = await db.query(
          `SELECT gps_lat AS lat, gps_lng AS lng, gps_accuracy_m AS accuracyM
           FROM kiosk_heartbeats
           WHERE kiosk_id = ? AND gps_lat IS NOT NULL AND gps_lng IS NOT NULL AND gps_accuracy_m IS NOT NULL
           ORDER BY heartbeat_at DESC
           LIMIT ${KIOSK_LOCATION_ROLLING_WINDOW}`,
          [kioskId]
        )
        const resolved = resolveKioskLocationFromReadings(recentFixes)
        if (resolved) {
          const coordinatesText = `${resolved.latitude.toFixed(KIOSK_COORDINATE_PRECISION)},${resolved.longitude.toFixed(KIOSK_COORDINATE_PRECISION)}`
          await db.execute(
            `UPDATE kiosks
             SET coordinates = ?, location_accuracy_m = ?, location_source = 'GPS', location_captured_at = NOW()
             WHERE id = ?`,
            [coordinatesText, resolved.accuracyM, kioskId]
          )
          locationResolved = { coordinates: coordinatesText, accuracyM: resolved.accuracyM, sampleCount: resolved.sampleCount }

          // Reverse-geocode only when city/state is still unknown for this kiosk — Nominatim is a
          // free, rate-limited public API, so this deliberately doesn't re-geocode on every single
          // heartbeat once a kiosk's city/state has already been filled in.
          const [kioskRow] = await db.query('SELECT city, state FROM kiosks WHERE id = ? LIMIT 1', [kioskId])
          if (!kioskRow?.city || !kioskRow?.state) {
            const geo = await reverseGeocodeKioskLocation(resolved.latitude, resolved.longitude)
            if (geo.city || geo.state || geo.area) {
              await db.execute(
                `UPDATE kiosks
                 SET city = COALESCE(NULLIF(city, ''), ?),
                     state = COALESCE(NULLIF(state, ''), ?),
                     landmark = COALESCE(NULLIF(landmark, ''), ?)
                 WHERE id = ?`,
                [geo.city || null, geo.state || null, geo.area || null, kioskId]
              )
            }
          }
        }
      }

      res.json({
        success: true,
        kioskId: kioskIdRaw,
        receivedAt: new Date().toISOString(),
        reason,
        path: routePath,
        source,
        appVersion,
        deviceStatus,
        locationResolved
      })
    } catch (err) {
      console.error('Kiosk Heartbeat Error:', err.message)
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/stats', async (_req, res) => {
    try {
      const usersCount = await db.query('SELECT COUNT(*) as total FROM users')
      const leadsCount = await db.query('SELECT COUNT(*) as total FROM leads')
      const kiosksCount = await db.query('SELECT COUNT(*) as total FROM kiosks')
      const appsCount = await db.query('SELECT COUNT(*) as total FROM loan_applications')
      const pendingCount = await db.query("SELECT COUNT(*) as total FROM loan_applications WHERE application_status = 'PENDING'")

      res.json({
        success: true,
        stats: {
          totalUsers: usersCount[0]?.total || 0,
          totalLeads: leadsCount[0]?.total || 0,
          totalKiosks: kiosksCount[0]?.total || 0,
          totalApplications: appsCount[0]?.total || 0,
          pendingApplications: pendingCount[0]?.total || 0
        }
      })
    } catch (err) {
      console.error('Stats fetch error:', err.message)
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/observability', async (req, res) => {
    try {
      const dbStart = Date.now()
      await db.query('SELECT 1 AS ok')
      const dbLatencyMs = Date.now() - dbStart
      const uptimeSec = Math.floor((Date.now() - runtimeMetrics.startedAt) / 1000)
      const total = runtimeMetrics.totalRequests || 1
      const errorRatePct = Number(((runtimeMetrics.errorRequests / total) * 100).toFixed(2))
      let smsProvider = { status: 'unknown', latencyMs: null }
      const smsConfig = buildSmsProviderConfig()
      const shouldProbeSms = String(req.query.probeSms || 'false').toLowerCase() === 'true'
      if (smsConfig.isConfigured) {
        smsProvider = { status: 'configured', latencyMs: null }
      }
      if (shouldProbeSms && smsConfig.isConfigured) {
        const smsStart = Date.now()
        try {
          await dispatchSms(smsConfig, '9999999999', 'test')
          smsProvider = { status: 'reachable', latencyMs: Date.now() - smsStart }
        } catch (_err) {
          smsProvider = { status: 'degraded', latencyMs: Date.now() - smsStart }
        }
      }

      let failedJobs = []
      try {
        failedJobs = await db.query(
          `SELECT id, action, details, created_at
           FROM admin_audit_logs
           WHERE action LIKE '%FAILED%'
           ORDER BY created_at DESC
           LIMIT 5`
        )
      } catch (_err) {
        failedJobs = []
      }

      res.json({
        success: true,
        observability: {
          apiLatencyMs: dbLatencyMs,
          dbHealth: dbLatencyMs < 500 ? 'healthy' : 'slow',
          smsProvider,
          errorRatePct,
          uptimeSec,
          lastFailedJobs: failedJobs,
          recentErrors: runtimeMetrics.lastErrors.slice(0, 10)
        }
      })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/clients', async (req, res) => {
    try {
      const { page, pageSize, offset } = getPaginationQuery(req)
      const search = String(req.query.search || '').trim()
      const sortDir = String(req.query.sortDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC'
      const allowedSort = { created_at: 'u.created_at', full_name: 'u.full_name', mobile_number: 'u.mobile_number' }
      const sortBy = allowedSort[req.query.sortBy] || 'u.created_at'
      const where = []
      const params = []
      if (search) {
        where.push('(u.full_name LIKE ? OR u.mobile_number LIKE ? OR l.pan_number LIKE ?)')
        params.push(safeLikeValue(search), safeLikeValue(search), safeLikeValue(search))
      }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''

      const totalRows = await db.query(
        `SELECT COUNT(*) AS total
         FROM users u
         LEFT JOIN leads l ON u.mobile_number = l.mobile_number
         LEFT JOIN kiosks k ON u.registered_at_kiosk_id = k.id
         ${whereSql}`,
        params
      )
      const sql = `
          SELECT u.*, l.pan_number, k.location_name as kiosk_name,
                 COALESCE(u.is_blocked, 0) AS is_blocked,
                 COALESCE(u.risk_level, 'LOW') AS risk_level,
                 COALESCE(u.admin_note, '') AS admin_note
          FROM users u
          LEFT JOIN leads l ON u.mobile_number = l.mobile_number
          LEFT JOIN kiosks k ON u.registered_at_kiosk_id = k.id
          ${whereSql}
          ORDER BY ${sortBy} ${sortDir}
          LIMIT ? OFFSET ?
      `
      const results = await db.query(sql, [...params, pageSize, offset])
      const paged = buildPagedResponse(results, totalRows[0]?.total || 0, page, pageSize)
      res.json({ success: true, clients: paged.rows, rows: paged.rows, pagination: paged })
    } catch (err) {
      console.error('Clients fetch error:', err.message)
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/client/:id/details', async (req, res) => {
    const clientId = Number(req.params.id)
    if (!Number.isInteger(clientId) || clientId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid client id' })
    }
    try {
      const users = await db.query(
        `SELECT u.id, u.full_name, u.mobile_number, u.email, u.pan_number, u.registration_location, u.profile_pic_url,
                u.created_at, u.updated_at, COALESCE(u.is_blocked, 0) AS is_blocked, COALESCE(u.risk_level, 'LOW') AS risk_level,
                COALESCE(u.admin_note, '') AS admin_note, k.location_name AS kiosk_name
         FROM users u
         LEFT JOIN kiosks k ON u.registered_at_kiosk_id = k.id
         WHERE u.id = ?
         LIMIT 1`,
        [clientId]
      )
      if (!users.length) return res.status(404).json({ success: false, message: 'Client not found' })
      const user = users[0]
      const panDetails = await db.query(
        `SELECT pan, fullname, aadhaar_linked, email, mobile, address_json, verified_at
         FROM pan_details
         WHERE user_id = ?
         ORDER BY verified_at DESC, id DESC
         LIMIT 1`,
        [clientId]
      )
      const applications = await db.query(
        `SELECT id, loan_amount, interest_rate, tenure_months, bank_name, application_status, applied_at
         FROM loan_applications
         WHERE user_id = ?
         ORDER BY applied_at DESC
         LIMIT 10`,
        [clientId]
      )
      const normalizedApplications = (() => {
        const history = Array.isArray(applications) ? applications : []
        const latestLead = history.find((row) => String(row.application_status || '').toUpperCase() !== 'DISBURSED') || null
        const latestDisbursed = history.find((row) => String(row.application_status || '').toUpperCase() === 'DISBURSED') || null
        const deduped = [latestLead, latestDisbursed].filter(Boolean)
        return {
          current: deduped,
          history
        }
      })()
      const docs = await db.query(
        `SELECT d.id, d.document_type, d.file_path, d.uploaded_at
         FROM documents d
         JOIN loan_applications la ON la.id = d.application_id
         WHERE la.user_id = ?
         ORDER BY d.uploaded_at DESC
         LIMIT 20`,
        [clientId]
      )
      const bankApprovals = await db.query(
        `SELECT id, account_number, account_last4, ifsc_code, pan_holder_name, account_holder_name, match_status, review_reason, reviewed_by, reviewed_at, created_at, notes
         FROM bank_account_approvals
         WHERE user_id = ? OR mobile_number = ?
         ORDER BY id DESC
         LIMIT 10`,
        [clientId, user.mobile_number || '']
      ).catch(() => [])

      const identityApprovals = await db.query(
        `SELECT id, pan_number, pan_holder_name, aadhaar_name, match_status, review_reason, reviewed_by, reviewed_at, created_at, notes
         FROM identity_approvals
         WHERE user_id = ? OR mobile_number = ?
         ORDER BY id DESC
         LIMIT 10`,
        [clientId, user.mobile_number || '']
      ).catch(() => [])

      res.json({
        success: true,
        details: {
          user,
          pan: panDetails[0] || null,
          applications: normalizedApplications.current,
          application_history: normalizedApplications.history,
          documents: docs,
          bank_approvals: bankApprovals,
          identity_approvals: identityApprovals
        }
      })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/collections/queue', async (req, res) => {
    try {
      const { page, pageSize, offset } = getPaginationQuery(req)
      const nowMs = Date.now()
      const dayMs = 24 * 60 * 60 * 1000

      const formatDateLabel = (value) => {
        if (!value) return '-'
        const date = new Date(value)
        if (Number.isNaN(date.getTime())) return String(value)
        return date.toLocaleDateString('en-IN', {
          year: 'numeric',
          month: 'short',
          day: '2-digit'
        })
      }

      const bucketForDays = (daysPastDue) => {
        if (daysPastDue >= 90) return '90+'
        if (daysPastDue >= 60) return '60+'
        if (daysPastDue >= 30) return '30+'
        if (daysPastDue > 0) return '1-29'
        return 'CURRENT'
      }

      const collectionLedgerRows = await db.query(
        `SELECT
                lj.loan_id,
                lj.user_id,
                u.full_name,
                u.mobile_number,
                lj.stage,
                lj.payment_status,
                lj.repayment_date,
                lj.sanctioned_amount,
                lj.processing_fee,
                lj.gst_amount,
                lj.final_disbursement,
                lj.total_interest_charge,
                lj.total_repayment_amount,
                lj.disbursed_at,
                lj.created_at AS journey_created_at,
                lj.updated_at AS journey_updated_at,
                cc.status AS collection_status,
                cc.bucket_code,
                cc.days_past_due,
                cc.total_outstanding,
                cc.principal_outstanding,
                cc.interest_outstanding,
                cc.charges_outstanding,
                cc.customer_name,
                cc.mobile_number AS collection_mobile_number,
                cc.pan_number,
                cc.aadhaar_last4,
                cc.disbursed_at AS collection_disbursed_at,
                cc.due_date,
                cc.sanctioned_amount AS collection_sanctioned_amount,
                cc.disbursed_amount,
                cc.interest_amount,
                cc.penalty_amount,
                cc.created_at AS collection_created_at,
                cc.updated_at AS collection_updated_at,
                cc.metadata_json AS collection_metadata_json
         FROM loan_journeys lj
         INNER JOIN users u ON u.id = lj.user_id
         LEFT JOIN (
           SELECT l1.loan_id, l1.status, l1.amount, l1.metadata_json, l1.created_at, l1.updated_at,
                  JSON_UNQUOTE(JSON_EXTRACT(l1.metadata_json, '$.bucketCode')) AS bucket_code,
                  JSON_UNQUOTE(JSON_EXTRACT(l1.metadata_json, '$.daysPastDue')) AS days_past_due,
                  JSON_UNQUOTE(JSON_EXTRACT(l1.metadata_json, '$.principalOutstanding')) AS principal_outstanding,
                  JSON_UNQUOTE(JSON_EXTRACT(l1.metadata_json, '$.interestOutstanding')) AS interest_outstanding,
                  JSON_UNQUOTE(JSON_EXTRACT(l1.metadata_json, '$.chargesOutstanding')) AS charges_outstanding,
                  JSON_UNQUOTE(JSON_EXTRACT(l1.metadata_json, '$.customerName')) AS customer_name,
                  JSON_UNQUOTE(JSON_EXTRACT(l1.metadata_json, '$.mobileNumber')) AS mobile_number,
                  JSON_UNQUOTE(JSON_EXTRACT(l1.metadata_json, '$.panNumber')) AS pan_number,
                  JSON_UNQUOTE(JSON_EXTRACT(l1.metadata_json, '$.aadhaarLast4')) AS aadhaar_last4,
                  JSON_UNQUOTE(JSON_EXTRACT(l1.metadata_json, '$.disbursedAt')) AS disbursed_at,
                  JSON_UNQUOTE(JSON_EXTRACT(l1.metadata_json, '$.dueDate')) AS due_date,
                  JSON_UNQUOTE(JSON_EXTRACT(l1.metadata_json, '$.sanctionedAmount')) AS sanctioned_amount,
                  JSON_UNQUOTE(JSON_EXTRACT(l1.metadata_json, '$.disbursedAmount')) AS disbursed_amount,
                  JSON_UNQUOTE(JSON_EXTRACT(l1.metadata_json, '$.interestAmount')) AS interest_amount,
                  JSON_UNQUOTE(JSON_EXTRACT(l1.metadata_json, '$.penaltyAmount')) AS penalty_amount,
                  JSON_UNQUOTE(JSON_EXTRACT(l1.metadata_json, '$.collectionStatus')) AS collection_status
           FROM loan_ledger_entries l1
           INNER JOIN (
             SELECT loan_id, MAX(id) AS latest_id
             FROM loan_ledger_entries
             WHERE entry_type = 'COLLECTION_SNAPSHOT'
             GROUP BY loan_id
           ) latest ON latest.loan_id = l1.loan_id AND latest.latest_id = l1.id
           WHERE l1.entry_type = 'COLLECTION_SNAPSHOT'
         ) cc ON cc.loan_id = lj.loan_id
         WHERE lj.stage = 'DISBURSED'
         ORDER BY COALESCE(lj.updated_at, lj.created_at) DESC, lj.id DESC`
      )

      const fallbackRows = await db.query(
        `SELECT la.id AS application_id,
                la.user_id,
                u.full_name,
                u.mobile_number,
                la.loan_amount,
                la.interest_rate,
                la.tenure_months,
                la.bank_name,
                la.application_status,
                la.applied_at
         FROM loan_applications la
         INNER JOIN users u ON u.id = la.user_id
         LEFT JOIN loan_journeys lj ON lj.user_id = la.user_id
         WHERE la.application_status = 'DISBURSED'
           AND lj.id IS NULL
         ORDER BY la.applied_at DESC, la.id DESC`
      )

      const collectionRows = [
        ...collectionLedgerRows.map((row) => {
          const collectionMeta = parseJsonSafely(row.collection_metadata_json, {}) || {}
          const dueDateValue = row.due_date || row.repayment_date || collectionMeta.dueDate || null
          const dueDate = dueDateValue ? new Date(dueDateValue) : null
          const daysPastDue = Number.isFinite(Number(row.days_past_due))
            ? Number(row.days_past_due)
            : (dueDate && !Number.isNaN(dueDate.getTime())
              ? Math.max(0, Math.floor((nowMs - dueDate.getTime()) / dayMs))
              : 0)
          const totalOutstanding = Number(row.total_outstanding || collectionMeta.amount || 0)
          const totalPaid = Math.max(0, Number(row.total_repayment_amount || 0) - totalOutstanding)
          const collectionStatus = String(row.collection_status || collectionMeta.collectionStatus || '').trim().toUpperCase()
          const paymentState = totalOutstanding <= 0
            ? 'PAID'
            : totalPaid > 0
              ? 'PARTIAL'
              : 'UNPAID'

          return {
            source: 'Ledger',
            sourceType: 'LEDGER',
            collectionCaseId: null,
            loanId: row.loan_id,
            userId: row.user_id,
            customerName: row.customer_name || row.full_name || collectionMeta.customerName || '-',
            mobileNumber: row.collection_mobile_number || row.mobile_number || collectionMeta.mobileNumber || null,
            panNumber: row.pan_number || collectionMeta.panNumber || null,
            aadhaarLast4: row.aadhaar_last4 || collectionMeta.aadhaarLast4 || null,
            status: collectionStatus || (totalOutstanding <= 0 ? 'RESOLVED' : 'OPEN'),
            paymentState,
            collectionAmount: totalOutstanding,
            sanctionedAmount: Number(row.collection_sanctioned_amount || row.sanctioned_amount || collectionMeta.sanctionedAmount || 0),
            disbursedAmount: Number(row.disbursed_amount || row.final_disbursement || collectionMeta.disbursedAmount || row.sanctioned_amount || 0),
            interestRateValue: row.interest_rate_value != null ? Number(row.interest_rate_value) : null,
            interestRateUnit: row.interest_rate_unit || null,
            interestAmount: Number(row.interest_amount || row.total_interest_charge || collectionMeta.interestAmount || 0),
            penaltyRateValue: row.penalty_rate_value != null ? Number(row.penalty_rate_value) : null,
            penaltyRateUnit: row.penalty_rate_unit || null,
            penaltyAmount: Number(row.penalty_amount || collectionMeta.penaltyAmount || row.charges_outstanding || 0),
            collectionDate: dueDateValue || row.journey_created_at || null,
            collectionDateLabel: formatDateLabel(dueDateValue || row.journey_created_at || null),
            tenure: row.stage ? `${String(row.stage).replace(/_/g, ' ').toLowerCase()}` : '-',
            daysPastDue,
            bucketCode: row.bucket_code || collectionMeta.bucketCode || bucketForDays(daysPastDue),
            principalOutstanding: Number(row.principal_outstanding || collectionMeta.principalOutstanding || 0),
            interestOutstanding: Number(row.interest_outstanding || collectionMeta.interestOutstanding || 0),
            chargesOutstanding: Number(row.charges_outstanding || collectionMeta.chargesOutstanding || 0),
            bankName: null,
            applicationId: null,
            lastContactAt: row.last_contact_at || null,
            nextFollowUpAt: row.next_follow_up_at || null,
            notes: row.notes || null,
            createdAt: row.collection_updated_at || row.journey_created_at || null,
            updatedAt: row.collection_updated_at || row.journey_updated_at || null
          }
        }),
        ...fallbackRows.map((row) => {
          const principal = Math.max(0, Number(row.loan_amount || 0))
          const tenureMonths = Math.max(1, Number(row.tenure_months || 1))
          const monthlyInterestRate = Math.max(0, Number(row.interest_rate || 0)) / 100
          const estimatedInterest = Math.max(0, Math.round(principal * monthlyInterestRate * tenureMonths))
          const totalOutstanding = principal + estimatedInterest
          const appliedAt = row.applied_at ? new Date(row.applied_at) : new Date()
          const dueDate = Number.isNaN(appliedAt.getTime())
            ? new Date()
            : new Date(appliedAt)
          if (!Number.isNaN(dueDate.getTime())) {
            dueDate.setMonth(dueDate.getMonth() + tenureMonths)
          }
          const daysPastDue = Number.isNaN(dueDate.getTime())
            ? 0
            : Math.max(0, Math.floor((nowMs - dueDate.getTime()) / dayMs))

          return {
            source: 'Application',
            sourceType: 'APPLICATION',
            collectionCaseId: null,
            loanId: `APP-${row.application_id}`,
            userId: row.user_id,
            customerName: row.full_name || '-',
            mobileNumber: row.mobile_number || null,
            status: 'OPEN',
            paymentState: principal > 0 ? 'UNPAID' : 'PENDING',
            collectionAmount: totalOutstanding,
            collectionDate: dueDate.toISOString(),
            collectionDateLabel: formatDateLabel(dueDate),
            tenure: `${tenureMonths} month${tenureMonths === 1 ? '' : 's'}`,
            daysPastDue,
            bucketCode: bucketForDays(daysPastDue),
            principalOutstanding: principal,
            interestOutstanding: estimatedInterest,
            chargesOutstanding: 0,
            bankName: row.bank_name || null,
            applicationId: row.application_id,
            applicationStatus: row.application_status || null,
            createdAt: row.applied_at || null,
            updatedAt: row.applied_at || null
          }
        })
      ].sort((a, b) => {
        const left = new Date(b.updatedAt || b.createdAt || b.collectionDate || 0).getTime()
        const right = new Date(a.updatedAt || a.createdAt || a.collectionDate || 0).getTime()
        return left - right
      })

      const summary = collectionRows.reduce((acc, row) => {
        acc.total += 1
        const status = String(row.paymentState || row.status || '').toUpperCase()
        if (status === 'PARTIAL') {
          acc.partial += 1
        } else if (status === 'PAID' || status === 'RESOLVED' || status === 'CLOSED') {
          acc.resolved += 1
        } else {
          acc.open += 1
        }
        return acc
      }, { total: 0, open: 0, partial: 0, resolved: 0 })

      const paged = buildPagedResponse(collectionRows, collectionRows.length, page, pageSize)
      res.json({
        success: true,
        rows: paged.rows,
        collections: paged.rows,
        summary,
        pagination: paged
      })
    } catch (err) {
      console.error('Collections queue fetch error:', err.message)
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/client/update-controls', async (req, res) => {
    const { id, is_blocked, risk_level, admin_note, performedBy } = req.body
    const clientId = Number(id)
    if (!Number.isInteger(clientId) || clientId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid client id' })
    }
    const normalizedRisk = ['LOW', 'MEDIUM', 'HIGH'].includes(String(risk_level || '').toUpperCase())
      ? String(risk_level).toUpperCase()
      : 'LOW'
    const safeNote = String(admin_note || '').slice(0, 1500)
    try {
      const existing = await db.query(
        `SELECT id, full_name, is_blocked, risk_level, admin_note FROM users WHERE id = ? LIMIT 1`,
        [clientId]
      )
      if (!existing.length) return res.status(404).json({ success: false, message: 'Client not found' })
      await db.execute(
        `UPDATE users
         SET is_blocked = ?, risk_level = ?, admin_note = ?
         WHERE id = ?`,
        [is_blocked ? 1 : 0, normalizedRisk, safeNote || null, clientId]
      )
      await logAudit(
        req,
        performedBy || 'System',
        existing[0].full_name || `user:${clientId}`,
        'UPDATE_CLIENT_CONTROLS',
        { clientId },
        existing[0],
        { is_blocked: is_blocked ? 1 : 0, risk_level: normalizedRisk, admin_note: safeNote || null }
      )
      res.json({
        success: true,
        message: 'Client controls updated',
        client: { id: clientId, is_blocked: is_blocked ? 1 : 0, risk_level: normalizedRisk, admin_note: safeNote }
      })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/loan-ledger/:loanId', requireAdminAuth, async (req, res) => {
    const loanId = String(req.params?.loanId || '').trim()
    if (!loanId) {
      return res.status(400).json({ success: false, message: 'loanId is required' })
    }

    try {
      const rows = await db.query(
        `SELECT id,
                loan_id,
                user_id,
                entry_type,
                allocation_type,
                direction,
                amount,
                balance_before,
                balance_after,
                reference_type,
                reference_id,
                payment_transaction_id,
                status,
                source_table,
                metadata_json,
                created_at,
                updated_at
         FROM loan_ledger_entries
         WHERE loan_id = ?
         ORDER BY created_at ASC, id ASC`,
        [loanId]
      )

      return res.json({
        success: true,
        loanId,
        entries: rows.map((row) => ({
          ...row,
          amount: Number(row.amount || 0),
          balanceBefore: row.balance_before == null ? null : Number(row.balance_before),
          balanceAfter: row.balance_after == null ? null : Number(row.balance_after),
          metadata: parseJsonSafely(row.metadata_json, {}) || {}
        }))
      })
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: 'Failed to load loan ledger',
        error: error.message
      })
    }
  })

  app.get('/api/admin/crif-reports', async (req, res) => {
    try {
      const { page, pageSize, offset } = getPaginationQuery(req)
      const search = String(req.query.search || '').trim()
      const bureauStatus = String(req.query.bureau_status || '').trim()
      const decodedType = String(req.query.decoded_report_type || '').trim().toLowerCase()
      const sortDir = String(req.query.sortDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC'
      const allowedSort = {
        created_at: 'c.created_at',
        report_generated_at: 'c.report_generated_at',
        credit_score: 'c.credit_score',
        applicant_name: 'c.applicant_name'
      }
      const sortBy = allowedSort[req.query.sortBy] || 'c.created_at'
      const where = []
      const params = []

      if (search) {
        where.push('(c.mobile_number LIKE ? OR c.pan_number LIKE ? OR c.inquiry_ref_no LIKE ? OR c.applicant_name LIKE ? OR u.full_name LIKE ?)')
        params.push(safeLikeValue(search), safeLikeValue(search), safeLikeValue(search), safeLikeValue(search), safeLikeValue(search))
      }
      if (bureauStatus) {
        where.push('c.bureau_status = ?')
        params.push(bureauStatus)
      }
      if (decodedType) {
        if (decodedType === 'html') {
          where.push("(EXISTS (SELECT 1 FROM credit_bureau_reports r WHERE r.credit_bureau_check_id = c.id AND r.report_type = 'html') OR c.decoded_report_type = 'html')")
        } else if (decodedType === 'pdf') {
          where.push("c.decoded_report_type = 'pdf'")
        }
      }

      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
      const totalRows = await db.query(
        `SELECT COUNT(*) AS total
         FROM credit_bureau_checks c
         LEFT JOIN users u ON u.id = c.user_id
         ${whereSql}`,
        params
      )

      const rows = await db.query(
        `SELECT c.id, c.user_id, c.mobile_number, c.pan_number, c.provider_name, c.inquiry_ref_no, c.provider_reference_id,
                c.bureau_status, c.credit_score, c.applicant_name, c.report_generated_at, c.decoded_report_type, c.created_at,
                u.full_name AS user_full_name,
                EXISTS (
                  SELECT 1
                  FROM credit_bureau_reports r
                  WHERE r.credit_bureau_check_id = c.id
                    AND r.report_type = 'html'
                ) AS has_html_report,
                CASE
                  WHEN c.decoded_report_type = 'pdf' AND c.decoded_report_content IS NOT NULL THEN TRUE
                  ELSE FALSE
                END AS has_pdf_report,
                c.parsed_summary
         FROM credit_bureau_checks c
         LEFT JOIN users u ON u.id = c.user_id
         ${whereSql}
         ORDER BY ${sortBy} ${sortDir}
         LIMIT ? OFFSET ?`,
        [...params, pageSize, offset]
      )

      const mappedRows = rows.map((row) => ({
        parsed_summary: parseJsonSafely(row.parsed_summary, {}) || {},
        id: Number(row.id),
        user_id: row.user_id == null ? null : Number(row.user_id),
        user_full_name: row.user_full_name || null,
        mobile_number: row.mobile_number || null,
        pan_number: row.pan_number || null,
        provider_name: row.provider_name || null,
        inquiry_ref_no: row.inquiry_ref_no || null,
        provider_reference_id: row.provider_reference_id || null,
        bureau_status: row.bureau_status || null,
        credit_score: row.credit_score == null ? null : Number(row.credit_score),
        applicant_name: row.applicant_name || parseJsonSafely(row.parsed_summary, {})?.applicantName || null,
        report_generated_at: row.report_generated_at || null,
        decoded_report_type: row.decoded_report_type || null,
        created_at: row.created_at || null,
        has_html_report: Boolean(row.has_html_report),
        has_pdf_report: Boolean(row.has_pdf_report)
      }))

      const paged = buildPagedResponse(mappedRows, totalRows[0]?.total || 0, page, pageSize)
      res.json({ success: true, rows: paged.rows, reports: paged.rows, pagination: paged })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/crif-reports/:id', async (req, res) => {
    const reportId = Number(req.params.id)
    if (!Number.isInteger(reportId) || reportId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid CRIF report id' })
    }

    try {
      const rows = await db.query(
        `SELECT c.*, u.full_name AS user_full_name, u.email AS user_email
         FROM credit_bureau_checks c
         LEFT JOIN users u ON u.id = c.user_id
         WHERE c.id = ?
         LIMIT 1`,
        [reportId]
      )
      if (!rows.length) {
        return res.status(404).json({ success: false, message: 'CRIF report not found' })
      }

      const row = rows[0]
      const htmlRows = await db.query(
        `SELECT id, report_type
         FROM credit_bureau_reports
         WHERE credit_bureau_check_id = ?
           AND report_type = 'html'
         ORDER BY id DESC
         LIMIT 1`,
        [reportId]
      )

      const parsedSummary = parseJsonSafely(row.parsed_summary, {}) || {}
      const responsePayload = parseJsonSafely(row.response_payload, null)
      const requestPayload = parseJsonSafely(row.request_payload, null)

      res.json({
        success: true,
        report: {
          id: Number(row.id),
          user_id: row.user_id == null ? null : Number(row.user_id),
          user_full_name: row.user_full_name || null,
          user_email: row.user_email || null,
          mobile_number: row.mobile_number || null,
          pan_number: row.pan_number || null,
          provider_name: row.provider_name || null,
          inquiry_ref_no: row.inquiry_ref_no || null,
          provider_reference_id: row.provider_reference_id || null,
          bureau_status: row.bureau_status || null,
          credit_score: row.credit_score == null ? null : Number(row.credit_score),
          applicant_name: row.applicant_name || parsedSummary?.applicantName || null,
          report_generated_at: row.report_generated_at || null,
          decoded_report_type: row.decoded_report_type || null,
          created_at: row.created_at || null,
          parsed_summary: parsedSummary,
          request_payload: requestPayload,
          response_payload: responsePayload,
          has_html_report: htmlRows.length > 0,
          has_pdf_report: row.decoded_report_type === 'pdf' && Boolean(row.decoded_report_content),
          view_url: `/api/admin/crif-reports/${row.id}/download`,
          download_url: `/api/admin/crif-reports/${row.id}/download?download=1`
        }
      })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/crif-reports/:id/download', async (req, res) => {
    const reportId = Number(req.params.id)
    if (!Number.isInteger(reportId) || reportId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid CRIF report id' })
    }

    try {
      const htmlRows = await db.query(
        `SELECT report_content
         FROM credit_bureau_reports
         WHERE credit_bureau_check_id = ?
           AND report_type = 'html'
         ORDER BY id DESC
         LIMIT 1`,
        [reportId]
      )

      if (htmlRows.length && htmlRows[0].report_content) {
        const rows = await db.query(
          `SELECT id, inquiry_ref_no
           FROM credit_bureau_checks
           WHERE id = ?
           LIMIT 1`,
          [reportId]
        )
        if (!rows.length) {
          return res.status(404).json({ success: false, message: 'CRIF report not found' })
        }
        const row = rows[0]
        const download = String(req.query.download || '').trim() === '1'
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="crif-report-${row.inquiry_ref_no || row.id}.html"`)
        return res.send(htmlRows[0].report_content)
      }

      const rows = await db.query(
        `SELECT id, inquiry_ref_no, decoded_report_type, decoded_report_content
         FROM credit_bureau_checks
         WHERE id = ?
         LIMIT 1`,
        [reportId]
      )
      if (!rows.length) {
        return res.status(404).json({ success: false, message: 'CRIF report not found' })
      }
      const row = rows[0]
      const download = String(req.query.download || '').trim() === '1'
      if (row.decoded_report_type === 'pdf' && row.decoded_report_content) {
        res.setHeader('Content-Type', 'application/pdf')
        res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="crif-report-${row.inquiry_ref_no || row.id}.pdf"`)
        return res.send(row.decoded_report_content)
      }

      return res.status(404).json({ success: false, message: 'Decoded report content not available for this CRIF report' })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/bre-pass', async (req, res) => {
    try {
      const { page, pageSize, offset } = getPaginationQuery(req)
      const search = String(req.query.search || '').trim()
      const passMode = String(req.query.pass_mode || '').trim().toUpperCase()
      const isActive = String(req.query.is_active || '').trim().toLowerCase()
      const expired = String(req.query.expired || '').trim().toLowerCase()
      const scheduled = String(req.query.scheduled || '').trim().toLowerCase()
      const usageExhausted = String(req.query.usage_exhausted || '').trim().toLowerCase()
      const approvedBy = String(req.query.approved_by || '').trim()
      const referenceId = String(req.query.reference_id || '').trim()
      const ruleScope = String(req.query.rule_scope || '').trim()
      const engineScope = String(req.query.engine_scope || '').trim()
      const sortDir = String(req.query.sortDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC'
      const allowedSort = {
        created_at: 'created_at',
        updated_at: 'updated_at',
        priority: 'priority',
        used_count: 'used_count',
        expires_at: 'expires_at'
      }
      const sortBy = allowedSort[req.query.sortBy] || 'updated_at'
      const where = []
      const params = []

      if (search) {
        where.push('(CAST(id AS CHAR) LIKE ? OR mobile_number LIKE ? OR pan_number LIKE ? OR reference_id LIKE ? OR remarks LIKE ?)')
        params.push(safeLikeValue(search), safeLikeValue(search), safeLikeValue(search), safeLikeValue(search), safeLikeValue(search))
      }
      if (passMode) {
        where.push('pass_mode = ?')
        params.push(passMode)
      }
      if (isActive === 'true' || isActive === 'false') {
        where.push('is_active = ?')
        params.push(isActive === 'true' ? 1 : 0)
      }
      if (approvedBy) {
        where.push('approved_by LIKE ?')
        params.push(safeLikeValue(approvedBy))
      }
      if (referenceId) {
        where.push('reference_id LIKE ?')
        params.push(safeLikeValue(referenceId))
      }
      if (ruleScope) {
        where.push('rule_scope LIKE ?')
        params.push(safeLikeValue(ruleScope))
      }
      if (engineScope) {
        where.push('engine_scope LIKE ?')
        params.push(safeLikeValue(engineScope))
      }
      if (expired === 'true') where.push('expires_at IS NOT NULL AND expires_at < NOW()')
      if (expired === 'false') where.push('(expires_at IS NULL OR expires_at >= NOW())')
      if (scheduled === 'true') where.push('valid_from IS NOT NULL AND valid_from > NOW()')
      if (scheduled === 'false') where.push('(valid_from IS NULL OR valid_from <= NOW())')
      if (usageExhausted === 'true') where.push('max_usage_count IS NOT NULL AND used_count >= max_usage_count')
      if (usageExhausted === 'false') where.push('(max_usage_count IS NULL OR used_count < max_usage_count)')

      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
      const totalRows = await db.query(`SELECT COUNT(*) AS total FROM bre_pass ${whereSql}`, params)
      const rows = await db.query(
        `SELECT *
         FROM bre_pass
         ${whereSql}
         ORDER BY ${sortBy} ${sortDir}
         LIMIT ? OFFSET ?`,
        [...params, pageSize, offset]
      )
      const mappedRows = rows.map(mapBrePassRow)
      const paged = buildPagedResponse(mappedRows, totalRows[0]?.total || 0, page, pageSize)
      res.json({ success: true, rows: paged.rows, brePasses: paged.rows, pagination: paged })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/bre-pass/:id', async (req, res) => {
    const brePassId = Number(req.params.id)
    if (!Number.isInteger(brePassId) || brePassId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid BRE pass id' })
    }
    try {
      const rows = await db.query('SELECT * FROM bre_pass WHERE id = ? LIMIT 1', [brePassId])
      if (!rows.length) return res.status(404).json({ success: false, message: 'BRE pass not found' })
      res.json({ success: true, brePass: mapBrePassRow(rows[0]) })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/bre-pass', async (req, res) => {
    const payload = normalizeBrePassPayload(req.body || {})
    const validationError = validateBrePassPayload(payload, { isCreate: true })
    if (validationError) {
      return res.status(400).json({ success: false, message: validationError })
    }

    try {
      const result = await db.execute(
        `INSERT INTO bre_pass
         (user_id, mobile_number, pan_number, pass_mode, priority, rule_scope, engine_scope, valid_from, remarks, created_by, approved_by, reference_id, is_active, expires_at, max_usage_count, metadata, conditions_json, decision_override_payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          payload.user_id,
          payload.mobile_number,
          payload.pan_number,
          payload.pass_mode,
          payload.priority,
          payload.rule_scope,
          payload.engine_scope,
          payload.valid_from,
          payload.remarks,
          payload.created_by,
          payload.approved_by,
          payload.reference_id,
          payload.is_active ? 1 : 0,
          payload.expires_at,
          payload.max_usage_count,
          JSON.stringify(payload.metadata || {}),
          payload.conditions_json ? JSON.stringify(payload.conditions_json) : null,
          payload.decision_override_payload ? JSON.stringify(payload.decision_override_payload) : null
        ]
      )
      const rows = await db.query('SELECT * FROM bre_pass WHERE id = ? LIMIT 1', [result.insertId])
      const brePass = mapBrePassRow(rows[0] || {})
      await logAudit(req, payload.created_by || 'System', `bre_pass:${brePass.id}`, 'BRE_PASS_CREATE', { reference_id: brePass.reference_id || null }, null, brePass)
      res.json({ success: true, message: 'BRE pass created', brePass })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/bre-pass/:id', async (req, res) => {
    const brePassId = Number(req.params.id)
    if (!Number.isInteger(brePassId) || brePassId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid BRE pass id' })
    }

    const payload = normalizeBrePassPayload(req.body || {})
    const validationError = validateBrePassPayload(payload)
    if (validationError) {
      return res.status(400).json({ success: false, message: validationError })
    }

    try {
      const beforeRows = await db.query('SELECT * FROM bre_pass WHERE id = ? LIMIT 1', [brePassId])
      if (!beforeRows.length) return res.status(404).json({ success: false, message: 'BRE pass not found' })
      const before = mapBrePassRow(beforeRows[0])

      await db.execute(
        `UPDATE bre_pass
         SET user_id = ?, mobile_number = ?, pan_number = ?, pass_mode = ?, priority = ?, rule_scope = ?, engine_scope = ?,
             valid_from = ?, remarks = ?, created_by = COALESCE(created_by, ?), approved_by = ?, reference_id = ?, is_active = ?,
             expires_at = ?, max_usage_count = ?, metadata = ?, conditions_json = ?, decision_override_payload = ?
         WHERE id = ?`,
        [
          payload.user_id,
          payload.mobile_number,
          payload.pan_number,
          payload.pass_mode,
          payload.priority,
          payload.rule_scope,
          payload.engine_scope,
          payload.valid_from,
          payload.remarks,
          payload.created_by,
          payload.approved_by,
          payload.reference_id,
          payload.is_active ? 1 : 0,
          payload.expires_at,
          payload.max_usage_count,
          JSON.stringify(payload.metadata || {}),
          payload.conditions_json ? JSON.stringify(payload.conditions_json) : null,
          payload.decision_override_payload ? JSON.stringify(payload.decision_override_payload) : null,
          brePassId
        ]
      )

      const afterRows = await db.query('SELECT * FROM bre_pass WHERE id = ? LIMIT 1', [brePassId])
      const brePass = mapBrePassRow(afterRows[0] || {})
      await logAudit(req, String(req.body?.performedBy || payload.created_by || 'System').trim() || 'System', `bre_pass:${brePass.id}`, 'BRE_PASS_UPDATE', { reference_id: brePass.reference_id || null }, before, brePass)
      res.json({ success: true, message: 'BRE pass updated', brePass })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/bre-pass/:id/toggle', async (req, res) => {
    const brePassId = Number(req.params.id)
    if (!Number.isInteger(brePassId) || brePassId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid BRE pass id' })
    }

    const isActive = req.body?.is_active
    if (typeof isActive === 'undefined') {
      return res.status(400).json({ success: false, message: 'is_active is required' })
    }

    try {
      const beforeRows = await db.query('SELECT * FROM bre_pass WHERE id = ? LIMIT 1', [brePassId])
      if (!beforeRows.length) return res.status(404).json({ success: false, message: 'BRE pass not found' })
      const before = mapBrePassRow(beforeRows[0])

      await db.execute('UPDATE bre_pass SET is_active = ? WHERE id = ?', [isActive ? 1 : 0, brePassId])
      const afterRows = await db.query('SELECT * FROM bre_pass WHERE id = ? LIMIT 1', [brePassId])
      const brePass = mapBrePassRow(afterRows[0] || {})
      await logAudit(req, String(req.body?.performedBy || 'System').trim() || 'System', `bre_pass:${brePass.id}`, 'BRE_PASS_TOGGLE', {}, before, brePass)
      res.json({ success: true, message: `BRE pass ${isActive ? 'activated' : 'deactivated'}`, brePass })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/bre-pass/:id/reset-usage', async (req, res) => {
    const brePassId = Number(req.params.id)
    if (!Number.isInteger(brePassId) || brePassId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid BRE pass id' })
    }

    try {
      const beforeRows = await db.query('SELECT * FROM bre_pass WHERE id = ? LIMIT 1', [brePassId])
      if (!beforeRows.length) return res.status(404).json({ success: false, message: 'BRE pass not found' })
      const before = mapBrePassRow(beforeRows[0])

      await db.execute(
        `UPDATE bre_pass
         SET used_count = 0,
             last_used_at = NULL
         WHERE id = ?`,
        [brePassId]
      )

      const afterRows = await db.query('SELECT * FROM bre_pass WHERE id = ? LIMIT 1', [brePassId])
      const brePass = mapBrePassRow(afterRows[0] || {})
      await logAudit(req, String(req.body?.performedBy || 'System').trim() || 'System', `bre_pass:${brePass.id}`, 'BRE_PASS_RESET_USAGE', {}, before, brePass)
      res.json({ success: true, message: 'BRE pass usage reset', brePass })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/bre-config', async (_req, res) => {
    try {
      const config = await getBreRuleConfigFromDb()
      const settings = Object.entries(BRE_SETTING_DEFINITIONS).map(([key, definition]) => ({
        key,
        value: config[key],
        valueType: definition.valueType,
        description: definition.description
      }))
      res.json({ success: true, config, settings })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/bre-config', async (req, res) => {
    const updates = req.body?.config && typeof req.body.config === 'object' ? req.body.config : null
    const performedBy = String(req.body?.performedBy || 'System').trim()
    if (!updates || !Object.keys(updates).length) {
      return res.status(400).json({ success: false, message: 'config object is required' })
    }

    try {
      const beforeConfig = await getBreRuleConfigFromDb()
      for (const [key, rawValue] of Object.entries(updates)) {
        const normalizedValue = normalizeBreSettingValue(key, rawValue)
        await db.execute(
          `UPDATE bre_rule_settings
           SET setting_value = ?, updated_by = ?
           WHERE setting_key = ?`,
          [normalizedValue, performedBy || 'System', key]
        )
      }
      const afterConfig = await getBreRuleConfigFromDb()
      await logAudit(req, performedBy || 'System', 'BRE_RULE_ENGINE', 'UPDATE_BRE_CONFIG', { updatedKeys: Object.keys(updates) }, beforeConfig, afterConfig)
      res.json({ success: true, message: 'BRE configuration updated', config: afterConfig })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/runtime-feature-config', async (_req, res) => {
    try {
      const config = await getRuntimeFeatureConfigFromDb()
      const settings = Object.entries(RUNTIME_FEATURE_SETTING_DEFINITIONS).map(([key, definition]) => ({
        key,
        value: config[key],
        valueType: definition.valueType,
        description: definition.description
      }))
      res.json({ success: true, config, settings })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/runtime-feature-config', async (req, res) => {
    const updates = req.body?.config && typeof req.body.config === 'object' ? req.body.config : null
    const performedBy = String(req.body?.performedBy || 'System').trim()
    if (!updates || !Object.keys(updates).length) {
      return res.status(400).json({ success: false, message: 'config object is required' })
    }

    try {
      const beforeConfig = await getRuntimeFeatureConfigFromDb()
      for (const [key, rawValue] of Object.entries(updates)) {
        const normalizedValue = normalizeRuntimeFeatureSettingValue(key, rawValue)
        await db.execute(
          `UPDATE runtime_feature_settings
           SET setting_value = ?, updated_by = ?
           WHERE setting_key = ?`,
          [normalizedValue, performedBy || 'System', key]
        )
      }
      const afterConfig = await getRuntimeFeatureConfigFromDb()
      await logAudit(req, performedBy || 'System', 'RUNTIME_FEATURES', 'UPDATE_RUNTIME_FEATURE_CONFIG', { updatedKeys: Object.keys(updates) }, beforeConfig, afterConfig)
      res.json({ success: true, message: 'Runtime feature configuration updated', config: afterConfig })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/rate-limit-config', async (_req, res) => {
    try {
      const config = await refreshRateLimitSettingsCache(true)
      const settings = Object.entries(RATE_LIMIT_SETTING_DEFINITIONS).map(([key, definition]) => ({
        key,
        value: config[key],
        valueType: definition.valueType,
        category: definition.category,
        description: definition.description,
        min: definition.min ?? null
      }))
      res.json({ success: true, config, settings, database: ADMIN_DB_NAME })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/rate-limit-config', async (req, res) => {
    const updates = req.body?.config && typeof req.body.config === 'object' ? req.body.config : null
    const performedBy = String(req.body?.performedBy || 'System').trim()
    if (!updates || !Object.keys(updates).length) {
      return res.status(400).json({ success: false, message: 'config object is required' })
    }

    try {
      const beforeConfig = await refreshRateLimitSettingsCache(true)
      for (const [key, rawValue] of Object.entries(updates)) {
        const normalizedValue = normalizeRateLimitSettingValue(key, rawValue)
        await db.executeOnDatabase(
          ADMIN_DB_NAME,
          `UPDATE rate_limit_settings
           SET setting_value = ?, updated_by = ?
           WHERE setting_key = ?`,
          [normalizedValue, performedBy || 'System', key]
        )
      }
      const afterConfig = await refreshRateLimitSettingsCache(true)
      await logAudit(
        req,
        performedBy || 'System',
        'RATE_LIMITER',
        'UPDATE_RATE_LIMIT_CONFIG',
        { updatedKeys: Object.keys(updates), database: ADMIN_DB_NAME },
        beforeConfig,
        afterConfig
      )
      res.json({ success: true, message: 'Rate limit configuration updated', config: afterConfig, database: ADMIN_DB_NAME })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/kiosks', async (req, res) => {
    try {
      const { page, pageSize, offset } = getPaginationQuery(req)
      const search = String(req.query.search || '').trim()
      const sortDir = String(req.query.sortDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC'
      const allowedSort = { installed_at: 'installed_at', kiosk_uuid: 'kiosk_uuid', city: 'city' }
      const sortBy = allowedSort[req.query.sortBy] || 'installed_at'
      const where = []
      const params = []
      if (search) {
        where.push('(kiosk_uuid LIKE ? OR city LIKE ? OR state LIKE ? OR landmark LIKE ?)')
        params.push(safeLikeValue(search), safeLikeValue(search), safeLikeValue(search), safeLikeValue(search))
      }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
      const totalRows = await db.query(`SELECT COUNT(*) AS total FROM kiosks ${whereSql}`, params)
      const results = await db.query(
        `SELECT *,
                CASE
                    WHEN last_heartbeat_at IS NOT NULL
                     AND last_heartbeat_at >= DATE_SUB(NOW(), INTERVAL 5 MINUTE)
                    THEN TRUE
                    ELSE FALSE
                END AS is_online
         FROM kiosks ${whereSql} ORDER BY ${sortBy} ${sortDir} LIMIT ? OFFSET ?`,
        [...params, pageSize, offset]
      )
      const paged = buildPagedResponse(results, totalRows[0]?.total || 0, page, pageSize)
      res.json({ success: true, kiosks: paged.rows, rows: paged.rows, pagination: paged })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/applications', async (req, res) => {
    try {
      const { page, pageSize, offset } = getPaginationQuery(req)
      const search = String(req.query.search || '').trim()
      const status = String(req.query.status || '').trim().toUpperCase()
      const sortDir = String(req.query.sortDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC'
      const allowedSort = { applied_at: 'la.applied_at', loan_amount: 'la.loan_amount', application_status: 'la.application_status' }
      const sortBy = allowedSort[req.query.sortBy] || 'la.applied_at'
      const where = []
      const params = []
      if (search) {
        where.push('(u.full_name LIKE ? OR u.mobile_number LIKE ? OR la.bank_name LIKE ?)')
        params.push(safeLikeValue(search), safeLikeValue(search), safeLikeValue(search))
      }
      if (status) {
        where.push('la.application_status = ?')
        params.push(status)
      }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
      const totalRows = await db.query(
        `SELECT COUNT(*) AS total
         FROM loan_applications la
         LEFT JOIN users u ON la.user_id = u.id
         ${whereSql}`,
        params
      )
      const sql = `
          SELECT la.*, u.full_name, u.mobile_number 
          FROM loan_applications la 
          LEFT JOIN users u ON la.user_id = u.id 
          ${whereSql}
          ORDER BY ${sortBy} ${sortDir}
          LIMIT ? OFFSET ?
      `
      const results = await db.query(sql, [...params, pageSize, offset])
      const normalizedRows = results.map((row) => {
        const applicationStatus = String(row.application_status || '').trim().toUpperCase()
        const isDisbursed = applicationStatus === 'DISBURSED'
        const sanctionedAmount = Number(row.loan_amount || 0)
        const tenureMonths = Number(row.tenure_months || 0)

        return {
          ...row,
          is_disbursed: isDisbursed,
          is_pre_disbursal: !isDisbursed,
          sanctioned_amount: sanctionedAmount,
          tentative_tenure_months: tenureMonths > 0 ? tenureMonths : null,
          // Final financials should only exist after disbursement.
          disbursed_amount: isDisbursed ? sanctionedAmount : null,
          repayment_date: isDisbursed ? (row.repayment_date || null) : null,
          collection_amount: isDisbursed ? sanctionedAmount : null,
          outstanding_amount: isDisbursed ? sanctionedAmount : null,
          interest_amount: isDisbursed ? Number(row.total_interest_charge || 0) : null,
          penalty_amount: isDisbursed ? Number(row.penalty_amount || 0) : null
        }
      })
      const paged = buildPagedResponse(normalizedRows, totalRows[0]?.total || 0, page, pageSize)
      res.json({ success: true, applications: paged.rows, rows: paged.rows, pagination: paged })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/bulk', async (req, res) => {
    const { adminIds, action, payload, performedBy } = req.body
    if (!Array.isArray(adminIds) || adminIds.length === 0) {
      return res.status(400).json({ success: false, message: 'adminIds array is required' })
    }
    const ids = adminIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)
    if (!ids.length) return res.status(400).json({ success: false, message: 'No valid admin IDs' })
    try {
      const placeholders = ids.map(() => '?').join(',')
      const targets = await db.query(`SELECT id, username, role, permissions, is_active, expires_at, session_version FROM admins WHERE id IN (${placeholders})`, ids)
      const targetMap = new Map(targets.map((t) => [t.id, t]))
      const applied = []

      for (const id of ids) {
        const current = targetMap.get(id)
        if (!current || current.username === 'superadmin') continue
        let updateSql = null
        let updateParams = []
        const before = current
        let after = {}

        if (action === 'ACTIVATE') {
          updateSql = 'UPDATE admins SET is_active = 1 WHERE id = ?'
          updateParams = [id]
          after = { is_active: 1 }
        } else if (action === 'DEACTIVATE') {
          updateSql = 'UPDATE admins SET is_active = 0 WHERE id = ?'
          updateParams = [id]
          after = { is_active: 0 }
        } else if (action === 'SET_EXPIRY') {
          updateSql = 'UPDATE admins SET expires_at = ? WHERE id = ?'
          updateParams = [payload?.expires_at || null, id]
          after = { expires_at: payload?.expires_at || null }
        } else if (action === 'REVOKE_SESSIONS') {
          updateSql = 'UPDATE admins SET session_version = session_version + 1 WHERE id = ?'
          updateParams = [id]
          after = { session_version: (current.session_version || 1) + 1 }
        } else if (action === 'GRANT_MODULE' || action === 'REVOKE_MODULE') {
          const moduleKey = String(payload?.module || '').trim()
          if (!moduleKey) continue
          let perms = {}
          try { perms = typeof current.permissions === 'string' ? JSON.parse(current.permissions) : (current.permissions || {}) } catch (_e) { perms = {} }
          perms[moduleKey] = action === 'GRANT_MODULE'
          updateSql = 'UPDATE admins SET permissions = ? WHERE id = ?'
          updateParams = [JSON.stringify(perms), id]
          after = { permissions: perms }
        } else {
          return res.status(400).json({ success: false, message: 'Unsupported bulk action' })
        }

        await db.execute(updateSql, updateParams)
        await logAudit(req, performedBy || 'System', current.username, `BULK_${action}`, { adminIds: ids, payload: payload || {} }, before, after)
        applied.push(id)
      }

      res.json({ success: true, message: `Bulk action ${action} applied`, appliedCount: applied.length, appliedIds: applied })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/reports', async (req, res) => {
    try {
      const rangeDays = Math.min(90, Math.max(7, parseInteger(req.query.rangeDays, 30)))

      const applicationSeries = await db.query(
        `SELECT DATE(applied_at) AS day, COUNT(*) AS count
         FROM loan_applications
         WHERE applied_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
         GROUP BY DATE(applied_at)
         ORDER BY day ASC`,
        [rangeDays]
      )
      const otpDropoffSeries = await db.query(
        `SELECT DATE(o.created_at) AS day, COUNT(DISTINCT o.mobile_number) AS count
         FROM otps o
         LEFT JOIN users u ON u.mobile_number = o.mobile_number
         WHERE o.created_at >= DATE_SUB(NOW(), INTERVAL ? DAY) AND u.id IS NULL
         GROUP BY DATE(o.created_at)
         ORDER BY day ASC`,
        [rangeDays]
      )
      const kioskPerformance = await db.query(
        `SELECT k.kiosk_uuid, k.city, COUNT(la.id) AS applications, COALESCE(SUM(la.loan_amount), 0) AS total_amount
         FROM kiosks k
         LEFT JOIN loan_applications la ON la.initiated_at_kiosk_id = k.id
            AND la.applied_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
         GROUP BY k.id, k.kiosk_uuid, k.city
         ORDER BY applications DESC
         LIMIT 20`,
        [rangeDays]
      )
      const adminActivity = await db.query(
        `SELECT performed_by, action, COUNT(*) AS count
         FROM admin_audit_logs
         WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
         GROUP BY performed_by, action
         ORDER BY count DESC
         LIMIT 100`,
        [rangeDays]
      )

      res.json({
        success: true,
        rangeDays,
        reports: {
          applicationSeries,
          otpDropoffSeries,
          kioskPerformance,
          adminActivity
        }
      })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/reports/export.csv', async (req, res) => {
    try {
      const rangeDays = Math.min(90, Math.max(7, parseInteger(req.query.rangeDays, 30)))
      const type = String(req.query.type || 'applications')
      let rows = []
      if (type === 'applications') {
        rows = await db.query(
          `SELECT DATE(applied_at) AS day, COUNT(*) AS applications
           FROM loan_applications
           WHERE applied_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
           GROUP BY DATE(applied_at)
           ORDER BY day ASC`,
          [rangeDays]
        )
      } else if (type === 'otp-dropoff') {
        rows = await db.query(
          `SELECT DATE(o.created_at) AS day, COUNT(DISTINCT o.mobile_number) AS otp_dropoff
           FROM otps o
           LEFT JOIN users u ON u.mobile_number = o.mobile_number
           WHERE o.created_at >= DATE_SUB(NOW(), INTERVAL ? DAY) AND u.id IS NULL
           GROUP BY DATE(o.created_at)
           ORDER BY day ASC`,
          [rangeDays]
        )
      } else if (type === 'kiosk') {
        rows = await db.query(
          `SELECT k.kiosk_uuid, k.city, COUNT(la.id) AS applications, COALESCE(SUM(la.loan_amount), 0) AS total_amount
           FROM kiosks k
           LEFT JOIN loan_applications la ON la.initiated_at_kiosk_id = k.id
              AND la.applied_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
           GROUP BY k.id, k.kiosk_uuid, k.city
           ORDER BY applications DESC`,
          [rangeDays]
        )
      } else {
        rows = await db.query(
          `SELECT performed_by, action, COUNT(*) AS count
           FROM admin_audit_logs
           WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
           GROUP BY performed_by, action
           ORDER BY count DESC`,
          [rangeDays]
        )
      }
      const csv = toCsv(rows)
      res.setHeader('Content-Type', 'text/csv; charset=utf-8')
      res.setHeader('Content-Disposition', `attachment; filename="admin-report-${type}-${Date.now()}.csv"`)
      res.send(csv)
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  // ─── Offer Decision Audit Logs ────────────────────────────────────────────
  app.get('/api/admin/offer-decision-audit-logs', requireAdminAuth, async (req, res) => {
    try {
      const page     = Math.max(1, parseInt(req.query.page     || '1', 10))
      const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize || '25', 10)))
      const offset   = (page - 1) * pageSize
      const search   = String(req.query.search   || '').trim()
      const decision = String(req.query.decision || '').trim().toUpperCase() // APPROVED | DECLINED | ALL
      const sortBy   = ['created_at', 'offered_amount', 'credit_score', 'id'].includes(req.query.sortBy)
        ? req.query.sortBy : 'created_at'
      const sortDir  = req.query.sortDir === 'ASC' ? 'ASC' : 'DESC'

      const conditions = []
      const params     = []

      if (search) {
        conditions.push('(mobile_number LIKE ? OR pan_number LIKE ? OR segment_code LIKE ? OR product_code LIKE ? OR rule_code LIKE ?)')
        const like = `%${search}%`
        params.push(like, like, like, like, like)
      }
      if (decision === 'APPROVED') {
        conditions.push('approved = 1')
      } else if (decision === 'DECLINED') {
        conditions.push('approved = 0')
      }

      const whereSql = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''

      const [countRows, rows] = await Promise.all([
        db.query(`SELECT COUNT(*) AS total FROM offer_decision_audit_logs ${whereSql}`, params),
        db.query(
          `SELECT id, user_id, mobile_number, pan_number, source_context, engine_version,
                  approved, offered_amount, decision_status, rule_code, reason,
                  decision_basis_summary, decision_explanation_title, decision_explanation_text,
                  decision_method, decision_signal_summary, segment_code, product_code,
                  credit_score, salary_amount, salary_source, salary_detection_mode,
                  metadata,
                  JSON_EXTRACT(underwriting_snapshot, '$.salaryMonthlyBreakdown') AS salary_monthly_breakdown,
                  JSON_UNQUOTE(JSON_EXTRACT(underwriting_snapshot, '$.inferredEmployerName')) AS salary_employer_name,
                  created_at
           FROM offer_decision_audit_logs
           ${whereSql}
           ORDER BY ${sortBy} ${sortDir}
           LIMIT ? OFFSET ?`,
          [...params, pageSize, offset]
        )
      ])

      res.json({
        success: true,
        total: Number(countRows[0]?.total || 0),
        page,
        pageSize,
        rows: rows.map(r => ({
          ...r,
          metadata: parseJsonSafely(r.metadata, {}) || {},
          // Only the salary breakdown is pulled out of the snapshot: the full snapshot
          // would bloat every row of a list endpoint.
          salary_monthly_breakdown: parseJsonSafely(r.salary_monthly_breakdown, null),
          approved: Boolean(r.approved),
          offered_amount: Number(r.offered_amount || 0),
          credit_score: r.credit_score != null ? Number(r.credit_score) : null,
          salary_amount: r.salary_amount != null ? Number(r.salary_amount) : null
        }))
      })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })
}

module.exports = {
  registerAdminRoutes
}
