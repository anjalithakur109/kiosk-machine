/**
 * Auth and OTP routes.
 *
 * Purpose:
 * - handle signup, mobile OTP, email OTP, and OTP-based login
 * - keep rate limiting and account-linking behavior unchanged
 * - move the auth journey out of `server.js`
 */

function registerAuthRoutes(app, deps) {
  const {
    db,
    fetchImpl,
    resolveKioskId,
    getClientIp,
    logOtpEvent,
    hitRateLimit,
    getConfiguredRateLimitNumber,
    buildSmsProviderConfig,
    getOtpSmsConfig,
    dispatchSms,
    isSmsSuccess,
    ALLOW_MOCK_OTP,
    normalizePan,
    EMAIL_REGEX,
    PAN_REGEX,
    sendEmailOtp,
    getLockState,
    noteAuthFailure,
    clearAuthFailures,
    normalizeMobileForComparison,
    PAN_MOBILE_MISMATCH_MESSAGE,
    getSavedPanVerification,
    savePanVerificationToDb,
    extractPanLinkedMobile,
    verifyPanWithDigitap,
    buildVerifiedFullName,
    updateUserRecordSafely,
    fetchAndStoreCrifCreditReportService,
    CRIF_API_URL,
    CRIF_CUSTOMER_ID,
    CRIF_PRODUCT_TYPE,
    CRIF_PRODUCT_VER,
    CRIF_PASSWORD,
    CRIF_USER_ID,
    CRIF_CACHE_HOURS,
    buildCrifRequestPayload,
    sanitizeCrifResponsePayloadForStorage,
    detectAndDecodeEmbeddedReport,
    findFirstNumericByKey,
    parseNumberLike,
    getBreRuleConfigFromDb,
    getLatestCamsSalaryProfile,
    queryWebhookDb,
    parseJsonObject,
    buildCamsProcessedDataModel,
    buildCamsSalaryProfile,
    ACTIVE_BRE_ENGINE_VERSION,
    getRecentCamsSalarySignal,
    deriveCrifUnderwritingSignals,
    buildFinncubeUnderwritingSnapshot,
    evaluateEligibilityDecision,
    findActiveBrePass,
    applyBrePassToUnderwritingSnapshot,
    applyBrePassToDecision,
    normalizeFinalOfferDecision,
    noteBrePassUsage,
    insertOfferDecisionAuditLog,
    getFriendlyDecisionReason,
    issueUserAccessToken,
    buildSanctionLetterViewUrl,
    buildSanctionLetterDownloadUrl,
    DIGITAP_PAN_CACHE_HOURS
  } = deps
  let otpUsageCountSupported = null
  const TROUBLE_LOGIN_ALLOWED_EMAIL_SUFFIXES = ['.com', '.in', '.ai', '.online', '.co.in']
  const DEMO_DISBURSAL_MOBILE = '9000000001'
  const DEMO_DISBURSAL_PAN = 'ABCDE1234F'
  const DEMO_DISBURSAL_OTP = '1234'
  const DEMO_DISBURSAL_AMOUNT = 50000
  const MOBILE_ALREADY_LINKED_TO_DIFFERENT_PAN_MESSAGE = 'This mobile number is already linked to a different PAN number.'
  const PAN_ALREADY_LINKED_TO_DIFFERENT_MOBILE_MESSAGE = 'This PAN number is already linked to a different mobile number.'
  const PLACEHOLDER_USER_NAMES = new Set([
    'NEW USER',
    'DEMO USER',
    'CUSTOMER',
    'UNKNOWN',
    'NA',
    'N/A'
  ])

  function buildAaPendingCurrentOfferDecision({ sourceContext = 'unknown' } = {}) {
    const processingMessage = 'Your bank data is being verified. This usually takes a few seconds.'
    return {
      approved: false,
      isEligible: false,
      amount: 0,
      offeredAmount: 0,
      decisionStatus: 'PENDING',
      ruleCode: 'AA_PENDING',
      reason: 'Waiting for AA data before final offer',
      displayReason: processingMessage,
      decisionExplanationTitle: 'Verifying bank data',
      decisionExplanation: processingMessage,
      decisionMethod: 'PENDING_AA',
      decisionSignalSummary: `AA salary verification is still pending for ${sourceContext}.`,
      segmentCode: null,
      productCode: null,
      pricing: null,
      maxTenureDays: null,
      salaryAmount: null,
      salarySource: null,
      salaryDetectionMode: null
    }
  }

  function normalizeOfferDecisionSafely(decision = {}, context = {}) {
    const normalizedDecision = decision && typeof decision === 'object' ? decision : {}
    try {
      if (typeof normalizeFinalOfferDecision === 'function') {
        return normalizeFinalOfferDecision(normalizedDecision, context)
      }
      const rawAmount = Number(normalizedDecision?.amount ?? normalizedDecision?.offeredAmount ?? 0)
      const amount = Number.isFinite(rawAmount) && rawAmount > 0 ? rawAmount : 0
      const approved = Boolean(normalizedDecision?.approved) && amount > 0
      return {
        ...normalizedDecision,
        approved,
        isEligible: approved,
        amount,
        offeredAmount: amount,
        decisionStatus: approved
          ? 'APPROVED'
          : (String(normalizedDecision?.decisionStatus || '').trim().toUpperCase() || 'DECLINED'),
        decisionExplanationTitle: normalizedDecision.decisionExplanationTitle || null,
        decisionExplanation: normalizedDecision.decisionExplanation
          || normalizedDecision.reason
          || 'Could not evaluate current offer right now',
        decisionMethod: normalizedDecision.decisionMethod || 'RULE_EVALUATION',
        decisionSignalSummary: normalizedDecision.decisionSignalSummary || null,
        manualSalaryAccountMessage: String(context?.underwritingSnapshot?.manualSalaryAccountMessage || '').trim() || null,
        fallbackFromAaToCrif: Boolean(context?.underwritingSnapshot?.fallbackFromAaToCrif),
        maxAllowedLoanAmount: normalizedDecision.maxAllowedLoanAmount || null
      }
    } catch (error) {
      console.error('Current offer normalization error:', error.message)
      const rawAmount = Number(normalizedDecision?.amount ?? normalizedDecision?.offeredAmount ?? 0)
      const amount = Number.isFinite(rawAmount) && rawAmount > 0 ? rawAmount : 0
      const approved = Boolean(normalizedDecision?.approved) && amount > 0
      return {
        ...normalizedDecision,
        approved,
        isEligible: approved,
        amount,
        offeredAmount: amount,
        decisionStatus: approved
          ? 'APPROVED'
          : (String(normalizedDecision?.decisionStatus || '').trim().toUpperCase() || 'DECLINED')
      }
    }
  }

  function isDemoDisbursalCredential({ mobile, otp }) {
    return String(mobile || '').trim() === DEMO_DISBURSAL_MOBILE
      && String(otp || '').trim() === DEMO_DISBURSAL_OTP
  }

  function isMeaningfulUserName(value) {
    const normalized = String(value || '')
      .trim()
      .replace(/\s+/g, ' ')
      .toUpperCase()
    return Boolean(normalized) && !PLACEHOLDER_USER_NAMES.has(normalized)
  }

  function buildDemoDisbursalUser() {
    return {
      id: 'demo-disbursal-user',
      full_name: 'Demo Disbursal User',
      mobile_number: DEMO_DISBURSAL_MOBILE,
      pan_number: DEMO_DISBURSAL_PAN,
      email: 'demo.disbursal@finncube.test',
      marketing_limit: DEMO_DISBURSAL_AMOUNT,
      loan_target: DEMO_DISBURSAL_AMOUNT,
      cibil_score: 760,
      current_offer: {
        offeredAmount: DEMO_DISBURSAL_AMOUNT,
        amount: DEMO_DISBURSAL_AMOUNT,
        isEligible: true,
        decisionStatus: 'APPROVED',
        ruleCode: 'DEMO_DISBURSAL_FLOW',
        reason: 'Demo credentials for kiosk disbursal page',
        displayReason: 'Demo disbursal journey unlocked.',
        pricing: {
          interestPerDay: 1,
          processingFeePercent: 10,
          gstApplicable: true
        },
        maxTenureDays: 30
      }
    }
  }

  function buildPanAddressDisplay(panResult = {}) {
    const address = panResult?.address_json || panResult?.address || {}
    if (typeof address === 'string') {
      return String(address || '').trim() || null
    }
    if (!address || typeof address !== 'object') return null
    const parts = [
      address.address,
      address.line1,
      address.line2,
      address.city,
      address.district,
      address.state,
      address.pincode,
      address.country,
      address.raw
    ].map((item) => String(item || '').trim()).filter(Boolean)
    return parts.length ? parts.join(', ') : null
  }

  function hasMeaningfulSanctionLetterHtml(html) {
    return Boolean(String(html || '').trim())
  }

  const buildLatestSanctionLetterUrls = (loanId) => {
    const normalizedLoanId = String(loanId || '').trim()
    return {
      viewUrl: normalizedLoanId && typeof buildSanctionLetterViewUrl === 'function'
        ? buildSanctionLetterViewUrl(normalizedLoanId)
        : null,
      downloadUrl: normalizedLoanId && typeof buildSanctionLetterDownloadUrl === 'function'
        ? buildSanctionLetterDownloadUrl(normalizedLoanId)
        : null
    }
  }

  async function getLatestSanctionLetterSummary({ userId, mobile }) {
    const rows = await db.query(
      `SELECT loan_id, customer_name, customer_address, date_of_birth, email, mobile_number, pan_number, aadhaar_last4,
              sanctioned_amount, processing_fee, gst_amount, final_disbursement, tenure_days, selected_tenure_days, disbursed_at,
              total_interest_charge, total_repayment_amount, repayment_date, bank_name, account_last4, ifsc_code,
              sanction_letter_html, sanction_letter_sent_at, created_at
       FROM loan_journeys
       WHERE (user_id = ? OR mobile_number = ?)
         AND (UPPER(COALESCE(stage, '')) = 'DISBURSED' OR (sanction_letter_html IS NOT NULL AND TRIM(sanction_letter_html) <> ''))
       ORDER BY created_at DESC, id DESC
       LIMIT 10`,
      [userId || null, mobile]
    )

    const latestJourney = rows.find((row) => hasMeaningfulSanctionLetterHtml(row?.sanction_letter_html)) || rows[0] || null
    if (!latestJourney) return null

    let html = String(latestJourney.sanction_letter_html || '').trim()
    if (!html) {
      const documentRows = await db.query(
        `SELECT sld.loan_id, sld.sanction_letter_html, sld.generated_at AS sanction_letter_sent_at
         FROM sanction_letter_documents sld
         INNER JOIN loan_journeys lj ON lj.loan_id = sld.loan_id
         WHERE (sld.user_id = ? OR lj.user_id = ?)
           AND (UPPER(COALESCE(lj.stage, '')) = 'DISBURSED' OR (sld.sanction_letter_html IS NOT NULL AND TRIM(sld.sanction_letter_html) <> ''))
         ORDER BY sld.updated_at DESC, sld.id DESC
         LIMIT 1`,
        [userId || null, userId || null]
      )
      const docRow = documentRows[0] || null
      if (docRow && hasMeaningfulSanctionLetterHtml(docRow.sanction_letter_html)) {
        html = String(docRow.sanction_letter_html || '').trim()
      }
    }

    const urls = buildLatestSanctionLetterUrls(latestJourney.loan_id)

    return {
      loanId: latestJourney.loan_id || null,
      customerName: latestJourney.customer_name || null,
      sanctionedAmount: latestJourney.sanctioned_amount ?? null,
      finalDisbursement: latestJourney.final_disbursement ?? null,
      repaymentDate: latestJourney.repayment_date || null,
      html: html || null,
      sentAt: latestJourney.sanction_letter_sent_at || null,
      viewUrl: urls.viewUrl,
      downloadUrl: urls.downloadUrl
    }
  }

  async function getSafeLatestSanctionLetterSummary(args) {
    try {
      return await getLatestSanctionLetterSummary(args)
    } catch (error) {
      console.error('Sanction letter summary lookup error:', error.message)
      return null
    }
  }

  function buildPanVerificationFromStoredRow(row = {}, fallbackPan = null) {
    const panNumber = normalizePan(row.pan || fallbackPan || '')
    if (!panNumber) return null

    let responsePayload = null
    try {
      responsePayload = typeof row.response_payload === 'string'
        ? JSON.parse(row.response_payload)
        : row.response_payload
    } catch (_error) {
      responsePayload = null
    }

    let storedAddress = row.address_json || {}
    if (typeof storedAddress === 'string') {
      try {
        storedAddress = JSON.parse(storedAddress)
      } catch (_error) {
        storedAddress = { raw: storedAddress }
      }
    }

    const cachedResult = responsePayload?.result && typeof responsePayload.result === 'object'
      ? { ...responsePayload.result }
      : {
          pan: panNumber,
          pan_type: row.pan_type || null,
          fullname: row.fullname || null,
          first_name: row.first_name || null,
          middle_name: row.middle_name || null,
          last_name: row.last_name || null,
          gender: row.gender || null,
          aadhaar_number: row.aadhaar_number || null,
          aadhaar_linked: typeof row.aadhaar_linked === 'boolean' ? row.aadhaar_linked : row.aadhaar_linked === 1,
          dob: row.dob || null,
          mobile: row.mobile || row.mobile_number || null,
          email: row.email || null,
          address_json: storedAddress || {},
          address: storedAddress || {}
        }

    cachedResult.pan = panNumber
    cachedResult.mobile = cachedResult.mobile || row.mobile_number || null
    cachedResult.address_json = cachedResult.address_json || storedAddress || {}
    cachedResult.address = cachedResult.address || cachedResult.address_json || {}

    return {
      isValid: true,
      fromCache: true,
      clientRefNum: row.client_ref_num || null,
      responseJson: responsePayload
        ? {
            ...responsePayload,
            result: cachedResult
          }
        : {
            result_code: row.api_result_code || 101,
            request_id: row.request_id || null,
            client_ref_num: row.client_ref_num || null,
            result: cachedResult
          }
    }
  }

  function buildPanVerificationFromManualPan({ panNumber, mobile, name = null }) {
    const normalizedPan = normalizePan(panNumber || '')
    if (!normalizedPan) return null

    const normalizedMobile = normalizeMobileForComparison(mobile)
    const normalizedName = String(name || '').trim() || null
    return {
      isValid: true,
      fromCache: false,
      clientRefNum: null,
      responseJson: {
        result_code: 101,
        request_id: null,
        client_ref_num: null,
        result: {
          pan: normalizedPan,
          fullname: normalizedName,
          first_name: normalizedName ? normalizedName.split(/\s+/)[0] : null,
          middle_name: null,
          last_name: normalizedName ? normalizedName.split(/\s+/).slice(1).join(' ') || null : null,
          gender: null,
          aadhaar_number: null,
          aadhaar_linked: null,
          dob: null,
          mobile: normalizedMobile || null,
          email: null,
          address_json: {},
          address: {}
        }
      }
    }
  }

  async function findUsersByMobileVariants(mobile) {
    const normalizedMobile = normalizeMobileForComparison(mobile)
    const rawMobile = String(mobile || '').trim()
    const candidates = [...new Set([normalizedMobile, rawMobile].filter(Boolean))]

    for (const candidate of candidates) {
      const rows = await db.query(
        `SELECT *
         FROM users
         WHERE mobile_number = ?
         ORDER BY id ASC`,
        [candidate]
      )
      if (rows.length) return rows
    }

    if (normalizedMobile) {
      const rows = await db.query(
        `SELECT *
         FROM users
         WHERE mobile_number LIKE ?
         ORDER BY id ASC`,
        [`%${normalizedMobile}`]
      )
      if (rows.length) return rows
    }

    return []
  }

  async function findUserIdentityConflict({ mobile, panNumber }) {
    const normalizedMobile = normalizeMobileForComparison(mobile)
    const normalizedPan = normalizePan(panNumber || '')

    if (!normalizedMobile && !normalizedPan) return null

    const mobileRows = normalizedMobile ? await findUsersByMobileVariants(normalizedMobile) : []

    for (const row of mobileRows) {
      const existingPan = normalizePan(row.pan_number || '')
      if (normalizedPan && existingPan && existingPan !== normalizedPan) {
        return {
          message: MOBILE_ALREADY_LINKED_TO_DIFFERENT_PAN_MESSAGE,
          conflictType: 'mobile',
          row
        }
      }
    }

    const panRows = normalizedPan
      ? await db.query(
          `SELECT id, full_name, mobile_number, pan_number
           FROM users
           WHERE pan_number = ?
           ORDER BY id ASC`,
          [normalizedPan]
        )
      : []

    for (const row of panRows) {
      const existingMobile = normalizeMobileForComparison(row.mobile_number || '')
      if (normalizedMobile && existingMobile && existingMobile !== normalizedMobile) {
        return {
          message: PAN_ALREADY_LINKED_TO_DIFFERENT_MOBILE_MESSAGE,
          conflictType: 'pan',
          row
        }
      }
    }

    return null
  }

  async function hasOtpUsageCountColumn() {
    if (otpUsageCountSupported !== null) return otpUsageCountSupported

    try {
      const rows = await db.query(
        `SELECT 1 AS has_column
         FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'otps'
           AND COLUMN_NAME = 'usage_count'
         LIMIT 1`
      )
      otpUsageCountSupported = rows.length > 0
    } catch (error) {
      console.warn('OTP schema check failed, falling back to legacy is_used flow:', error.message)
      otpUsageCountSupported = false
    }

    return otpUsageCountSupported
  }

  async function markLoginOtpAsUsed(otpId) {
    if (!otpId) return

    const otpHasUsageCount = await hasOtpUsageCountColumn()
    if (otpHasUsageCount) {
      await db.execute(
        'UPDATE otps SET usage_count = usage_count + 1, is_used = CASE WHEN usage_count + 1 >= 2 THEN TRUE ELSE FALSE END WHERE id = ?',
        [otpId]
      )
      return
    }

    await db.execute('UPDATE otps SET is_used = TRUE WHERE id = ?', [otpId])
  }

  async function resolveStoredPanVerificationForLogin({ mobile, userId = null, knownPanNumbers = [] } = {}) {
    const candidatePanNumbers = knownPanNumbers
      .map((value) => normalizePan(value))
      .filter(Boolean)

    for (const candidatePan of candidatePanNumbers) {
      const cached = await getSavedPanVerification(candidatePan, Number.isFinite(userId) ? userId : null, mobile)
      if (cached) {
        const normalizedResult = {
          ...(cached.responseJson?.result || {}),
          pan: normalizePan(cached.responseJson?.result?.pan || candidatePan),
          address_json: cached.responseJson?.result?.address_json || cached.responseJson?.result?.address || {},
          address: cached.responseJson?.result?.address || cached.responseJson?.result?.address_json || {}
        }
        return {
          ...cached,
          responseJson: {
            ...(cached.responseJson || {}),
            result: normalizedResult
          }
        }
      }
    }

    const normalizedMobile = normalizeMobileForComparison(mobile)
    const cacheHours = Number.isFinite(DIGITAP_PAN_CACHE_HOURS) ? DIGITAP_PAN_CACHE_HOURS : 15 * 24
    const cutoff = new Date(Date.now() - (cacheHours * 60 * 60 * 1000))
    const mobileUserRows = await db.query(
      `SELECT *
       FROM pan_details
       WHERE (mobile_number = ?
          OR (? IS NOT NULL AND user_id = ?))
          AND verified_at >= ?
       ORDER BY verified_at DESC, id DESC
       LIMIT 1`,
      [normalizedMobile || mobile, Number.isFinite(userId) ? userId : null, Number.isFinite(userId) ? userId : null, cutoff]
    )
    const mobileRow = mobileUserRows[0] || null
    if (mobileRow) {
      const cached = buildPanVerificationFromStoredRow(mobileRow, mobileRow.pan || null)
      if (cached) return cached
    }

    return null
  }

  function isAllowedTroubleLoginEmail(email) {
    const normalizedEmail = String(email || '').trim().toLowerCase()
    if (!EMAIL_REGEX.test(normalizedEmail)) return false
    const atIndex = normalizedEmail.lastIndexOf('@')
    if (atIndex < 0) return false
    const domain = normalizedEmail.slice(atIndex + 1)
    return TROUBLE_LOGIN_ALLOWED_EMAIL_SUFFIXES.some((suffix) => domain.endsWith(suffix))
  }

  function normalizeSalaryBracketRange(bracket = '') {
    const normalized = String(bracket || '').trim().toUpperCase()
    if (normalized === '25K_40K') return { min: 25000, max: 40000, label: '25K_40K' }
    if (normalized === '40K_60K') return { min: 40000, max: 60000, label: '40K_60K' }
    if (normalized === '60K_80K') return { min: 60000, max: 80000, label: '60K_80K' }
    if (normalized === 'ABOVE_80K') return { min: 80000, max: null, label: 'ABOVE_80K' }
    return null
  }

  async function getLatestUserSalaryHintByMobile(mobile) {
    const normalizedMobile = String(mobile || '').trim()
    if (!normalizedMobile) return null
    try {
      const rows = await db.query(
        `SELECT company_name, salary_bracket
         FROM user_salary_hints
         WHERE mobile_number = ?
         ORDER BY updated_at DESC, id DESC
         LIMIT 1`,
        [normalizedMobile]
      )
      const row = rows[0] || null
      if (!row) return null
      const companyName = String(row.company_name || '').trim()
      const salaryBracket = String(row.salary_bracket || '').trim().toUpperCase()
      if (!companyName || !normalizeSalaryBracketRange(salaryBracket)) return null
      return { companyName, salaryBracket }
    } catch (error) {
      console.error('Auth user salary hint fetch error:', error.message)
      return null
    }
  }

  async function buildAaSignalFromUserHint({
    mobile,
    panNumber,
    companyName,
    salaryBracket
  }) {
    const company = String(companyName || '').trim()
    const bracketRange = normalizeSalaryBracketRange(salaryBracket)
    if (!mobile || !company || !bracketRange) return null

    const minAmount = Number(bracketRange.min || 0)
    const maxAmount = Number(bracketRange.max || 0)
    const toleratedMin = Math.max(0, Math.floor(minAmount * 0.65))
    const toleratedMax = maxAmount > 0 ? Math.ceil(maxAmount * 1.35) : null
    const amountSql = toleratedMax != null
      ? 'AND t.amount >= ? AND t.amount <= ?'
      : 'AND t.amount >= ?'

    const params = [
      `${mobile}@%`,
      String(panNumber || '').trim().toUpperCase(),
      toleratedMin
    ]
    if (toleratedMax != null) params.push(toleratedMax)

    const normalize = (text = '') => String(text || '')
      .toUpperCase()
      .replace(/[^A-Z0-9 ]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    const stopWords = new Set(['PRIVATE', 'PVT', 'LTD', 'LIMITED', 'COMPANY', 'SERVICES', 'SERVICE', 'INDIA'])
    const companyTokens = normalize(company)
      .split(' ')
      .map((token) => token.trim())
      .filter((token) => token.length >= 3 && !stopWords.has(token))

    const rows = await queryWebhookDb(
      `SELECT t.transaction_timestamp, t.amount, t.narration, t.counter_party, t.txn_id, t.reference_id
       FROM cams_processed_transactions t
       INNER JOIN cams_processed_accounts a ON a.id = t.account_id
       INNER JOIN cams_processed_data_batches b ON b.id = a.batch_id
       WHERE t.txn_type = 'CREDIT'
         AND (b.customer_id LIKE ? OR UPPER(COALESCE(b.pan, '')) = ?)
         ${amountSql}
       ORDER BY t.transaction_timestamp DESC, t.id DESC
       LIMIT 200`,
      params
    )

    if (!rows.length) return null

    const scoredRows = rows
      .map((item) => {
        const amount = Number(item.amount || 0)
        if (!Number.isFinite(amount) || amount <= 0) return null

        const counterParty = normalize(item.counter_party)
        const narration = normalize(item.narration)
        const combined = `${counterParty} ${narration}`.trim()
        if (!combined) return null

        let score = 0
        for (const token of companyTokens) {
          if (combined.includes(token)) score += 3
          else if (token.length >= 5 && combined.includes(token.slice(0, 5))) score += 1
        }
        if (combined.includes(normalize(company))) score += 4
        if (score <= 0) return null

        return { ...item, _score: score }
      })
      .filter(Boolean)
      .sort((a, b) => {
        if (b._score !== a._score) return b._score - a._score
        return new Date(b.transaction_timestamp).getTime() - new Date(a.transaction_timestamp).getTime()
      })

    if (!scoredRows.length) return null

    const seenKeys = new Set()
    const dedupedRows = scoredRows.filter((item) => {
      const key = [
        String(item.txn_id || '').trim(),
        String(item.reference_id || '').trim(),
        String(item.transaction_timestamp || '').trim(),
        String(item.amount || '').trim()
      ].join('|')
      if (seenKeys.has(key)) return false
      seenKeys.add(key)
      return true
    })
    if (!dedupedRows.length) return null

    const amounts = dedupedRows
      .map((item) => Number(item.amount || 0))
      .filter((value) => Number.isFinite(value) && value > 0)
    if (!amounts.length) return null

    const avg = Number((amounts.slice(0, 3).reduce((sum, value) => sum + value, 0) / Math.min(amounts.length, 3)).toFixed(2))
    return {
      monthlySalary: avg,
      totalSalary: avg,
      salarySource: 'ACCOUNT_AGGREGATOR',
      salaryDetectionMode: `AA_USER_HINT_${bracketRange.label}`,
      salaryCreditCountLast3Months: Math.min(dedupedRows.length, 3),
      salaryCreditCountLastWindowMonths: dedupedRows.length,
      salaryWindowMonths: 3,
      latestSalaryAmount: amounts[0] || null,
      latestSalaryDate: dedupedRows[0]?.transaction_timestamp || null,
      latestSalaryNarration: dedupedRows[0]?.narration || dedupedRows[0]?.counter_party || null,
      inferredEmployerName: company,
      confidence: 'MEDIUM'
    }
  }

  async function rejectIfPanBlacklisted(panNumber, res) {
    return false
  }

  async function buildLoginOfferDecision({
    userId,
    mobile,
    panNumber,
    panVerification,
    creditReport,
    brePassRow = null
  }) {
    const breInput = {
      ...(creditReport || {}),
      dateOfBirth: panVerification?.dob || panVerification?.responseJson?.result?.dob || null
    }
    const latestCamsProfile = await getLatestCamsSalaryProfile({
      mobileNumber: mobile,
      panNumber,
      queryWebhookDb,
      parseJsonObject,
      buildCamsProcessedDataModel,
      buildCamsSalaryProfile
    })
    const userHint = await getLatestUserSalaryHintByMobile(mobile)
    let aaSignals = null
    if (userHint?.companyName && userHint?.salaryBracket) {
      try {
        aaSignals = await buildAaSignalFromUserHint({
          mobile,
          panNumber,
          companyName: userHint.companyName,
          salaryBracket: userHint.salaryBracket
        })
      } catch (error) {
        console.error('Auth AA user-hint salary lookup error:', error.message)
      }
    }
    if (!aaSignals || Number(aaSignals?.monthlySalary || aaSignals?.totalSalary || 0) <= 0) {
      aaSignals = await getRecentCamsSalarySignal({
        mobileNumber: mobile,
        panNumber,
        latestCamsProfile,
        queryWebhookDb,
        getLatestCamsSalaryProfile,
        parseJsonObject,
        buildCamsProcessedDataModel,
        buildCamsSalaryProfile,
        // Keep login responsive while allowing brief AA signal wait.
        waitForMs: 20000,
        pollIntervalMs: 1000
      })
    }
    const crifSignals = deriveCrifUnderwritingSignals(breInput)
    const underwritingSnapshot = buildFinncubeUnderwritingSnapshot({
      creditReport: breInput,
      extra: {
        ...crifSignals,
        ...aaSignals,
        hasProvidedAaAccount: Boolean(latestCamsProfile)
      }
    })
    const {
      underwritingSnapshot: effectiveUnderwritingSnapshot,
      appliedOverrides: brePassFeatureOverrides
    } = applyBrePassToUnderwritingSnapshot(underwritingSnapshot, brePassRow)
    let shadowDecision = null
    let activeEngineVersion = ACTIVE_BRE_ENGINE_VERSION
    const hasAaSalary = Number(aaSignals?.monthlySalary || aaSignals?.totalSalary || 0) > 0
    const shouldWaitForAa = !hasAaSalary
    let decision

    if (shouldWaitForAa) {
      decision = buildAaPendingCurrentOfferDecision({ sourceContext: 'auth_login' })
    } else {
      const breConfig = await getBreRuleConfigFromDb()
      ;({ decision, shadowDecision, activeEngineVersion } = evaluateEligibilityDecision({
        creditReport: breInput,
        legacyConfig: breConfig,
        underwritingSnapshot: effectiveUnderwritingSnapshot,
        fallbackToLegacyOnInsufficientData: false
      }))
    }

    const effectiveDecision = normalizeOfferDecisionSafely(decision, {
      underwritingSnapshot: effectiveUnderwritingSnapshot,
      creditScore: breInput?.creditScore ?? null,
      salaryAmount: aaSignals?.monthlySalary ?? effectiveUnderwritingSnapshot?.monthlySalary ?? effectiveUnderwritingSnapshot?.totalSalary ?? null,
      salarySource: aaSignals?.salarySource || effectiveUnderwritingSnapshot?.salarySource || null,
      salaryDetectionMode: aaSignals?.salaryDetectionMode || effectiveUnderwritingSnapshot?.salaryDetectionMode || null
    })

    return {
      breInput,
      aaSignals,
      underwritingSnapshot: effectiveUnderwritingSnapshot,
      brePassFeatureOverrides,
      activeEngineVersion,
      offerDecision: effectiveDecision,
      shadowDecision,
      currentOffer: effectiveDecision
    }
  }

  app.post('/api/signup', async (req, res) => {
    const { name, mobile, email, panNumber, kioskId, location } = req.body
    try {
      const identityConflict = await findUserIdentityConflict({ mobile, panNumber })
      if (identityConflict) {
        return res.status(400).json({
          success: false,
          message: identityConflict.message
        })
      }
      const normalizedSignupMobile = normalizeMobileForComparison(mobile) || String(mobile || '').trim()
      const resolvedKioskId = await resolveKioskId(kioskId)
      const sql = `INSERT INTO users (full_name, mobile_number, email, pan_number, registered_at_kiosk_id, registration_location) VALUES (?, ?, ?, ?, ?, ?)`
      const result = await db.execute(sql, [name, normalizedSignupMobile, email, panNumber, resolvedKioskId, location])
      res.status(201).json({ message: 'User registered successfully', userId: result.insertId })
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  app.post('/api/send-otp', async (req, res) => {
    const { mobile, purpose } = req.body
    if (
      purpose === 'login'
      && String(mobile || '').trim() === DEMO_DISBURSAL_MOBILE
    ) {
      return res.json({
        success: true,
        message: 'Demo OTP generated successfully.',
        otp: DEMO_DISBURSAL_OTP,
        isDemoCredential: true
      })
    }
    const ip = getClientIp(req) || 'unknown'
    logOtpEvent('sms', 'triggered', { mobile, ip, purpose })
    if (!mobile || mobile.length !== 10) {
      logOtpEvent('sms', 'rejected', { mobile, ip, purpose, reason: 'invalid_mobile' })
      return res.status(400).json({ message: 'Invalid mobile number' })
    }
    const sendOtpRateKey = `send-otp:${ip}:${mobile}`
    const sendOtpRate = hitRateLimit(
      sendOtpRateKey,
      getConfiguredRateLimitNumber('smsOtpRequestMax'),
      getConfiguredRateLimitNumber('smsOtpRequestWindowMs')
    )
    if (sendOtpRate.blocked) {
      logOtpEvent('sms', 'rate_limited', { mobile, ip, purpose, reason: `retry_${sendOtpRate.retryAfterSec}s` })
      return res.status(429).json({ success: false, message: `Too many OTP requests. Retry in ${sendOtpRate.retryAfterSec}s.` })
    }

    const otp = Math.floor(1000 + Math.random() * 9000).toString()

    try {
      await db.execute(
        `UPDATE otps
         SET is_used = TRUE, expires_at = NOW()
         WHERE mobile_number = ? AND is_used = FALSE AND expires_at > NOW()`,
        [mobile]
      )

      const otpExpiryMinutes = getConfiguredRateLimitNumber('otpExpiryMinutes')
      const sqlInsert = `INSERT INTO otps (mobile_number, otp_code, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ${otpExpiryMinutes} MINUTE))`
      await db.execute(sqlInsert, [mobile, otp])

      const smsConfig = buildSmsProviderConfig()
      const otpSmsConfig = getOtpSmsConfig(purpose, otp)
      const response = await dispatchSms(smsConfig, mobile, otpSmsConfig.message, otpSmsConfig.templateId)
      console.info('[OTP_SMS_PROVIDER_RESPONSE]', {
        mobile: normalizeMobileForComparison(mobile),
        purpose,
        templateId: otpSmsConfig.templateId || smsConfig.templateId || null,
        statusCode: response?.statusCode ?? null,
        body: String(response?.body || '').slice(0, 1000)
      })

      if (isSmsSuccess(response)) {
        logOtpEvent('sms', 'sent', { mobile, ip, purpose })
        return res.json({ success: true, message: 'OTP sent successfully' })
      }

      throw new Error(`SMS Request Failed: ${response.body || `HTTP ${response.statusCode}`}`)
    } catch (error) {
      console.error('OTP Send Error:', error.message)
      logOtpEvent('sms', 'failed', { mobile, ip, purpose, reason: 'provider_error' })
      if (ALLOW_MOCK_OTP) {
        return res.status(503).json({ success: false, message: 'SMS service unavailable. Please retry shortly.' })
      }
      res.status(500).json({ success: false, message: 'Failed to send OTP', error: error.message })
    }
  })

  app.post('/api/trouble-login', async (req, res) => {
    const email = String(req.body?.email || '').trim()
    const contactNo = String(req.body?.contactNo || '').trim()
    const panNumber = normalizePan(req.body?.panNumber || '')
    const issueDescription = String(req.body?.issueDescription || '').trim()
    const kioskId = String(req.body?.kioskId || process.env.REACT_APP_KIOSK_ID || '').trim() || null

    if (!isAllowedTroubleLoginEmail(email)) {
      return res.status(400).json({ success: false, message: 'Please enter an email ending with .com, .in, .ai, .online, or .co.in.' })
    }
    if (!/^[6-9]\d{9}$/.test(contactNo)) {
      return res.status(400).json({ success: false, message: 'Please provide a valid mobile number.' })
    }
    if (!PAN_REGEX.test(panNumber)) {
      return res.status(400).json({ success: false, message: 'Please enter a valid PAN number.' })
    }
    if (!issueDescription) {
      return res.status(400).json({ success: false, message: 'Please describe the issue.' })
    }

    try {
      await db.execute(
        `INSERT INTO trouble_login_requests
         (contact_number, email, pan_number, issue_description, kiosk_id)
         VALUES (?, ?, ?, ?, ?)`,
        [contactNo, email, panNumber, issueDescription, kioskId]
      )

      return res.json({
        success: true,
        message: 'Your complaint has been registered. Our team will contact you soon.'
      })
    } catch (error) {
      console.error('Trouble login request save failed:', error.message)
      return res.status(500).json({ success: false, message: 'Unable to register complaint right now.' })
    }
  })

  app.post('/api/send-email-otp', async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase()
    const ip = getClientIp(req) || 'unknown'
    logOtpEvent('email', 'triggered', { email, ip })
    if (!EMAIL_REGEX.test(email)) {
      logOtpEvent('email', 'rejected', { email, ip, reason: 'invalid_email' })
      return res.status(400).json({ success: false, message: 'Invalid email address' })
    }

    const sendEmailOtpRateKey = `send-email-otp:${ip}:${email}`
    const sendEmailOtpRate = hitRateLimit(
      sendEmailOtpRateKey,
      getConfiguredRateLimitNumber('emailOtpRequestMax'),
      getConfiguredRateLimitNumber('emailOtpRequestWindowMs')
    )
    if (sendEmailOtpRate.blocked) {
      logOtpEvent('email', 'rate_limited', { email, ip, reason: `retry_${sendEmailOtpRate.retryAfterSec}s` })
      return res.status(429).json({ success: false, message: `Too many email OTP requests. Retry in ${sendEmailOtpRate.retryAfterSec}s.` })
    }

    const otp = String(Math.floor(1000 + Math.random() * 9000))
    try {
      await db.execute(
        `INSERT INTO email_otps (email, otp_code, expires_at)
         VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ${getConfiguredRateLimitNumber('otpExpiryMinutes')} MINUTE))`,
        [email, otp]
      )
      await sendEmailOtp(email, otp)
      logOtpEvent('email', 'sent', { email, ip })
      return res.json({ success: true, message: 'Email OTP sent successfully' })
    } catch (error) {
      console.error('Email OTP Send Error:', error.message)
      logOtpEvent('email', 'failed', { email, ip, reason: 'provider_error' })
      if (ALLOW_MOCK_OTP) {
        return res.status(503).json({ success: false, message: 'Email service unavailable. Please retry shortly.' })
      }
      return res.status(500).json({ success: false, message: 'Failed to send email OTP', error: error.message })
    }
  })

  app.post('/api/verify-email-otp', async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase()
    const otp = String(req.body?.otp || '').trim()
    if (!EMAIL_REGEX.test(email) || !otp) {
      return res.status(400).json({ success: false, message: 'Email and OTP are required' })
    }
    const ip = getClientIp(req) || 'unknown'
    const verifyEmailRateKey = `verify-email-rate:${ip}:${email}`
    const verifyEmailRate = hitRateLimit(
      verifyEmailRateKey,
      getConfiguredRateLimitNumber('emailOtpVerifyMax'),
      getConfiguredRateLimitNumber('emailOtpVerifyWindowMs')
    )
    if (verifyEmailRate.blocked) {
      return res.status(429).json({ success: false, message: `Too many verification attempts. Retry in ${verifyEmailRate.retryAfterSec}s.` })
    }
    const verifyEmailLockKey = `verify-email-lock:${ip}:${email}`
    const verifyEmailLock = getLockState(verifyEmailLockKey)
    if (verifyEmailLock.locked) {
      return res.status(429).json({ success: false, message: `Email OTP temporarily locked. Retry in ${verifyEmailLock.retryAfterSec}s.` })
    }
    try {
      const rows = await db.query(
        `SELECT id FROM email_otps
         WHERE email = ? AND otp_code = ? AND is_used = FALSE AND expires_at > NOW()
         ORDER BY created_at DESC LIMIT 1`,
        [email, otp]
      )
      if (!rows.length) {
        noteAuthFailure(
          verifyEmailLockKey,
          getConfiguredRateLimitNumber('authLockMaxFailures'),
          getConfiguredRateLimitNumber('authLockWindowMs')
        )
        const lock = getLockState(verifyEmailLockKey)
        if (lock.locked) {
          return res.status(429).json({ success: false, message: `Email OTP temporarily locked. Retry in ${lock.retryAfterSec}s.` })
        }
        return res.status(401).json({ success: false, message: 'Invalid or expired email OTP' })
      }
      await db.execute('UPDATE email_otps SET is_used = TRUE WHERE id = ?', [rows[0].id])
      clearAuthFailures(verifyEmailLockKey)
      return res.json({ success: true, message: 'Email verified successfully' })
    } catch (error) {
      console.error('Email OTP Verify Error:', error.message)
      return res.status(500).json({ success: false, message: 'Email verification failed', error: error.message })
    }
  })

  app.post('/api/login', async (req, res) => {
    const { mobile, otp } = req.body
    const providedPanNumber = normalizePan(req.body?.panNumber || req.body?.pan || '')
    if (!mobile || !otp) return res.status(400).json({ message: 'Mobile and OTP are required' })
    if (isDemoDisbursalCredential({ mobile, otp })) {
      const accessToken = issueUserAccessToken({ mobile: DEMO_DISBURSAL_MOBILE })
      const demoUser = buildDemoDisbursalUser()
      return res.json({
        success: true,
        message: `Congratulations ${demoUser.full_name}, you are eligible for up to Rs.${DEMO_DISBURSAL_AMOUNT.toLocaleString('en-IN')} pre-approved loan`,
        user: demoUser,
        offeredAmount: DEMO_DISBURSAL_AMOUNT,
        offerRule: demoUser.current_offer,
        isNewUser: false,
        token: accessToken.token,
        tokenExpiresAt: accessToken.expiresAt,
        tokenExpiresInSeconds: accessToken.expiresInSeconds,
        demoDisbursalReady: true
      })
    }
    const normalizedLoginMobile = normalizeMobileForComparison(mobile)
    const loginMobileForDb = normalizedLoginMobile || String(mobile || '').trim()
    const ip = getClientIp(req) || 'unknown'
    const loginRateKey = `login-rate:${ip}:${mobile}`
    const loginRate = hitRateLimit(
      loginRateKey,
      getConfiguredRateLimitNumber('loginAttemptMax'),
      getConfiguredRateLimitNumber('loginAttemptWindowMs')
    )
    if (loginRate.blocked) {
      return res.status(429).json({ success: false, message: `Too many login attempts. Retry in ${loginRate.retryAfterSec}s.` })
    }
    const loginLockKey = `login-lock:${ip}:${mobile}`
    const loginLock = getLockState(loginLockKey)
    if (loginLock.locked) {
      return res.status(429).json({ success: false, message: `OTP login temporarily locked. Retry in ${loginLock.retryAfterSec}s.` })
    }

    try {
      const otpHasUsageCount = await hasOtpUsageCountColumn()
      const sqlSearch = otpHasUsageCount
        ? `SELECT * FROM otps WHERE mobile_number = ? AND otp_code = ? AND usage_count < 2 AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1`
        : `SELECT * FROM otps WHERE mobile_number = ? AND otp_code = ? AND is_used = FALSE AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1`
      const results = await db.query(sqlSearch, [mobile, otp])

      if (results.length === 0) {
        noteAuthFailure(
          loginLockKey,
          getConfiguredRateLimitNumber('authLockMaxFailures'),
          getConfiguredRateLimitNumber('authLockWindowMs')
        )
        const lock = getLockState(loginLockKey)
        if (lock.locked) {
          return res.status(429).json({ success: false, message: `OTP login temporarily locked. Retry in ${lock.retryAfterSec}s.` })
        }
        return res.status(401).json({ success: false, message: 'Invalid or expired OTP' })
      }

      clearAuthFailures(loginLockKey)

    const location = req.body.location || null
    const leadRows = await db.query(
      `SELECT * FROM leads WHERE mobile_number = ? ORDER BY id ASC LIMIT 1`,
      [loginMobileForDb]
    )
    const mobileUserRows = await findUsersByMobileVariants(loginMobileForDb)
    const mobileUser = mobileUserRows[0] || null
    const providedPanNumber = normalizePan(req.body?.panNumber || req.body?.pan || '')
    let panVerification = null
    let panData = null
    let panNumber = null
    let panAddress = null
    let verifiedName = null

    if (!providedPanNumber) {
      return res.status(400).json({
        success: false,
        message: 'Please enter your PAN number to continue.',
        error: 'PAN_REQUIRED'
      })
    }

    const storedVerification = await getSavedPanVerification(
      providedPanNumber,
      Number.isFinite(mobileUser?.id) ? mobileUser.id : null,
      loginMobileForDb
    )
    if (storedVerification) {
      panVerification = storedVerification
      panData = panVerification.responseJson?.result || {}
      panNumber = normalizePan(panData.pan || providedPanNumber)
      console.info('[auth][pan-fetch] using cached PAN details', {
        mobile: normalizeMobileForComparison(mobile),
        panNumber
      })
    }

    if (!panVerification || !panNumber) {
      try {
        const panLookup = await verifyPanWithDigitap(providedPanNumber, mobile)
        const panLookupResult = panLookup?.responseJson?.result || {}
        const resolvedPanNumber = normalizePan(panLookupResult.pan || providedPanNumber)
        const resolvedName = buildVerifiedFullName(panLookupResult)
          || mobileUser?.full_name
          || leadRows[0]?.full_name
          || null

        panVerification = {
          isValid: Boolean(panLookup?.isValid),
          fromCache: false,
          clientRefNum: panLookup?.clientRefNum || null,
          responseJson: panLookup?.responseJson || {}
        }
        panData = panVerification.responseJson?.result || {}
        panNumber = resolvedPanNumber
        verifiedName = resolvedName
        console.info('[auth][pan-fetch] lookup succeeded', {
          mobile: normalizeMobileForComparison(mobile),
          panNumber,
          verifiedName
        })
      } catch (error) {
        panVerification = buildPanVerificationFromManualPan({
          panNumber: providedPanNumber,
          mobile,
          name: mobileUser?.full_name || leadRows[0]?.full_name || null
        })
        panData = panVerification?.responseJson?.result || {}
        panNumber = normalizePan(panData.pan || providedPanNumber)
        console.warn('[auth][pan-fetch] PAN fetch failed, falling back to PAN-only profile', {
          mobile: normalizeMobileForComparison(mobile),
          panNumber,
          error: error.message
        })
      }
    }

    if (!panVerification || !panNumber) {
      return res.status(503).json({
        success: false,
        message: 'We could not fetch PAN details right now. Please try again.',
        error: 'PAN_LOOKUP_UNAVAILABLE'
      })
    }

      panAddress = buildPanAddressDisplay(panVerification.responseJson.result)
      verifiedName = buildVerifiedFullName(panVerification.responseJson.result)
      const identityConflict = await findUserIdentityConflict({ mobile, panNumber })
      if (identityConflict) {
        return res.status(400).json({
          success: false,
          message: identityConflict.message
        })
      }
      const panUserRows = await db.query(`SELECT * FROM users WHERE pan_number = ? ORDER BY id ASC LIMIT 1`, [panNumber])
      const panUser = panUserRows[0] || null
      const targetUser = mobileUser || panUser || null

      if (targetUser) {
        await savePanVerificationToDb({
          userId: targetUser.id || null,
          mobile: loginMobileForDb,
          panNumber,
          panVerification,
          sourceMobile: mobile
        })
        const updateFields = []
        const updateValues = []
        updateFields.push('pan_number = ?'); updateValues.push(panNumber)
        updateFields.push('mobile_number = ?'); updateValues.push(loginMobileForDb)
        if (location) { updateFields.push('registration_location = ?'); updateValues.push(location) }
        if (verifiedName) { updateFields.push('full_name = ?'); updateValues.push(verifiedName) }

        if (updateFields.length > 0) {
          const fieldMap = {}
          updateFields.forEach((field, index) => {
            const normalizedField = String(field || '').split('=')[0].trim()
            fieldMap[normalizedField] = updateValues[index]
          })
          await updateUserRecordSafely(targetUser.id, fieldMap, {
            req,
            reason: 'OTP login existing-user update',
            requestPayload: {
              mobile,
              hasPanNumber: Boolean(panNumber),
              location,
              verifiedName
            }
          })
        }

        let creditReport = null
        if (panVerification && panNumber) {
          try {
            console.info('[auth][crif] starting bureau lookup', {
              mobile: normalizeMobileForComparison(mobile),
              userId: targetUser.id || null,
              panNumber,
              sourceContext: 'auth_login_existing_user'
            })
            creditReport = await fetchAndStoreCrifCreditReportService({
              userId: targetUser.id,
              mobile,
              panNumber,
              panData: panVerification.responseJson.result || {},
              db,
              fetchImpl,
              crifConfig: {
                apiUrl: CRIF_API_URL,
                customerId: CRIF_CUSTOMER_ID,
                productType: CRIF_PRODUCT_TYPE,
                productVer: CRIF_PRODUCT_VER,
                password: CRIF_PASSWORD,
                userId: CRIF_USER_ID,
                cacheHours: CRIF_CACHE_HOURS
              },
              buildCrifRequestPayload,
              sanitizeCrifResponsePayloadForStorage,
              detectAndDecodeEmbeddedReport,
              findFirstNumericByKey,
              normalizeMobileForComparison,
              parseNumberLike
            })
            console.info('[auth][crif] bureau lookup succeeded', {
              mobile: normalizeMobileForComparison(mobile),
              userId: targetUser.id || null,
              panNumber,
              creditScore: creditReport?.creditScore ?? null,
              bureauMobiles: creditReport?.bureauMobiles || []
            })
          } catch (creditError) {
            console.error('[auth][crif] bureau lookup failed for existing user:', creditError.message)
          }
        }
        if (creditReport?.bureauMobiles?.length && !creditReport.bureauMobiles.includes(normalizedLoginMobile)) {
          return res.status(400).json({
            success: false,
            message: PAN_MOBILE_MISMATCH_MESSAGE
          })
        }
        const crifApplicantName = isMeaningfulUserName(creditReport?.applicantName)
          ? String(creditReport.applicantName).trim()
          : null
        const resolvedExistingUserName = verifiedName
          || crifApplicantName
          || (isMeaningfulUserName(targetUser.full_name) ? targetUser.full_name : null)
          || (leadRows[0] && isMeaningfulUserName(leadRows[0].full_name) ? leadRows[0].full_name : null)
          || null
        if (resolvedExistingUserName && resolvedExistingUserName !== targetUser.full_name) {
          await updateUserRecordSafely(targetUser.id, { full_name: resolvedExistingUserName }, {
            req,
            reason: 'OTP login name backfill',
            requestPayload: {
              mobile,
              panNumber,
              source: verifiedName ? 'pan-verification' : 'crif-applicant-name'
            }
          })
          targetUser.full_name = resolvedExistingUserName
        }
        const brePassRow = await findActiveBrePass({
          userId: targetUser.id || null,
          mobileNumber: mobile,
          panNumber,
          sourceContext: 'auth_login_existing_user',
          engineVersion: ACTIVE_BRE_ENGINE_VERSION
        });
        console.info('# [auth][offer] starting offer evaluation', {
          mobile: normalizeMobileForComparison(mobile),
          userId: targetUser.id || null,
          panNumber,
          sourceContext: 'auth_login_existing_user'
        })
        let {
          breInput,
          aaSignals,
          underwritingSnapshot,
          brePassFeatureOverrides,
          activeEngineVersion,
          offerDecision,
          shadowDecision,
          currentOffer
        } = await buildLoginOfferDecision({
          userId: targetUser.id,
          mobile,
          panNumber,
          panVerification,
          creditReport,
          brePassRow
        });
        offerDecision = normalizeFinalOfferDecision(applyBrePassToDecision(offerDecision, brePassRow), {
          underwritingSnapshot,
          creditScore: creditReport?.creditScore ?? null,
          salaryAmount: aaSignals?.monthlySalary ?? underwritingSnapshot?.monthlySalary ?? underwritingSnapshot?.totalSalary ?? null,
          salarySource: aaSignals?.salarySource || underwritingSnapshot?.salarySource || null,
          salaryDetectionMode: aaSignals?.salaryDetectionMode || underwritingSnapshot?.salaryDetectionMode || null
        });
        if (brePassRow) {
          await noteBrePassUsage(brePassRow)
        }
        currentOffer = {
          ...currentOffer,
          ...offerDecision,
          displayReason: getFriendlyDecisionReason({
            ...offerDecision,
            decisionStatus: offerDecision?.ruleCode === 'AGE_ABOVE_LIMIT' ? 'DECLINED' : 'APPROVED',
            approved: Boolean(offerDecision?.approved) && offerDecision?.ruleCode !== 'AGE_ABOVE_LIMIT'
          })
        };
        const latestSanctionLetter = await getSafeLatestSanctionLetterSummary({
          userId: targetUser.id,
          mobile: loginMobileForDb
        })
        const hasDisbursedLoan = Boolean(latestSanctionLetter)
        if (offerDecision.ruleCode === 'AGE_ABOVE_LIMIT') {
          return res.status(400).json({
            success: false,
            message: 'Your age is above the limit',
            offerRule: currentOffer
          })
        }
        const offeredAmount = Number(offerDecision?.offeredAmount || offerDecision?.amount || 0)
        console.info('# [auth][offer] offer decision ready', {
          mobile: normalizeMobileForComparison(mobile),
          userId: targetUser.id || null,
          panNumber,
          ruleCode: offerDecision?.ruleCode || null,
          decisionStatus: offerDecision?.decisionStatus || null,
          offeredAmount
        })
        console.info('# [auth][token] issuing access token', {
          mobile: normalizeMobileForComparison(mobile),
          userId: targetUser.id || null
        })
        const accessToken = issueUserAccessToken({ mobile: loginMobileForDb })
        await insertOfferDecisionAuditLog({
          userId: targetUser.id || null,
          mobileNumber: loginMobileForDb,
          panNumber,
          sourceContext: 'auth_login_existing_user',
          engineVersion: offerDecision?.engineVersion || null,
          approved: Boolean(offerDecision?.approved),
          offeredAmount,
          decisionStatus: offerDecision?.decisionStatus || null,
          ruleCode: offerDecision?.ruleCode || null,
          reason: offerDecision?.reason || null,
          segmentCode: offerDecision?.segment || offerDecision?.segmentCode || null,
          productCode: offerDecision?.product || offerDecision?.productCode || null,
          creditScore: creditReport?.creditScore ?? null,
          salaryAmount: aaSignals?.monthlySalary ?? underwritingSnapshot?.salaryAmount ?? null,
          salarySource: aaSignals?.salarySource || underwritingSnapshot?.salarySource || null,
          salaryDetectionMode: aaSignals?.salaryDetectionMode || null,
          underwritingSnapshot,
          decisionPayload: currentOffer,
          shadowDecisionPayload: shadowDecision || null,
          metadata: {
            route: '/api/login',
            userType: 'existing',
            inquiryRefNo: breInput?.inquiryRefNo || creditReport?.inquiryRefNo || null,
            bureauStatus: breInput?.bureauStatus || creditReport?.bureauStatus || null,
            activeEngineVersion,
            brePassApplied: Boolean(brePassRow),
            brePassId: brePassRow?.id || null,
            brePassMode: brePassRow?.pass_mode || null,
            brePassFeatureOverridesApplied: Object.keys(brePassFeatureOverrides || {}).length > 0,
            brePassFeatureOverrideFields: Object.keys(brePassFeatureOverrides || {})
          }
        })

        const loginOfferAmount = Number(
          offerDecision?.approved
            ? (offerDecision?.offeredAmount || offerDecision?.amount || 0)
            : 0
        )
        const updatedUser = {
          ...targetUser,
          full_name: resolvedExistingUserName || targetUser.full_name,
          pan_number: panNumber || targetUser.pan_number,
          mobile_number: loginMobileForDb || targetUser.mobile_number,
          pan_address: panAddress || targetUser.pan_address || null,
          dob: panVerification.responseJson.result?.dob || targetUser.dob || null,
          loan_target: loginOfferAmount,
          marketing_limit: loginOfferAmount,
          cibil_score: creditReport?.creditScore ?? null,
          credit_report: creditReport || null,
          has_disbursed_loan: hasDisbursedLoan,
          latest_sanction_letter: latestSanctionLetter,
          current_offer: {
            ...currentOffer,
            productCode: currentOffer?.product || currentOffer?.productCode || null
          }
        }

        res.json({
          success: true,
          message: offerDecision?.approved && loginOfferAmount > 0
            ? `Congratulations ${updatedUser.full_name}, you are eligible for up to Rs.${loginOfferAmount.toLocaleString('en-IN')} pre-approved loan`
            : `Thanks ${updatedUser.full_name}, we are reviewing your offer eligibility right now.`,
          user: updatedUser,
          offeredAmount: loginOfferAmount,
          offerRule: currentOffer,
          shadowOfferRule: shadowDecision || undefined,
          isNewUser: false,
          token: accessToken.token,
          tokenExpiresAt: accessToken.expiresAt,
          tokenExpiresInSeconds: accessToken.expiresInSeconds
        })
        await markLoginOtpAsUsed(results[0].id)
      } else {
        let creditReport = null
        if (panVerification && panNumber) {
          try {
            console.info('[auth][crif] starting bureau lookup', {
              mobile: normalizeMobileForComparison(mobile),
              userId: null,
              panNumber,
              sourceContext: 'auth_login_new_user'
            })
            creditReport = await fetchAndStoreCrifCreditReportService({
              userId: null,
              mobile,
              panNumber,
              panData: panVerification.responseJson.result || {},
              db,
              fetchImpl,
              crifConfig: {
                apiUrl: CRIF_API_URL,
                customerId: CRIF_CUSTOMER_ID,
                productType: CRIF_PRODUCT_TYPE,
                productVer: CRIF_PRODUCT_VER,
                password: CRIF_PASSWORD,
                userId: CRIF_USER_ID,
                cacheHours: CRIF_CACHE_HOURS
              },
              buildCrifRequestPayload,
              sanitizeCrifResponsePayloadForStorage,
              detectAndDecodeEmbeddedReport,
              findFirstNumericByKey,
              normalizeMobileForComparison,
              parseNumberLike
            })
            console.info('[auth][crif] bureau lookup succeeded', {
              mobile: normalizeMobileForComparison(mobile),
              userId: null,
              panNumber,
              creditScore: creditReport?.creditScore ?? null,
              bureauMobiles: creditReport?.bureauMobiles || []
            })
          } catch (creditError) {
            console.error('[auth][crif] bureau lookup failed for new user:', creditError.message)
          }
        }
        if (creditReport?.bureauMobiles?.length && !creditReport.bureauMobiles.includes(normalizedLoginMobile)) {
          return res.status(400).json({
            success: false,
            message: PAN_MOBILE_MISMATCH_MESSAGE
          })
        }
        const crifApplicantName = isMeaningfulUserName(creditReport?.applicantName)
          ? String(creditReport.applicantName).trim()
          : null

        const leadResults = await db.query(`SELECT * FROM leads WHERE mobile_number = ?`, [loginMobileForDb])
        const leadFullName = leadResults.length > 0 && isMeaningfulUserName(leadResults[0].full_name)
          ? String(leadResults[0].full_name).trim()
          : null
        const fullName = verifiedName || crifApplicantName || leadFullName || 'New User'

        const resolvedKioskId = await resolveKioskId(process.env.REACT_APP_KIOSK_ID || req.body.kioskId || null)
        const insertSql = `INSERT INTO users (full_name, mobile_number, pan_number, registered_at_kiosk_id, registration_location) VALUES (?, ?, ?, ?, ?)`
        const insertResult = await db.execute(insertSql, [fullName, loginMobileForDb, panNumber, resolvedKioskId, location])
        await savePanVerificationToDb({
          userId: insertResult.insertId || null,
          mobile: loginMobileForDb,
          panNumber,
          panVerification,
          sourceMobile: mobile
        })
        if ((!verifiedName || !isMeaningfulUserName(verifiedName)) && crifApplicantName && crifApplicantName !== fullName) {
          await updateUserRecordSafely(insertResult.insertId, { full_name: crifApplicantName }, {
            req,
            reason: 'OTP login new-user name backfill',
            requestPayload: {
              mobile: loginMobileForDb,
              panNumber,
              source: 'crif-applicant-name'
            }
          })
        }

        const brePassRow = await findActiveBrePass({
          userId: insertResult.insertId || null,
          mobileNumber: loginMobileForDb,
          panNumber,
          sourceContext: 'auth_login_new_user',
          engineVersion: ACTIVE_BRE_ENGINE_VERSION
        });
        console.info('# [auth][offer] starting offer evaluation', {
          mobile: normalizeMobileForComparison(mobile),
          userId: insertResult.insertId || null,
          panNumber,
          sourceContext: 'auth_login_new_user'
        })
        let {
          breInput,
          aaSignals,
          underwritingSnapshot,
          brePassFeatureOverrides,
          activeEngineVersion,
          offerDecision,
          shadowDecision,
          currentOffer
        } = await buildLoginOfferDecision({
          userId: insertResult.insertId,
          mobile,
          panNumber,
          panVerification,
          creditReport,
          brePassRow
        });
        offerDecision = normalizeFinalOfferDecision(applyBrePassToDecision(offerDecision, brePassRow), {
          underwritingSnapshot,
          creditScore: creditReport?.creditScore ?? null,
          salaryAmount: aaSignals?.monthlySalary ?? underwritingSnapshot?.monthlySalary ?? underwritingSnapshot?.totalSalary ?? null,
          salarySource: aaSignals?.salarySource || underwritingSnapshot?.salarySource || null,
          salaryDetectionMode: aaSignals?.salaryDetectionMode || underwritingSnapshot?.salaryDetectionMode || null
        });
        if (brePassRow) {
          await noteBrePassUsage(brePassRow)
        }
        currentOffer = {
          ...currentOffer,
          ...offerDecision,
          displayReason: getFriendlyDecisionReason({
            ...offerDecision,
            decisionStatus: offerDecision?.ruleCode === 'AGE_ABOVE_LIMIT' ? 'DECLINED' : 'APPROVED',
            approved: Boolean(offerDecision?.approved) && offerDecision?.ruleCode !== 'AGE_ABOVE_LIMIT'
          })
        };
        const latestSanctionLetter = await getSafeLatestSanctionLetterSummary({
          userId: insertResult.insertId,
          mobile: loginMobileForDb
        })
        const hasDisbursedLoan = Boolean(latestSanctionLetter)
        if (offerDecision.ruleCode === 'AGE_ABOVE_LIMIT') {
          return res.status(400).json({
            success: false,
            message: 'Your age is above the limit',
            offerRule: currentOffer
          })
        }
        const offeredAmount = Number(offerDecision?.offeredAmount || offerDecision?.amount || 0)
        console.info('# [auth][offer] offer decision ready', {
          mobile: normalizeMobileForComparison(mobile),
          userId: insertResult.insertId || null,
          panNumber,
          ruleCode: offerDecision?.ruleCode || null,
          decisionStatus: offerDecision?.decisionStatus || null,
          offeredAmount
        })
        console.info('# [auth][token] issuing access token', {
          mobile: normalizeMobileForComparison(mobile),
          userId: insertResult.insertId || null
        })
        const accessToken = issueUserAccessToken({ mobile: loginMobileForDb })
        await insertOfferDecisionAuditLog({
          userId: insertResult.insertId || null,
          mobileNumber: loginMobileForDb,
          panNumber,
          sourceContext: 'auth_login_new_user',
          engineVersion: offerDecision?.engineVersion || null,
          approved: Boolean(offerDecision?.approved),
          offeredAmount,
          decisionStatus: offerDecision?.decisionStatus || null,
          ruleCode: offerDecision?.ruleCode || null,
          reason: offerDecision?.reason || null,
          segmentCode: offerDecision?.segment || offerDecision?.segmentCode || null,
          productCode: offerDecision?.product || offerDecision?.productCode || null,
          creditScore: creditReport?.creditScore ?? null,
          salaryAmount: aaSignals?.monthlySalary ?? underwritingSnapshot?.salaryAmount ?? null,
          salarySource: aaSignals?.salarySource || underwritingSnapshot?.salarySource || null,
          salaryDetectionMode: aaSignals?.salaryDetectionMode || null,
          underwritingSnapshot,
          decisionPayload: currentOffer,
          shadowDecisionPayload: shadowDecision || null,
          metadata: {
            route: '/api/login',
            userType: 'new',
            inquiryRefNo: breInput?.inquiryRefNo || creditReport?.inquiryRefNo || null,
            bureauStatus: breInput?.bureauStatus || creditReport?.bureauStatus || null,
            activeEngineVersion,
            brePassApplied: Boolean(brePassRow),
            brePassId: brePassRow?.id || null,
            brePassMode: brePassRow?.pass_mode || null,
            brePassFeatureOverridesApplied: Object.keys(brePassFeatureOverrides || {}).length > 0,
            brePassFeatureOverrideFields: Object.keys(brePassFeatureOverrides || {})
          }
        })

        const loginOfferAmount = Number(
          offerDecision?.approved
            ? (offerDecision?.offeredAmount || offerDecision?.amount || 0)
            : 0
        )
        const newUser = {
          id: insertResult.insertId,
          full_name: fullName,
          mobile_number: loginMobileForDb,
          profile_pic_url: null,
          pan_number: panNumber,
          pan_address: panAddress,
          dob: panVerification.responseJson.result?.dob || null,
          loan_target: loginOfferAmount,
          marketing_limit: loginOfferAmount,
          cibil_score: creditReport?.creditScore ?? null,
          credit_report: creditReport || null,
          has_disbursed_loan: hasDisbursedLoan,
          latest_sanction_letter: latestSanctionLetter,
          current_offer: {
            ...currentOffer,
            productCode: currentOffer?.product || currentOffer?.productCode || null
          }
        }

        res.json({
          success: true,
          message: offerDecision?.approved && loginOfferAmount > 0
            ? `Congratulations ${fullName}, you are eligible for up to Rs.${loginOfferAmount.toLocaleString('en-IN')} pre-approved loan`
            : `Thanks ${fullName}, we are reviewing your offer eligibility right now.`,
          user: newUser,
          offeredAmount: loginOfferAmount,
          offerRule: currentOffer,
          shadowOfferRule: shadowDecision || undefined,
          isNewUser: true,
          token: accessToken.token,
          tokenExpiresAt: accessToken.expiresAt,
          tokenExpiresInSeconds: accessToken.expiresInSeconds
        })
        await markLoginOtpAsUsed(results[0].id)
      }
    } catch (error) {
      res.status(500).json({ success: false, error: 'Database error', details: error.message })
    }
  })
}

module.exports = {
  registerAuthRoutes
}
