/**
 * Support and user-data routes.
 *
 * Purpose:
 * - serve health and lead-capture endpoints
 * - expose the assembled user profile view used by the kiosk flow
 */

const {
  MAX_SALARY_LOOKBACK_MONTHS,
  buildMonthlySalaryBreakdown,
  medianMonthlySalary
} = require('../businessRules/salaryRuleEngine')

function parseJsonObjectSafely(value) {
  if (!value) return null
  if (typeof value === 'object') return value
  try {
    return JSON.parse(value)
  } catch (_error) {
    return null
  }
}

async function executeWithTimeout(promise, timeoutMs = 8000, timeoutMessage = 'Operation timed out') {
  let timerId = null
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      const error = new Error(timeoutMessage)
      error.code = 'OP_TIMEOUT'
      reject(error)
    }, timeoutMs)
  })
  try {
    return await Promise.race([promise, timeoutPromise])
  } finally {
    if (timerId) clearTimeout(timerId)
  }
}

function hasMeaningfulSanctionLetterHtml(html) {
  const body = String(html || '').trim()
  if (!body) return false

  const extractedBody = /^<!doctype/i.test(body) || /^<html[\s>]/i.test(body)
    ? (body.match(/<body[^>]*>([\s\S]*?)<\/body>/i)?.[1] || '')
    : body

  const textOnly = extractedBody
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  return textOnly.length > 0
}

function toPositiveNumber(value) {
  const numeric = Number(value)
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null
}

function resolveLoanJourneyPrincipalAmount(row = {}) {
  const sanctionedAmount = toPositiveNumber(row.sanctioned_amount ?? row.sanctionedAmount)
  if (sanctionedAmount) return sanctionedAmount

  const finalDisbursement = toPositiveNumber(row.final_disbursement ?? row.finalDisbursement)
  const processingFee = toPositiveNumber(row.processing_fee ?? row.processingFee)
  const gstAmount = toPositiveNumber(row.gst_amount ?? row.gstAmount)
  if (finalDisbursement != null) {
    if (processingFee != null && gstAmount != null) {
      return finalDisbursement + processingFee + gstAmount
    }
    return Math.round(finalDisbursement / 0.882)
  }

  const totalRepaymentAmount = toPositiveNumber(row.total_repayment_amount ?? row.totalRepaymentAmount)
  const totalInterestCharge = toPositiveNumber(row.total_interest_charge ?? row.totalInterestCharge)
  if (totalRepaymentAmount != null && totalInterestCharge != null) {
    return Math.max(totalRepaymentAmount - totalInterestCharge, 0)
  }

  return null
}

function resolveOfferDecisionSalarySignal(row = {}) {
  const safeRow = row && typeof row === 'object' ? row : {}
  const salaryAmount = toPositiveNumber(safeRow.salary_amount ?? safeRow.salaryAmount)
  if (!salaryAmount) return null

  return {
    monthlySalary: salaryAmount,
    totalSalary: salaryAmount,
    salarySource: safeRow.salary_source || safeRow.salarySource || 'ACCOUNT_AGGREGATOR',
    salaryDetectionMode: safeRow.salary_detection_mode || safeRow.salaryDetectionMode || 'AA_AUDIT_LOG_FALLBACK'
  }
}

function isLoanJourneyDisbursed(stage) {
  return String(stage || '').trim().toUpperCase() === 'DISBURSED'
}

function normalizeSalaryBracketRange(bracket = '') {
  const normalized = String(bracket || '').trim().toUpperCase()
  if (normalized === '25K_40K') return { min: 25000, max: 40000, label: '25K_40K' }
  if (normalized === '40K_60K') return { min: 40000, max: 60000, label: '40K_60K' }
  if (normalized === '60K_80K') return { min: 60000, max: 80000, label: '60K_80K' }
  if (normalized === 'ABOVE_80K') return { min: 80000, max: null, label: 'ABOVE_80K' }
  return null
}

async function upsertUserSalaryHint({
  db,
  user = null,
  mobile = '',
  companyName = '',
  salaryBracket = '',
  sourceContext = 'dashboard_continue_journey'
} = {}) {
  const normalizedMobile = String(mobile || user?.mobile_number || '').trim()
  const normalizedCompany = String(companyName || '').trim()
  const normalizedBracket = String(salaryBracket || '').trim().toUpperCase()
  if (!normalizedMobile || !normalizedCompany || !normalizeSalaryBracketRange(normalizedBracket)) return false

  let resolvedUser = user
  if (!resolvedUser) {
    try {
      const uRows = await db.query('SELECT * FROM users WHERE mobile_number = ? LIMIT 1', [normalizedMobile])
      if (uRows.length) resolvedUser = uRows[0]
    } catch {}
  }

  await db.execute(
    `INSERT INTO user_salary_hints (
      user_id, full_name, mobile_number, pan_number, company_name, salary_bracket, source_context
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      user_id = COALESCE(VALUES(user_id), user_id),
      full_name = COALESCE(VALUES(full_name), full_name),
      pan_number = COALESCE(VALUES(pan_number), pan_number),
      company_name = VALUES(company_name),
      salary_bracket = VALUES(salary_bracket),
      source_context = VALUES(source_context),
      updated_at = CURRENT_TIMESTAMP`,
    [
      resolvedUser?.id || null,
      String(resolvedUser?.full_name || '').trim() || null,
      normalizedMobile,
      String(resolvedUser?.pan_number || '').trim().toUpperCase() || null,
      normalizedCompany,
      normalizedBracket,
      String(sourceContext || 'dashboard_continue_journey').trim()
    ]
  )
  return true
}

async function buildAaSignalFromUserHint({
  mobile,
  panNumber,
  companyName,
  salaryBracket,
  queryWebhookDb
} = {}) {
  const company = String(companyName || '').trim()
  const bracketRange = normalizeSalaryBracketRange(salaryBracket)
  if (!mobile || !company || !bracketRange) return null

  // The declared bracket used to filter credits by amount, which silently dropped
  // every month that paid less than the applicant claimed — so the figure could
  // never land below the claimed band no matter how thin the real income was. The
  // employer name is the salary signal; amount is not. Only the lookback bounds it.
  const referenceDate = new Date()
  const lookbackStart = new Date(Date.UTC(
    referenceDate.getUTCFullYear(),
    referenceDate.getUTCMonth() - (MAX_SALARY_LOOKBACK_MONTHS - 1),
    1
  ))

  const params = [
    `${mobile}@%`,
    String(panNumber || '').trim().toUpperCase(),
    lookbackStart.toISOString().slice(0, 19).replace('T', ' ')
  ]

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
       AND t.transaction_timestamp >= ?
     ORDER BY t.transaction_timestamp DESC, t.id DESC
     LIMIT 2000`,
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

  const salaryMonthlyBreakdown = buildMonthlySalaryBreakdown(
    dedupedRows.map((item) => ({
      transactionDate: item.transaction_timestamp,
      amount: Number(item.amount || 0)
    })),
    referenceDate
  )
  const monthlySalary = medianMonthlySalary(salaryMonthlyBreakdown)
  if (monthlySalary === null || monthlySalary <= 0) return null

  const threeMonthCutoff = new Date(referenceDate)
  threeMonthCutoff.setUTCMonth(threeMonthCutoff.getUTCMonth() - 3)
  const creditsInLast3Months = dedupedRows.filter((item) => {
    const date = item.transaction_timestamp ? new Date(item.transaction_timestamp) : null
    return date && !Number.isNaN(date.getTime()) && date >= threeMonthCutoff
  }).length

  const creditDays = dedupedRows.slice(0, 3)
    .map((item) => {
      const d = item.transaction_timestamp ? new Date(item.transaction_timestamp) : null
      return d && !Number.isNaN(d.getTime()) ? d.getUTCDate() : null
    })
    .filter((d) => d != null && d >= 1 && d <= 31)
  const meanSalaryCreditDayOfMonth = creditDays.length > 0
    ? Math.min(27, Math.round(creditDays.reduce((a, b) => a + b, 0) / creditDays.length)) + 1
    : null

  return {
    monthlySalary,
    totalSalary: monthlySalary,
    salarySource: 'ACCOUNT_AGGREGATOR',
    salaryDetectionMode: `AA_USER_HINT_${bracketRange.label}_${MAX_SALARY_LOOKBACK_MONTHS}M`,
    salaryMonthlyBreakdown,
    salaryMonthsWithCredit: salaryMonthlyBreakdown.filter((item) => item.hasCredit).length,
    salaryCreditCountLast3Months: creditsInLast3Months,
    salaryCreditCountLastWindowMonths: dedupedRows.length,
    salaryWindowMonths: MAX_SALARY_LOOKBACK_MONTHS,
    salaryLookbackStart: lookbackStart.toISOString(),
    latestSalaryAmount: amounts[0] || null,
    latestSalaryDate: dedupedRows[0]?.transaction_timestamp || null,
    latestSalaryNarration: dedupedRows[0]?.narration || dedupedRows[0]?.counter_party || null,
    inferredEmployerName: company,
    meanSalaryCreditDayOfMonth,
    confidence: 'MEDIUM'
  }
}

function safeNormalizeCurrentOfferDecision(decision = {}, context = {}) {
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
    const decisionStatus = approved
      ? 'APPROVED'
      : (String(normalizedDecision?.decisionStatus || '').trim().toUpperCase() || 'DECLINED')

    return {
      ...normalizedDecision,
      approved,
      isEligible: approved,
      amount,
      offeredAmount: amount,
      decisionStatus,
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
  }
}

function buildDefaultAaStatusPayload(sourceDb = null) {
  return {
    status: 'NOT_VERIFIED',
    phase: 'NOT_VERIFIED',
    label: 'Not Verified',
    tone: 'idle',
    helperMessage: 'Start CAMS bank verification to continue.',
    sourceDb,
    consentStatus: null,
    consentId: null,
    consentHandle: null,
    hasFreshProfile: false,
    hasPushData: false,
    fiData: {
      attempted: false,
      status: null,
      accountsDetected: 0,
      transactionsDetected: 0,
      salaryCreditCount: 0,
      rawStatusCode: null,
      rawMessage: null,
      updatedAt: null
    },
    updatedAt: null
  }
}

const DEFAULT_LOAN_PRINCIPAL_AMOUNT = 10000

function hasAaVerificationArtifact(record) {
  if (!record || typeof record !== 'object') return false
  const pdfBase64 = String(record.pdf_base64 || record.pdfBase64 || '').trim()
  const pdfBinary = String(record.pdf_binary || record.pdfBinary || '').trim()
  const reportData = record.report_data_json || record.reportDataJson || record.raw_data_detail_json?.reportData || null
  return Boolean(pdfBase64 || pdfBinary || reportData)
}

function mapCamsProfileResponse(profile, isWithinLast24Hours) {
  if (!profile) return null

  return {
    mobileNumber: profile.mobile_number || null,
    panNumber: profile.pan_number || null,
    aadhaarLast4: profile.aadhaar_last4 || null,
    fullName: profile.full_name || null,
    bankName: profile.bank_name || null,
    accountType: profile.account_type || null,
    accountNumberMasked: profile.account_number_masked || null,
    accountLast4: profile.account_last4 || null,
    ifscCode: profile.ifsc_code || null,
    salaryAmount: profile.salary_amount == null ? null : Number(profile.salary_amount),
    latestSalaryAmount: profile.latest_salary_amount == null ? null : Number(profile.latest_salary_amount),
    latestSalaryDate: profile.latest_salary_date || null,
    latestSalaryNarration: profile.latest_salary_narration || null,
    salaryCreditCount: Number(profile.salary_credit_count || 0),
    createdAt: profile.created_at || null,
    isFresh: isWithinLast24Hours(profile.created_at)
  }
}

function normalizePanNumber(value) {
  const normalized = String(value || '').trim().toUpperCase()
  return normalized || null
}

const STALE_AA_PRE_CONSENT_SESSION_MS = 30 * 60 * 1000

function getDateValueMs(value) {
  if (!value) return 0
  const parsed = new Date(value)
  const epoch = parsed.getTime()
  return Number.isFinite(epoch) ? epoch : 0
}

// A session/consent that ended in one of these states is done — unsuccessfully —
// not "still pending." Shared by buildAaStatusPayload's phase classification.
const AA_TERMINAL_FAILURE_STATUSES = new Set(['FAILED', 'REJECTED', 'EXPIRED', 'DENIED', 'REVOKED', 'CANCELLED'])

function isStaleAaPreConsentSession(session) {
  if (!session || typeof session !== 'object') return false

  const status = String(session.last_event_status || session.status || '').trim().toUpperCase()
  const consentId = String(session.consent_id || '').trim()
  const updatedAtMs = getDateValueMs(session.updated_at || session.created_at)
  if (!updatedAtMs) return false

  const preConsentStatuses = new Set([
    'PENDING',
    'CONSENT',
    'CONSENT_PENDING',
    'WAITING_FOR_CONSENT',
    'CONSENT_CREATED',
    'CONSENT_CALLBACK_RECEIVED'
  ])

  return !consentId
    && preConsentStatuses.has(status)
    && (Date.now() - updatedAtMs) > STALE_AA_PRE_CONSENT_SESSION_MS
}

function mapLoanProgressResponse(progressRow) {
  if (!progressRow) return null

  return {
    id: progressRow.id,
    userId: progressRow.user_id || null,
    mobileNumber: progressRow.mobile_number || null,
    panNumber: progressRow.pan_number || null,
    currentStep: Number(progressRow.current_step || 1),
    status: progressRow.status || 'ACTIVE',
    updatedAt: progressRow.updated_at || null,
    createdAt: progressRow.created_at || null,
    journeyState: parseJsonObjectSafely(progressRow.journey_state_json) || null
  }
}

async function buildAaStatusPayload({
  db,
  user,
  mobile,
  getLatestCamsSalaryProfile,
  queryWebhookDb,
  parseJsonObject,
  buildCamsProcessedDataModel,
  buildCamsSalaryProfile,
  getLatestCamsPushDataRecord,
  getSimpleAaStatus,
  SIMPLE_AA_STATUS,
  GENERAL_WEBHOOK_DB_NAME,
  isWithinLast24Hours,
  logAaEvent
}) {
  const latestCamsProfile = await getLatestCamsSalaryProfile({
    mobileNumber: mobile,
    panNumber: user.pan_number || '',
    queryWebhookDb,
    parseJsonObject,
    buildCamsProcessedDataModel,
    buildCamsSalaryProfile
  })

  const latestCamsPushDataRecord = await getLatestCamsPushDataRecord({
    mobileNumber: user.mobile_number,
    panNumber: user.pan_number,
    queryWebhookDb
  })

  const moneyoneSessionRows = await db.query(
    `SELECT consent_handle, consent_id, session_id, status, last_event_status, updated_at
     FROM moneyone_sessions
     WHERE user_id = ? OR mobile_number = ?
     ORDER BY updated_at DESC, id DESC
     LIMIT 1`,
    [user.id, mobile]
  )
  const latestMoneyoneSession = moneyoneSessionRows[0] || null
  const effectiveMoneyoneSession = isStaleAaPreConsentSession(latestMoneyoneSession)
    ? null
    : latestMoneyoneSession

  const latestFiDataRows = await db.query(
    `SELECT status, response_payload, analysis_payload, created_at
     FROM moneyone_fi_data_logs
     WHERE user_id = ? OR mobile_number = ? OR consent_id = ? OR consent_handle = ? OR session_id = ?
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [
      user.id,
      mobile,
      effectiveMoneyoneSession?.consent_id || null,
      effectiveMoneyoneSession?.consent_handle || null,
      effectiveMoneyoneSession?.session_id || null
    ]
  )
  const latestFiDataLog = latestFiDataRows[0] || null

  const simpleStatus = getSimpleAaStatus({
    camsProfile: latestCamsProfile,
    pushDataRecord: latestCamsPushDataRecord,
    session: effectiveMoneyoneSession,
    simpleAaStatus: SIMPLE_AA_STATUS
  })

  const mappedCamsProfile = mapCamsProfileResponse(latestCamsProfile, isWithinLast24Hours)
  const sessionStatus = String(effectiveMoneyoneSession?.last_event_status || effectiveMoneyoneSession?.status || '').trim().toUpperCase()
  const fiAnalysis = parseJsonObjectSafely(latestFiDataLog?.analysis_payload) || {}
  const fiResponse = parseJsonObjectSafely(latestFiDataLog?.response_payload) || {}
  const hasFreshProfile = Boolean(mappedCamsProfile?.isFresh)
  const hasPushData = Boolean(latestCamsPushDataRecord?.created_at && hasAaVerificationArtifact(latestCamsPushDataRecord))
  const fiAttempted = Boolean(latestFiDataLog)

  let phase = 'NOT_VERIFIED'
  let label = 'Not Verified'
  let tone = 'idle'
  let helperMessage = 'Start CAMS bank verification to continue.'

  if (simpleStatus === SIMPLE_AA_STATUS.VERIFIED || hasFreshProfile || hasPushData) {
    phase = 'VERIFIED'
    label = 'Verified'
    tone = 'success'
    helperMessage = hasFreshProfile
      ? 'Today\'s CAMS bank data is available. Bank AA is verified.'
      : 'CAMS bank data is available. Bank AA is verified.'
  } else if (sessionStatus === 'ACTIVE') {
    phase = fiAttempted ? 'DATA_PENDING' : 'CONSENT_ACTIVE'
    label = fiAttempted ? 'Data Pending' : 'Consent Active'
    tone = 'pending'
    helperMessage = fiAttempted
      ? 'Consent is active. Waiting for usable CAMS financial data to arrive.'
      : 'Consent is active. CAMS financial data should appear shortly.'
  } else if (AA_TERMINAL_FAILURE_STATUSES.has(sessionStatus)) {
    // A session that reached a terminal failure must NOT fall into the generic
    // "pending" branch below just because it still carries a consent_id/handle —
    // that consent_id belongs to a dead attempt. Reporting PENDING here trapped
    // the frontend polling loop forever (it looked like verification was still in
    // progress) and blocked a fresh consent/iframe from ever being started.
    phase = 'FAILED'
    label = 'Failed'
    tone = 'error'
    helperMessage = 'The previous CAMS verification attempt did not complete. Please try again.'
  } else if (simpleStatus === SIMPLE_AA_STATUS.PENDING || effectiveMoneyoneSession?.consent_id || effectiveMoneyoneSession?.consent_handle || effectiveMoneyoneSession?.session_id) {
    phase = 'PENDING'
    label = 'Pending'
    tone = 'pending'
    helperMessage = 'CAMS verification is in progress.'
  }

  logAaEvent?.('AA_STATUS_BUILT', {
    mobile,
    userId: user?.id || null,
    status: simpleStatus,
    phase,
    consentStatus: sessionStatus || null,
    consentId: effectiveMoneyoneSession?.consent_id || null,
    consentHandle: effectiveMoneyoneSession?.consent_handle || effectiveMoneyoneSession?.session_id || null,
    hasFreshProfile, 
    hasPushData,
    fiAttempted,
    fiStatus: String(latestFiDataLog?.status || '').trim().toUpperCase() || null,
    fiAccountsDetected: Number(fiAnalysis?.accountsDetected || 0),
    fiTransactionsDetected: Number(fiAnalysis?.transactionCount || 0),
    camsProfileCreatedAt: mappedCamsProfile?.createdAt || null,
    updatedAt: mappedCamsProfile?.createdAt || latestCamsPushDataRecord?.created_at || latestFiDataLog?.created_at || effectiveMoneyoneSession?.updated_at || null
  })

  return {
    status: simpleStatus,
    phase,
    label,
    tone,
    helperMessage,
    sourceDb: GENERAL_WEBHOOK_DB_NAME,
    consentStatus: sessionStatus || null,
    consentId: effectiveMoneyoneSession?.consent_id || null,
    consentHandle: effectiveMoneyoneSession?.consent_handle || effectiveMoneyoneSession?.session_id || null,
    hasFreshProfile,
    hasPushData,
    fiData: {
      attempted: fiAttempted,
      status: String(latestFiDataLog?.status || '').trim().toUpperCase() || null,
      accountsDetected: Number(fiAnalysis?.accountsDetected || 0),
      transactionsDetected: Number(fiAnalysis?.transactionCount || 0),
      salaryCreditCount: Number(fiAnalysis?.salaryCreditCount || 0),
      rawStatusCode: fiResponse?.statusCode || null,
      rawMessage: fiResponse?.message || fiResponse?.statusMessage || null,
      updatedAt: latestFiDataLog?.created_at || null
    },
    updatedAt: mappedCamsProfile?.createdAt || latestCamsPushDataRecord?.created_at || latestFiDataLog?.created_at || effectiveMoneyoneSession?.updated_at || null,
    camsProfile: mappedCamsProfile,
    camsProfileRaw: latestCamsProfile
  }
}

function buildClientFacingOfferMessage({
  currentOfferDecision = null,
  currentOfferAmount = 0,
  resolvedAaSignals = null,
  effectiveUnderwritingSnapshot = null
} = {}) {
  const approved = Boolean(currentOfferDecision?.approved) && Number(currentOfferAmount || 0) > 0
  const salaryAmount = Number(
    resolvedAaSignals?.monthlySalary
    ?? effectiveUnderwritingSnapshot?.monthlySalary
    ?? effectiveUnderwritingSnapshot?.totalSalary
    ?? 0
  )
  const salaryKnown = Number.isFinite(salaryAmount) && salaryAmount > 0

  if (approved) {
    if (salaryKnown) {
      return `Client saw approved offer of Rs.${Number(currentOfferAmount).toLocaleString('en-IN')} with salary signal Rs.${salaryAmount.toLocaleString('en-IN')}.`
    }
    return `Client saw approved offer of Rs.${Number(currentOfferAmount).toLocaleString('en-IN')} but salary signal was missing in the refresh response.`
  }

  if (salaryKnown) {
    return `Client saw a salary signal of Rs.${salaryAmount.toLocaleString('en-IN')} but the offer was not approved.`
  }

  return 'Client did not receive a verified salary signal in the current offer refresh.'
}

function buildAaPendingCurrentOfferDecision({ sourceContext = 'unknown', aaSignals = null } = {}) {
  const salaryLikeCreditCount = Number(aaSignals?.salaryLikeCreditCount || 0)
  const latestSalaryLikeAmount = Number(aaSignals?.latestSalaryAmount || 0)
  const latestSalaryNarration = String(aaSignals?.latestSalaryNarration || '').trim()
  const hasPartialSalaryEvidence = salaryLikeCreditCount > 0
  const processingMessage = 'Your bank data is being verified. This usually takes a few seconds.'
  const salaryEvidenceSummary = hasPartialSalaryEvidence
    ? `${salaryLikeCreditCount} salary-like AA credit${salaryLikeCreditCount === 1 ? '' : 's'} detected${latestSalaryLikeAmount > 0 ? `, latest Rs.${latestSalaryLikeAmount.toLocaleString('en-IN')}` : ''}${latestSalaryNarration ? ` (${latestSalaryNarration})` : ''}. At least 3 salary credits are required for final offer.`
    : null
  const reason = salaryEvidenceSummary || 'Waiting for AA data before final offer'
  const explanation = salaryEvidenceSummary || processingMessage
  return {
    approved: false,
    isEligible: false,
    amount: 0,
    offeredAmount: 0,
    decisionStatus: 'PENDING',
    ruleCode: 'AA_PENDING',
    reason,
    displayReason: explanation,
    decisionExplanationTitle: hasPartialSalaryEvidence ? 'Salary history incomplete' : 'Verifying bank data',
    decisionExplanation: explanation,
    decisionMethod: 'PENDING_AA',
    decisionSignalSummary: hasPartialSalaryEvidence
      ? `AA salary verification is pending for ${sourceContext}: ${salaryEvidenceSummary}`
      : `AA salary verification is still pending for ${sourceContext}.`,
    segmentCode: null,
    productCode: null,
    pricing: null,
    maxTenureDays: null,
    salaryAmount: null,
    salarySource: null,
    salaryDetectionMode: null
  }
}

function buildAaSalaryNotFoundDecision({ sourceContext = 'unknown' } = {}) {
  const reason = 'Salary could not be detected in the account data shared via Account Aggregator.'
  return {
    approved: false,
    isEligible: false,
    amount: 0,
    offeredAmount: 0,
    decisionStatus: 'NOT_ELIGIBLE',
    ruleCode: 'SALARY_NOT_FOUND',
    reason,
    displayReason: reason,
    decisionExplanationTitle: 'Salary not found',
    decisionExplanation: reason,
    decisionMethod: 'AA_SALARY_NOT_FOUND',
    decisionSignalSummary: `AA data received but no salary detected for ${sourceContext}.`,
    segmentCode: null,
    productCode: null,
    pricing: null,
    maxTenureDays: null,
    salaryAmount: null,
    salarySource: null,
    salaryDetectionMode: null
  }
}

// CAMS ingest lands in two stages. The raw Processed_Data webhook row appears first;
// the structured batch (cams_processed_data_batches -> _accounts -> _transactions) and
// its cams_salary_profiles row follow a few seconds later. In that gap
// getLatestCamsSalaryProfile synthesizes a provisional profile straight from the raw
// payload (see getLatestCamsSalaryProfileFromWebhookLogs, which returns id/batch_id as
// null), so "a profile exists" is not the same as "the data has been analyzed", and
// salary detection has nothing to read yet.
//
// Measured over 1 Jul - 18 Aug 2026: of 29 applicants who received SALARY_NOT_FOUND, 18
// got it before any analyzed profile existed. Those profiles then landed 2-29s later
// (median 8s) and 10 of them carried a salary. A decline inside that window is a race,
// not a verdict, so hold at AA_PENDING until the analyzed profile arrives or the window
// closes.
const AA_INGEST_SETTLE_WINDOW_MS = Number(process.env.AA_INGEST_SETTLE_WINDOW_MS || 120000)

function isAnalyzedCamsProfile(camsProfileRaw) {
  return Boolean(camsProfileRaw && (camsProfileRaw.batch_id || camsProfileRaw.id))
}

function isAaIngestSettled({ camsProfileRaw = null, aaUpdatedAt = null } = {}) {
  if (isAnalyzedCamsProfile(camsProfileRaw)) return true
  const anchorMs = aaUpdatedAt ? new Date(aaUpdatedAt).getTime() : NaN
  // Holding requires positive evidence that the ingest is still young. Without a usable
  // anchor we cannot prove that, so fall back to the pre-gate behaviour rather than
  // parking the applicant on "verifying bank data" forever.
  if (!Number.isFinite(anchorMs)) return true
  return (Date.now() - anchorMs) >= AA_INGEST_SETTLE_WINDOW_MS
}

function registerSupportRoutes(app, deps) {
  const {
    db,
    getLatestCamsSalaryProfile,
    queryWebhookDb,
    parseJsonObject,
    buildCamsProcessedDataModel,
    buildCamsSalaryProfile,
    ACTIVE_BRE_ENGINE_VERSION,
    getLatestCamsPushDataRecord,
    getSimpleAaStatus,
    SIMPLE_AA_STATUS,
    GENERAL_WEBHOOK_DB_NAME,
    mapEAadhaarRowToResponse,
    isWithinLast24Hours,
    getBreRuleConfigFromDb,
    getRecentCamsSalarySignal,
    deriveCrifUnderwritingSignals,
    buildFinncubeUnderwritingSnapshot,
    buildSanctionLetterContent,
    findActiveBrePass,
    applyBrePassToUnderwritingSnapshot,
    applyBrePassToDecision,
    normalizeFinalOfferDecision,
    evaluateEligibilityDecision,
    logAaEvent,
    getRuntimeFeatureConfigFromDb,
    insertOfferDecisionAuditLog,
    verifyUserAccessToken,
    extractBearerToken,
    buildSanctionLetterViewUrl,
    buildSanctionLetterDownloadUrl
  } = deps

  const inferJourneyStepCode = (currentStep, journeyState = {}) => {
    const explicitStepCode = String(journeyState?.currentStepCode || '').trim()
    if (explicitStepCode) return explicitStepCode

    const stepMap = {
      1: 'PROFILE_STARTED',
      2: 'AA_CONSENT',
      3: 'BANK_DETAILS',
      4: 'SELFIE_CAPTURE',
      5: 'DIGILOCKER_AADHAAR',
      6: 'LOAN_SUMMARY',
      7: 'PENNY_DROP',
      8: 'DISBURSEMENT_READY',
      9: 'DISBURSED'
    }

    if (journeyState?.aadhaarFetchState?.fetched) return 'DIGILOCKER_AADHAAR'
    if (journeyState?.verificationData?.faceMatchDone) return 'FACE_MATCH'
    if (journeyState?.bankDetails?.accountNumber && journeyState?.bankDetails?.ifscCode) return 'BANK_DETAILS'
    return stepMap[Number(currentStep)] || `STEP_${Number(currentStep) || 1}`
  }

  const extractJourneyError = (journeyState = {}) => {
    const candidates = [
      journeyState?.popup?.type === 'error' ? journeyState?.popup?.message : '',
      journeyState?.aadhaarFetchState?.error,
      journeyState?.digilockerState?.error,
      journeyState?.moneyOneState?.error
    ]
    const message = String(candidates.find(Boolean) || '').trim()
    return {
      code: message ? 'JOURNEY_ERROR' : null,
      message: message || null
    }
  }

  const logJourneyStepEvent = async ({
    userId = null,
    mobileNumber = null,
    panNumber = null,
    loanId = null,
    stepCode = '',
    stepNumber = 1,
    eventType = 'SAVED',
    eventStatus = 'SUCCESS',
    errorCode = null,
    eventMessage = null,
    requestPayload = null,
    responsePayload = null
  } = {}) => {
    try {
      if (!stepCode) return
      await db.execute(
        `INSERT INTO journey_step_events
         (user_id, mobile_number, pan_number, loan_id, step_code, step_number, event_type, event_status, error_code, event_message, request_payload, response_payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          Number.isFinite(userId) ? userId : null,
          mobileNumber || null,
          panNumber || null,
          loanId || null,
          stepCode,
          Number.isFinite(Number(stepNumber)) ? Number(stepNumber) : 1,
          eventType,
          eventStatus,
          errorCode || null,
          eventMessage || null,
          requestPayload ? JSON.stringify(requestPayload) : null,
          responsePayload ? JSON.stringify(responsePayload) : null
        ]
      )
    } catch (error) {
      console.error('Journey step event log error:', error.message)
    }
  }

  const buildRenderedSanctionLetterHtml = (row) => {
    if (!row || typeof buildSanctionLetterContent !== 'function') return null

    try {
      const resolvedSanctionedAmount = resolveLoanJourneyPrincipalAmount(row)
      const rendered = buildSanctionLetterContent({
        loanId: row.loan_id,
        customerName: String(row.customer_name || 'Customer').trim(),
        customerAddress: row.customer_address,
        dateOfBirth: row.date_of_birth,
        email: row.email,
        mobile: row.mobile_number,
        panNumber: row.pan_number,
        aadhaarLast4: row.aadhaar_last4,
        sanctionedAmount: resolvedSanctionedAmount,
        processingFee: toPositiveNumber(row.processing_fee ?? row.processingFee),
        gstAmount: toPositiveNumber(row.gst_amount ?? row.gstAmount),
        finalDisbursement: toPositiveNumber(row.final_disbursement ?? row.finalDisbursement),
        tenureDays: resolveJourneyTenureDays(row),
        totalInterestCharge: toPositiveNumber(row.total_interest_charge ?? row.totalInterestCharge),
        totalRepaymentAmount: toPositiveNumber(row.total_repayment_amount ?? row.totalRepaymentAmount),
        repaymentDate: row.repayment_date,
        disbursedAt: row.disbursed_at || null,
        bankName: row.bank_name,
        accountLast4: row.account_last4,
        ifscCode: row.ifsc_code
      })
      return String(rendered?.html || '').trim() || null
    } catch (_error) {
      return null
    }
  }

  const resolveJourneyTenureDays = (row = {}) => {
    const explicitTenureDays = Number.isFinite(Number(row.selected_tenure_days)) && Number(row.selected_tenure_days) > 0
      ? Number(row.selected_tenure_days)
      : (Number.isFinite(Number(row.tenure_days)) && Number(row.tenure_days) > 0 ? Number(row.tenure_days) : null)
    const parseDate = (value) => {
      if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? null : new Date(value)
      }
      const text = String(value || '').trim()
      if (!text) return null
      const isoMatch = text.match(/^(\d{4})[-/](\d{2})[-/](\d{2})$/)
      if (isoMatch) {
        const [, year, month, day] = isoMatch
        const parsed = new Date(Number(year), Number(month) - 1, Number(day))
        return Number.isNaN(parsed.getTime()) ? null : parsed
      }
      const dmyMatch = text.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/)
      if (dmyMatch) {
        const [, day, month, year] = dmyMatch
        const parsed = new Date(Number(year), Number(month) - 1, Number(day))
        return Number.isNaN(parsed.getTime()) ? null : parsed
      }
      const direct = new Date(text)
      return Number.isNaN(direct.getTime()) ? null : direct
    }
    const startDate = parseDate(row.disbursed_at || row.disbursedAt || null)
    const endDate = parseDate(row.repayment_date || row.repaymentDate || null)
    if (startDate && endDate) {
      startDate.setHours(0, 0, 0, 0)
      endDate.setHours(0, 0, 0, 0)
      const inferred = Math.max(1, Math.round((endDate.getTime() - startDate.getTime()) / (24 * 60 * 60 * 1000)))
      if (Number.isFinite(inferred) && inferred > 0) {
        return inferred
      }
    }
    return explicitTenureDays || null
  }

  app.get('/api/health', async (_req, res) => {
    try {
      await db.query('SELECT 1 AS ok')
      res.json({ backend: 'ok', db: 'ok', status: 'ok', database: process.env.DB_NAME || null })
    } catch (err) {
      res.status(500).json({ backend: 'ok', db: 'error', status: 'error', error: err.message })
    }
  })

  app.get('/api/runtime-feature-config', async (_req, res) => {
    try {
      const config = await getRuntimeFeatureConfigFromDb()
      res.json({
        success: true,
        config: {
          loanProgressSaveEnabled: Boolean(config.loanProgressSaveEnabled)
        }
      })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/record-lead', async (req, res) => {
    const { mobile, pan, kioskId } = req.body
    if (!mobile) return res.status(400).json({ error: 'Mobile is required' })

    try {
      const sql = `INSERT INTO leads (mobile_number, pan_number, kiosk_id) 
                   VALUES (?, ?, ?) 
                   ON DUPLICATE KEY UPDATE pan_number = VALUES(pan_number), updated_at = CURRENT_TIMESTAMP`
      await executeWithTimeout(
        db.execute(sql, [mobile, pan || null, kioskId || null]),
        8000,
        'Lead recording timed out'
      )
      res.json({ success: true, message: 'Lead recorded' })
    } catch (err) {
      console.error('Lead recording error:', err.message)
      if (err?.code === 'OP_TIMEOUT' || err?.code === 'ETIMEDOUT') {
        return res.status(202).json({
          success: true,
          queued: true,
          message: 'Lead save delayed due to DB timeout; please continue.'
        })
      }
      res.status(500).json({ error: err.message })
    }
  })

  app.get('/api/loan-progress', async (req, res) => {
    const { mobile } = req.query
    if (!mobile) return res.status(400).json({ success: false, message: 'Mobile is required' })

    try {
      const userRows = await db.query(
        `SELECT id, mobile_number, pan_number
         FROM users
         WHERE mobile_number = ?
         LIMIT 1`,
        [mobile]
      )
      const user = userRows[0] || null
      const normalizedPan = normalizePanNumber(user?.pan_number)

      const progressRows = await db.query(
        `SELECT id, user_id, mobile_number, pan_number, current_step, journey_state_json, status, created_at, updated_at
         FROM loan_application_progress
         WHERE mobile_number = ?
            OR user_id = ?
            OR (? IS NOT NULL AND pan_number = ?)
         ORDER BY updated_at DESC, id DESC
         LIMIT 1`,
        [mobile, user?.id || null, normalizedPan, normalizedPan]
      )

      let mappedProgress = mapLoanProgressResponse(progressRows[0] || null)

      // Fallback merge from user_reference_hints if available
      try {
        const refHintRows = await db.query(
          `SELECT ref1_name, ref1_mobile, ref1_relation, ref2_name, ref2_mobile, ref2_relation
           FROM user_reference_hints
           WHERE mobile_number = ?
           LIMIT 1`,
          [mobile]
        )
        const refRow = refHintRows[0] || null
        if (refRow && mappedProgress?.journeyState) {
          const js = mappedProgress.journeyState
          if ((!js.reference1 || (!js.reference1.name && !js.reference1.mobile)) && (refRow.ref1_name || refRow.ref1_mobile)) {
            js.reference1 = { name: refRow.ref1_name || '', mobile: refRow.ref1_mobile || '', relation: refRow.ref1_relation || 'Father' }
          }
          if ((!js.reference2 || (!js.reference2.name && !js.reference2.mobile)) && (refRow.ref2_name || refRow.ref2_mobile)) {
            js.reference2 = { name: refRow.ref2_name || '', mobile: refRow.ref2_mobile || '', relation: refRow.ref2_relation || 'Mother' }
          }
        }
      } catch (_e) {}

      res.json({
        success: true,
        progress: mappedProgress
      })
    } catch (error) {
      res.status(500).json({ success: false, error: 'Database error', details: error.message })
    }
  })

  app.post('/api/loan-progress/save', async (req, res) => {
    const { mobile, panNumber, currentStep, journeyState } = req.body || {}
    if (!mobile) return res.status(400).json({ success: false, message: 'Mobile is required' })
    if (!journeyState || typeof journeyState !== 'object') {
      return res.status(400).json({ success: false, message: 'journeyState is required' })
    }

    try {
      const userRows = await db.query(
        `SELECT id, mobile_number, pan_number
         FROM users
         WHERE mobile_number = ?
         LIMIT 1`,
        [mobile]
      )
      const user = userRows[0] || null
      const resolvedPan = normalizePanNumber(panNumber || user?.pan_number)
      const safeCurrentStep = Number.isFinite(Number(currentStep)) ? Number(currentStep) : 1
      const savedProgress = await db.query('SELECT journey_state_json FROM loan_application_progress WHERE mobile_number = ? LIMIT 1', [mobile])
      const savedRevisionState = typeof savedProgress[0]?.journey_state_json === 'string'
        ? JSON.parse(savedProgress[0].journey_state_json) : savedProgress[0]?.journey_state_json
      const savedRevision = Number(savedRevisionState?.loanJourney?.termsRevision || savedRevisionState?.termsRevision || 0)
      if (savedRevision && Number(journeyState?.loanJourney?.termsRevision || 0) !== savedRevision) {
        return res.status(409).json({ success: false, code: 'TERMS_REVISED', message: 'Loan terms changed. Reload before continuing.' })
      }

      // Save to user_reference_hints table if references are present
      const ref1 = journeyState?.reference1 || req.body?.reference1 || null
      const ref2 = journeyState?.reference2 || req.body?.reference2 || null
      const ref1Name = String(ref1?.name || '').trim()
      const ref1Mob = String(ref1?.mobile || ref1?.number || '').replace(/\D/g, '').slice(-10)
      const ref1Rel = String(ref1?.relation || 'Father').trim()
      const ref2Name = String(ref2?.name || '').trim()
      const ref2Mob = String(ref2?.mobile || ref2?.number || '').replace(/\D/g, '').slice(-10)
      const ref2Rel = String(ref2?.relation || 'Mother').trim()

      if (ref1Name || ref1Mob || ref2Name || ref2Mob) {
        try {
          await db.execute(
            `CREATE TABLE IF NOT EXISTS user_reference_hints (
               id INT AUTO_INCREMENT PRIMARY KEY,
               user_id INT NULL,
               mobile_number VARCHAR(15) NOT NULL,
               ref1_name VARCHAR(255) NULL,
               ref1_mobile VARCHAR(15) NULL,
               ref1_relation VARCHAR(50) NULL,
               ref2_name VARCHAR(255) NULL,
               ref2_mobile VARCHAR(15) NULL,
               ref2_relation VARCHAR(50) NULL,
               created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
               updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
               UNIQUE KEY uniq_user_ref_hints_mobile (mobile_number)
            )`
          )
          await db.execute(
            `INSERT INTO user_reference_hints (
               user_id, mobile_number, ref1_name, ref1_mobile, ref1_relation, ref2_name, ref2_mobile, ref2_relation
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               user_id = VALUES(user_id),
               ref1_name = COALESCE(VALUES(ref1_name), ref1_name),
               ref1_mobile = COALESCE(VALUES(ref1_mobile), ref1_mobile),
               ref1_relation = COALESCE(VALUES(ref1_relation), ref1_relation),
               ref2_name = COALESCE(VALUES(ref2_name), ref2_name),
               ref2_mobile = COALESCE(VALUES(ref2_mobile), ref2_mobile),
               ref2_relation = COALESCE(VALUES(ref2_relation), ref2_relation),
               updated_at = CURRENT_TIMESTAMP`,
            [user?.id || null, mobile, ref1Name || null, ref1Mob || null, ref1Rel, ref2Name || null, ref2Mob || null, ref2Rel]
          )
        } catch (_refTableErr) {
          console.error('user_reference_hints save error:', _refTableErr.message)
        }
      }

      const journeyStateJson = JSON.stringify(journeyState)
      const stepCode = inferJourneyStepCode(safeCurrentStep, journeyState)
      const journeyError = extractJourneyError(journeyState)
      const completedAt = journeyError.message ? null : new Date()
      const linkedLoanId = String(journeyState?.loanJourney?.loanId || '').trim() || null

      await db.execute(
        `INSERT INTO loan_application_progress (
            user_id,
            mobile_number,
            pan_number,
            current_step,
            journey_state_json,
            status,
            last_completed_step_code,
            last_completed_step_at,
            last_error_code,
            last_error_message
         ) VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
            user_id = VALUES(user_id),
            pan_number = VALUES(pan_number),
            current_step = VALUES(current_step),
            journey_state_json = VALUES(journey_state_json),
            last_completed_step_code = VALUES(last_completed_step_code),
            last_completed_step_at = VALUES(last_completed_step_at),
            last_error_code = VALUES(last_error_code),
            last_error_message = VALUES(last_error_message),
            status = 'ACTIVE',
            updated_at = CURRENT_TIMESTAMP`,
        [
          user?.id || null,
          mobile,
          resolvedPan,
          safeCurrentStep,
          journeyStateJson,
          stepCode,
          completedAt,
          journeyError.code,
          journeyError.message
        ]
      )

      await logJourneyStepEvent({
        userId: user?.id || null,
        mobileNumber: mobile,
        panNumber: resolvedPan,
        loanId: linkedLoanId,
        stepCode,
        stepNumber: safeCurrentStep,
        eventType: 'SAVED',
        eventStatus: journeyError.message ? 'FAILED' : 'SUCCESS',
        errorCode: journeyError.code,
        eventMessage: journeyError.message || 'Journey progress saved',
        requestPayload: {
          currentStep: safeCurrentStep
        }
      })

      const savedRows = await db.query(
        `SELECT id, user_id, mobile_number, pan_number, current_step, journey_state_json, status, created_at, updated_at
         FROM loan_application_progress
         WHERE mobile_number = ?
         LIMIT 1`,
        [mobile]
      )

      res.json({
        success: true,
        progress: mapLoanProgressResponse(savedRows[0] || null)
      })
    } catch (error) {
      res.status(500).json({ success: false, error: 'Database error', details: error.message })
    }
  })

  app.post('/api/user-reference-hints', async (req, res) => {
    const { mobile, userId, reference1, reference2, companyName, salaryBracket } = req.body || {}
    if (!mobile) return res.status(400).json({ success: false, message: 'Mobile is required' })
    const ref1Name = String(reference1?.name || '').trim()
    const ref1Mob = String(reference1?.mobile || reference1?.number || '').replace(/\D/g, '').slice(-10)
    const ref1Rel = String(reference1?.relation || 'Father').trim()
    const ref2Name = String(reference2?.name || '').trim()
    const ref2Mob = String(reference2?.mobile || reference2?.number || '').replace(/\D/g, '').slice(-10)
    const ref2Rel = String(reference2?.relation || 'Mother').trim()

    try {
      await db.execute(
        `CREATE TABLE IF NOT EXISTS user_reference_hints (
           id INT AUTO_INCREMENT PRIMARY KEY,
           user_id INT NULL,
           mobile_number VARCHAR(15) NOT NULL,
           ref1_name VARCHAR(255) NULL,
           ref1_mobile VARCHAR(15) NULL,
           ref1_relation VARCHAR(50) NULL,
           ref2_name VARCHAR(255) NULL,
           ref2_mobile VARCHAR(15) NULL,
           ref2_relation VARCHAR(50) NULL,
           created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
           updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
           UNIQUE KEY uniq_user_ref_hints_mobile (mobile_number)
        )`
      )
      await db.execute(
        `INSERT INTO user_reference_hints (
           user_id, mobile_number, ref1_name, ref1_mobile, ref1_relation, ref2_name, ref2_mobile, ref2_relation
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           user_id = VALUES(user_id),
           ref1_name = VALUES(ref1_name),
           ref1_mobile = VALUES(ref1_mobile),
           ref1_relation = VALUES(ref1_relation),
           ref2_name = VALUES(ref2_name),
           ref2_mobile = VALUES(ref2_mobile),
           ref2_relation = VALUES(ref2_relation),
           updated_at = CURRENT_TIMESTAMP`,
        [Number(userId) || null, mobile, ref1Name || null, ref1Mob || null, ref1Rel, ref2Name || null, ref2Mob || null, ref2Rel]
      )

      if (companyName && salaryBracket) {
        try {
          await upsertUserSalaryHint({
            db,
            user: null,
            mobile,
            companyName,
            salaryBracket,
            sourceContext: 'dashboard_salary_modal'
          })
        } catch (salErr) {
          console.error('Error saving user salary hint in user-reference-hints:', salErr.message)
        }
      }

      res.json({ success: true, message: 'Reference hints saved successfully' })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/user-salary-hints', async (req, res) => {
    const { mobile, userId, companyName, salaryBracket, sourceContext } = req.body || {}
    if (!mobile) return res.status(400).json({ success: false, message: 'Mobile is required' })
    try {
      const saved = await upsertUserSalaryHint({
        db,
        user: userId ? { id: userId } : null,
        mobile,
        companyName,
        salaryBracket,
        sourceContext: sourceContext || 'dashboard_salary_modal'
      })
      res.json({ success: true, saved, message: 'Salary hint saved successfully' })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/user-reference-hints', async (req, res) => {
    const { mobile } = req.query
    if (!mobile) return res.status(400).json({ success: false, message: 'Mobile is required' })
    try {
      const [refRows, salRows] = await Promise.all([
        db.query(
          `SELECT ref1_name, ref1_mobile, ref1_relation, ref2_name, ref2_mobile, ref2_relation
           FROM user_reference_hints
           WHERE mobile_number = ?
           LIMIT 1`,
          [mobile]
        ).catch(() => []),
        db.query(
          `SELECT company_name, salary_bracket
           FROM user_salary_hints
           WHERE mobile_number = ?
           ORDER BY updated_at DESC, id DESC
           LIMIT 1`,
          [mobile]
        ).catch(() => [])
      ])
      res.json({
        success: true,
        reference1: refRows[0] ? { name: refRows[0].ref1_name || '', mobile: refRows[0].ref1_mobile || '', relation: refRows[0].ref1_relation || 'Father' } : null,
        reference2: refRows[0] ? { name: refRows[0].ref2_name || '', mobile: refRows[0].ref2_mobile || '', relation: refRows[0].ref2_relation || 'Mother' } : null,
        companyName: salRows[0]?.company_name || '',
        salaryBracket: salRows[0]?.salary_bracket || ''
      })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/loan-progress/clear', async (req, res) => {
    const mobile = String(req.body?.mobile || '').trim()
    const userId = Number(req.body?.userId)
    const panNumber = normalizePanNumber(req.body?.panNumber || req.body?.pan || '')
    const loanId = String(req.body?.loanId || '').trim()

    if (!mobile && !(Number.isFinite(userId) && userId > 0) && !panNumber && !loanId) {
      return res.status(400).json({ success: false, message: 'mobile, userId, panNumber, or loanId is required' })
    }

    try {
      const conditions = []
      const params = []
      if (mobile) {
        conditions.push('mobile_number = ?')
        params.push(mobile)
      }
      if (Number.isFinite(userId) && userId > 0) {
        conditions.push('user_id = ?')
        params.push(userId)
      }
      if (panNumber) {
        conditions.push('pan_number = ?')
        params.push(panNumber)
      }

      {
        const protectedRows = await db.query(`SELECT loan_id FROM loan_journeys
          WHERE last_error_code = 'TERMS_REVISED' AND disbursed_at IS NULL
          AND ((? <> '' AND loan_id = ?) OR (? <> '' AND mobile_number = ?) OR (? IS NOT NULL AND user_id = ?)) LIMIT 1`,
          [loanId, loanId, mobile, mobile, Number.isFinite(userId) ? userId : null, Number.isFinite(userId) ? userId : null])
        if (protectedRows.length) {
          return res.status(409).json({ success: false, code: 'TERMS_REVISED', message: 'Updated loan terms are awaiting review. Reload the application.' })
        }
      }
      const result = await db.execute(
        `DELETE FROM loan_application_progress WHERE ${conditions.join(' OR ')}`,
        params
      )

      let incompleteLoanCleanup = null
      if (loanId) {
        const loanRows = await db.query(
          `SELECT loan_id, stage
           FROM loan_journeys
           WHERE loan_id = ?
           LIMIT 1`,
          [loanId]
        )
        const loanRow = loanRows[0] || null
        const loanStage = String(loanRow?.stage || '').trim().toUpperCase()
        const disbursedEvidenceRows = await db.query(
          `SELECT
             EXISTS(
               SELECT 1
               FROM loan_journeys lj
               WHERE lj.loan_id = ?
                 AND (
                   UPPER(COALESCE(lj.stage, '')) = 'DISBURSED'
                   OR lj.disbursed_at IS NOT NULL
                 )
             ) AS has_journey_disbursed,
             EXISTS(
               SELECT 1
               FROM loan_applications la
               WHERE la.loan_id = ?
                 AND UPPER(COALESCE(la.application_status, '')) = 'DISBURSED'
             ) AS has_application_disbursed,
             EXISTS(
               SELECT 1
               FROM collection_cases cc
               WHERE cc.loan_id = ?
                 AND UPPER(COALESCE(cc.status, '')) IN ('DISBURSED', 'OPEN', 'ACTIVE', 'RESOLVED', 'CLOSED')
             ) AS has_collection_case,
             EXISTS(
               SELECT 1
               FROM loan_ledger_entries lle
               WHERE lle.loan_id = ?
                 AND UPPER(COALESCE(lle.entry_type, '')) = 'DISBURSAL'
                 AND UPPER(COALESCE(lle.status, '')) = 'SUCCESS'
             ) AS has_ledger_disbursal`,
          [loanId, loanId, loanId, loanId]
        )
        const disbursedEvidence = disbursedEvidenceRows[0] || {}
        const hasDisbursalEvidence = [
          Number(disbursedEvidence.has_journey_disbursed || 0) > 0,
          Number(disbursedEvidence.has_application_disbursed || 0) > 0,
          Number(disbursedEvidence.has_collection_case || 0) > 0,
          Number(disbursedEvidence.has_ledger_disbursal || 0) > 0
        ].some(Boolean)

        if (hasDisbursalEvidence) {
          incompleteLoanCleanup = {
            loanId,
            stage: loanStage || null,
            cleared: false,
            blocked: true,
            reason: 'disbursed_evidence_found'
          }
        } else if (loanRow && loanStage && loanStage !== 'DISBURSED') {
          await db.execute(`DELETE FROM sanction_letter_documents WHERE loan_id = ?`, [loanId])
          await db.execute(`DELETE FROM sanction_letter_links WHERE loan_id = ?`, [loanId])
          await db.execute(`DELETE FROM collection_cases WHERE loan_id = ?`, [loanId])
          await db.execute(`DELETE FROM loan_ledger_entries WHERE loan_id = ?`, [loanId])
          await db.execute(
            `UPDATE loan_journeys
             SET stage = 'APPLICATION_CLEARED',
                 updated_at = CURRENT_TIMESTAMP
             WHERE loan_id = ?`,
            [loanId]
          )
          incompleteLoanCleanup = { loanId, stage: loanStage, cleared: true }
        } else if (loanRow) {
          incompleteLoanCleanup = { loanId, stage: loanStage || null, cleared: false }
        }
      }

      res.json({
        success: true,
        cleared: true,
        affectedRows: result?.affectedRows || 0,
        incompleteLoanCleanup
      })
    } catch (error) {
      res.status(500).json({ success: false, error: 'Database error', details: error.message })
    }
  })

  app.get('/api/user-data', async (req, res) => {
    const { mobile } = req.query
    let salaryCompanyName = String(req.query?.salaryCompanyName || '').trim()
    let salaryBracket = String(req.query?.salaryBracket || '').trim()
    if (!mobile) return res.status(400).json({ message: 'Mobile is required' })

    const accessToken = extractBearerToken(req.headers.authorization)
    if (!accessToken) {
      return res.status(401).json({ success: false, message: 'Missing bearer token' })
    }

    const tokenVerification = verifyUserAccessToken(accessToken)
    if (!tokenVerification.valid) {
      return res.status(401).json({
        success: false,
        message: tokenVerification.message || 'Invalid bearer token',
        code: tokenVerification.code || 'TOKEN_INVALID'
      })
    }

    if (String(tokenVerification.payload.mobile || '').trim() !== String(mobile || '').trim()) {
      return res.status(403).json({
        success: false,
        message: 'Access token mobile does not match requested mobile',
        code: 'TOKEN_MOBILE_MISMATCH'
      })
    }

    try {
      const results = await db.query(`SELECT * FROM users WHERE mobile_number = ?`, [mobile])
      if (results.length > 0) {
        const user = results[0]
        if (!salaryCompanyName || !salaryBracket) {
          try {
            const savedHintRows = await db.query(
              `SELECT company_name, salary_bracket
               FROM user_salary_hints
               WHERE mobile_number = ?
               ORDER BY updated_at DESC, id DESC
               LIMIT 1`,
              [mobile]
            )
            if (savedHintRows[0]) {
              salaryCompanyName = salaryCompanyName || String(savedHintRows[0].company_name || '').trim()
              salaryBracket = salaryBracket || String(savedHintRows[0].salary_bracket || '').trim()
            }
          } catch (error) {
            console.error('User salary hint fetch error:', error.message)
          }
        }
        if (salaryCompanyName && salaryBracket) {
          try {
            await upsertUserSalaryHint({
              db,
              user,
              mobile,
              companyName: salaryCompanyName,
              salaryBracket,
              sourceContext: 'user_data_query_hint'
            })
          } catch (error) {
            console.error('User salary hint upsert error:', error.message)
          }
        }
        const [
          panRows,
          eligibilityRows,
          creditBureauRows,
          bankVerificationRows,
          aadhaarVerificationRows,
          latestLoanJourneyRows,
          sanctionLetterRowsInit,
          disbursedLoanRows,
          latestOfferSalaryRows
        ] = await Promise.all([
          db.query(
            `SELECT aadhaar_number, address_json, pan, fullname, dob
             FROM pan_details 
             WHERE user_id = ? OR mobile_number = ? 
             ORDER BY verified_at DESC, id DESC 
             LIMIT 1`,
            [user.id, mobile]
          ),
          db.query(
            `SELECT cibil_score
             FROM eligibility_checks
             WHERE user_id = ?
             ORDER BY checked_at DESC, id DESC
             LIMIT 1`,
            [user.id]
          ),
          db.query(
            `SELECT provider_name, inquiry_ref_no, bureau_status, credit_score, applicant_name, report_generated_at, parsed_summary
             FROM credit_bureau_checks
             WHERE (user_id = ? OR pan_number = ?)
               AND (
                   credit_score IS NOT NULL
                   OR bureau_status = 'SUCCESS'
                   OR report_html IS NOT NULL
                   OR decoded_report_type IS NOT NULL
               )
             ORDER BY created_at DESC, id DESC
             LIMIT 1`,
            [user.id, user.pan_number || '']
          ),
          db.query(
            `SELECT beneficiary_name, ifsc_code, account_last4, request_payload, created_at
             FROM bank_verification_logs
             WHERE mobile_number = ? AND verification_status = 'SUCCESS'
             ORDER BY created_at DESC, id DESC
             LIMIT 1`,
            [mobile]
          ),
          db.query(
            `SELECT request_id, name, masked_uid, aadhaar_last4, dob, gender, address, district, city, state, pincode, country,
                    photo_url, aadhaar_pdf_url, aadhaar_jpeg_url, x509_subject_name, valid_aadhaar_dsc, updated_at
             FROM e_aadhaar_verifications
             WHERE (user_id = ? OR mobile_number = ? OR email = ?)
               AND aadhaar_last4 IS NOT NULL
             ORDER BY updated_at DESC, id DESC
             LIMIT 1`,
            [user.id, mobile, user.email || '']
          ),
          db.query(
            `SELECT loan_id, stage, payment_status, disbursed_at, closed_at, sanctioned_amount, processing_fee, gst_amount,
                    final_disbursement, total_interest_charge, total_repayment_amount, repayment_date,
                    bank_name, account_last4, ifsc_code, product_code,
                    selected_tenure_days, tenure_days, sanction_letter_sent_at, created_at, updated_at
             FROM loan_journeys
             WHERE (user_id = ? OR mobile_number = ?)
             ORDER BY created_at DESC, id DESC
             LIMIT 1`,
            [user.id, mobile]
          ),
          db.query(
            `SELECT loan_id, customer_name, customer_address, date_of_birth, email, mobile_number, pan_number, aadhaar_last4,
                    sanctioned_amount, processing_fee, gst_amount, final_disbursement, tenure_days, selected_tenure_days, disbursed_at,
                    total_interest_charge, total_repayment_amount, repayment_date, bank_name, account_last4, ifsc_code,
                    sanction_letter_html, sanction_letter_sent_at, created_at
             FROM loan_journeys
             WHERE (user_id = ? OR mobile_number = ?)
               AND (UPPER(COALESCE(stage, '')) = 'DISBURSED' OR (sanction_letter_html IS NOT NULL AND TRIM(sanction_letter_html) <> ''))
             ORDER BY created_at DESC, id DESC
             LIMIT 10`,
            [user.id, mobile]
          ),
          db.query(
            `SELECT 1 AS has_disbursed_loan
             FROM loan_journeys
             WHERE (user_id = ? OR mobile_number = ?)
               AND UPPER(COALESCE(stage, '')) = 'DISBURSED'
             LIMIT 1`,
            [user.id, mobile]
          ),
          db.query(
            `SELECT salary_amount, salary_source, salary_detection_mode, created_at
             FROM offer_decision_audit_logs
             WHERE (user_id = ? OR mobile_number = ?)
               AND salary_amount IS NOT NULL
               AND salary_amount > 0
             ORDER BY created_at DESC, id DESC
             LIMIT 1`,
            [user.id || null, mobile]
          )
        ])
        const latestLoanJourneyRow = latestLoanJourneyRows[0] || null
        const latestLoanJourneyStage = String(latestLoanJourneyRow?.stage || '').trim().toUpperCase()
        const latestLoanJourneyPaymentStatus = String(latestLoanJourneyRow?.payment_status || '').trim().toUpperCase()
        const hasPendingLoanJourney = Boolean(
          latestLoanJourneyRow
          && latestLoanJourneyStage
          && latestLoanJourneyStage !== 'DISBURSED'
          && latestLoanJourneyStage !== 'CLOSED'
          && !['PAID', 'OVERPAID', 'CLOSED'].includes(latestLoanJourneyPaymentStatus)
        )
        let latestSanctionLetter = null
        let latestSanctionLetterHtml = ''
        try {
          let sanctionLetterRows = sanctionLetterRowsInit
          latestSanctionLetter = sanctionLetterRows.find((row) => hasMeaningfulSanctionLetterHtml(row?.sanction_letter_html)) || null
          latestSanctionLetterHtml = String(latestSanctionLetter?.sanction_letter_html || '').trim()

          if (!latestSanctionLetter && sanctionLetterRows[0]) {
            const renderedSanctionLetterHtml = buildRenderedSanctionLetterHtml(sanctionLetterRows[0])
            if (renderedSanctionLetterHtml) {
              latestSanctionLetter = sanctionLetterRows[0]
              latestSanctionLetterHtml = renderedSanctionLetterHtml
            }
          }

          if (!latestSanctionLetter) {
            const ledgerLoanRows = await db.query(
              `SELECT loan_id
               FROM loan_ledger_entries
               WHERE user_id = ?
                 AND entry_type IN ('DISBURSAL', 'COLLECTION_SNAPSHOT')
               ORDER BY created_at DESC, id DESC
               LIMIT 1`,
              [user.id]
            )
            const ledgerLoanId = String(ledgerLoanRows[0]?.loan_id || '').trim()
            if (ledgerLoanId) {
              const ledgerJourneyRows = await db.query(
                `SELECT loan_id, sanction_letter_html, sanction_letter_sent_at, created_at
                 FROM loan_journeys
                 WHERE loan_id = ?
                   AND (UPPER(COALESCE(stage, '')) = 'DISBURSED' OR (sanction_letter_html IS NOT NULL AND TRIM(sanction_letter_html) <> ''))
                 LIMIT 1`,
                [ledgerLoanId]
              )
              latestSanctionLetter = ledgerJourneyRows.find((row) => hasMeaningfulSanctionLetterHtml(row?.sanction_letter_html)) || null
              if (!latestSanctionLetter) {
                const ledgerDocumentRows = await db.query(
                  `SELECT sld.loan_id, sld.user_id, sld.sanction_letter_html, sld.generated_at AS sanction_letter_sent_at
                   FROM sanction_letter_documents sld
                   INNER JOIN loan_journeys lj ON lj.loan_id = sld.loan_id
                   WHERE sld.loan_id = ?
                     AND (UPPER(COALESCE(lj.stage, '')) = 'DISBURSED' OR (sld.sanction_letter_html IS NOT NULL AND TRIM(sld.sanction_letter_html) <> ''))
                   ORDER BY sld.updated_at DESC, sld.id DESC
                   LIMIT 1`,
                  [ledgerLoanId]
                )
                latestSanctionLetter = ledgerDocumentRows.find((row) => hasMeaningfulSanctionLetterHtml(row?.sanction_letter_html)) || null
                if (latestSanctionLetter) {
                  sanctionLetterRows = ledgerDocumentRows
                }
              } else {
                sanctionLetterRows = ledgerJourneyRows
              }
            }
          }

          if (!latestSanctionLetter) {
            sanctionLetterRows = await db.query(
              `SELECT sld.loan_id, sld.sanction_letter_html, sld.generated_at AS sanction_letter_sent_at
               FROM sanction_letter_documents sld
               INNER JOIN loan_journeys lj ON lj.loan_id = sld.loan_id
               WHERE sld.user_id = ?
                 AND (UPPER(COALESCE(lj.stage, '')) = 'DISBURSED' OR (sld.sanction_letter_html IS NOT NULL AND TRIM(sld.sanction_letter_html) <> ''))
                 AND sld.sanction_letter_html IS NOT NULL
                 AND TRIM(sld.sanction_letter_html) <> ''
               ORDER BY sld.updated_at DESC, sld.id DESC
               LIMIT 10`,
              [user.id]
            )
            latestSanctionLetter = sanctionLetterRows.find((row) => hasMeaningfulSanctionLetterHtml(row?.sanction_letter_html)) || null
          }
        } catch (error) {
          console.error('Sanction letter resolution error:', error.message)
          latestSanctionLetter = null
          latestSanctionLetterHtml = ''
        }

        let aadhaarLast4 = null
        let panAddress = null
        let panFromDetails = null
        let fullNameFromPanDetails = null
        let savedBankSuggestion = null
        if (panRows.length > 0) {
          const aadhaarNumber = String(panRows[0].aadhaar_number || '').replace(/\D/g, '')
          aadhaarLast4 = aadhaarNumber.length >= 4 ? aadhaarNumber.slice(-4) : null
          panFromDetails = String(panRows[0].pan || '').trim().toUpperCase() || null
          fullNameFromPanDetails = String(panRows[0].fullname || '').trim() || null

          let addressObj = {}
          try {
            if (panRows[0].address_json) {
              addressObj = typeof panRows[0].address_json === 'string'
                ? JSON.parse(panRows[0].address_json)
                : panRows[0].address_json
            }
          } catch (_e) {
            addressObj = {}
          }
          const addressParts = [
            addressObj.building_name,
            addressObj.locality,
            addressObj.street_name,
            addressObj.city,
            addressObj.state,
            addressObj.pincode,
            addressObj.country
          ].map((x) => String(x || '').trim()).filter(Boolean)
          panAddress = addressParts.length ? addressParts.join(', ') : null
        }
        if (bankVerificationRows.length > 0) {
          let requestPayload = {}
          try {
            requestPayload = typeof bankVerificationRows[0].request_payload === 'string'
              ? JSON.parse(bankVerificationRows[0].request_payload)
              : (bankVerificationRows[0].request_payload || {})
          } catch (_error) {
            requestPayload = {}
          }

          const beneficiaryAccount = String(requestPayload?.beneficiaryAccount || '').replace(/\D/g, '')
          const beneficiaryIFSC = String(bankVerificationRows[0].ifsc_code || requestPayload?.beneficiaryIFSC || '').trim().toUpperCase()
          const accountLast4 = String(
            bankVerificationRows[0].account_last4
            || (beneficiaryAccount ? beneficiaryAccount.slice(-4) : '')
          ).replace(/\D/g, '').slice(-4)
          if (beneficiaryIFSC || accountLast4) {
            savedBankSuggestion = {
              accountNumber: beneficiaryAccount || null,
              accountLast4: accountLast4 || null,
              ifscCode: beneficiaryIFSC || null,
              beneficiaryName: String(bankVerificationRows[0].beneficiary_name || '').trim() || null,
              verifiedAt: bankVerificationRows[0].created_at || null
            }
          }
        }
        let aaStatusPayload = buildDefaultAaStatusPayload(GENERAL_WEBHOOK_DB_NAME)
        try {
          aaStatusPayload = await buildAaStatusPayload({
            db,
            user,
            mobile,
            getLatestCamsSalaryProfile,
            queryWebhookDb,
            parseJsonObject,
            buildCamsProcessedDataModel,
            buildCamsSalaryProfile,
            getLatestCamsPushDataRecord,
            getSimpleAaStatus,
            SIMPLE_AA_STATUS,
            GENERAL_WEBHOOK_DB_NAME,
            isWithinLast24Hours,
            logAaEvent
          })
        } catch (error) {
          console.error('AA status payload build error:', error.message)
        }
        const latestCamsProfile = aaStatusPayload.camsProfile
        const latestCamsProfileRaw = aaStatusPayload.camsProfileRaw || null
        const resolvedAadhaarLast4 = aadhaarLast4 || latestCamsProfile?.aadhaarLast4 || null
        const latestCreditReport = creditBureauRows[0] || null
        const parsedCreditSummary = parseJsonObjectSafely(latestCreditReport?.parsed_summary) || {}
        const clientCreditReport = latestCreditReport
          ? {
              providerName: latestCreditReport.provider_name || null,
              inquiryRefNo: latestCreditReport.inquiry_ref_no || null,
              bureauStatus: latestCreditReport.bureau_status || null,
              creditScore: Number.isFinite(Number(latestCreditReport.credit_score)) ? Number(latestCreditReport.credit_score) : null,
              applicantName: latestCreditReport.applicant_name || null,
              reportGeneratedAt: latestCreditReport.report_generated_at || null,
              decodedReportType: parsedCreditSummary?.decodedReportType || null,
              hasHtmlReport: Boolean(parsedCreditSummary?.hasReportHtml)
            }
          : null

        const hasDisbursedLoan = Boolean(disbursedLoanRows[0])
        const latestSanctionLetterLoanId = String(latestSanctionLetter?.loan_id || '').trim()
        let resolvedSanctionLetter = latestSanctionLetter
        let resolvedSanctionLetterHtml = latestSanctionLetterHtml

        if (latestSanctionLetterLoanId) {
          const journeySanctionLetterRows = await db.query(
            `SELECT loan_id, customer_name, customer_address, date_of_birth, email, mobile_number, pan_number, aadhaar_last4,
                    sanctioned_amount, processing_fee, gst_amount, final_disbursement, tenure_days, selected_tenure_days, disbursed_at,
                    total_interest_charge, total_repayment_amount, repayment_date, bank_name, account_last4, ifsc_code, sanction_letter_html,
                    sanction_letter_sent_at, created_at
             FROM loan_journeys
             WHERE loan_id = ?
             LIMIT 1`,
            [latestSanctionLetterLoanId]
          )

          const journeySanctionLetter = journeySanctionLetterRows[0] || null
          const journeyRenderedHtml = buildRenderedSanctionLetterHtml(journeySanctionLetter)

          if (journeyRenderedHtml) {
            resolvedSanctionLetter = journeySanctionLetter
            resolvedSanctionLetterHtml = journeyRenderedHtml
          } else if (journeySanctionLetter && hasMeaningfulSanctionLetterHtml(journeySanctionLetter.sanction_letter_html)) {
            resolvedSanctionLetter = journeySanctionLetter
            resolvedSanctionLetterHtml = String(journeySanctionLetter.sanction_letter_html || '').trim()
          } else {
            const documentSanctionLetterRows = await db.query(
              `SELECT sld.loan_id, sld.user_id, sld.sanction_letter_html, sld.generated_at AS sanction_letter_sent_at
               FROM sanction_letter_documents sld
               INNER JOIN loan_journeys lj ON lj.loan_id = sld.loan_id
               WHERE sld.loan_id = ?
                 AND (UPPER(COALESCE(lj.stage, '')) = 'DISBURSED' OR (sld.sanction_letter_html IS NOT NULL AND TRIM(sld.sanction_letter_html) <> ''))
               ORDER BY sld.updated_at DESC, sld.id DESC
               LIMIT 1`,
              [latestSanctionLetterLoanId]
            )

            if (documentSanctionLetterRows[0] && hasMeaningfulSanctionLetterHtml(documentSanctionLetterRows[0].sanction_letter_html)) {
              resolvedSanctionLetter = documentSanctionLetterRows[0]
              resolvedSanctionLetterHtml = String(documentSanctionLetterRows[0].sanction_letter_html || '').trim()
            } else if (documentSanctionLetterRows[0]) {
              const renderedDocumentHtml = buildRenderedSanctionLetterHtml(documentSanctionLetterRows[0])
              if (renderedDocumentHtml) {
                resolvedSanctionLetter = documentSanctionLetterRows[0]
                resolvedSanctionLetterHtml = renderedDocumentHtml
              }
            }
          }
        }

        const sanctionValueRow = {
          ...(latestLoanJourneyRow || {}),
          ...(resolvedSanctionLetter || {})
        }
        const resolvedSanctionedAmount = resolveLoanJourneyPrincipalAmount(sanctionValueRow)
        const resolvedProcessingFee = toPositiveNumber(
          sanctionValueRow.processing_fee ?? sanctionValueRow.processingFee
        )
        const resolvedGstAmount = toPositiveNumber(
          sanctionValueRow.gst_amount ?? sanctionValueRow.gstAmount
        )
        const resolvedTenureDays = resolveJourneyTenureDays(sanctionValueRow)
        const resolvedTotalInterestCharge = toPositiveNumber(
          sanctionValueRow.total_interest_charge ?? sanctionValueRow.totalInterestCharge
        )
        const resolvedTotalRepaymentAmount = toPositiveNumber(
          sanctionValueRow.total_repayment_amount ?? sanctionValueRow.totalRepaymentAmount
        )
        const resolvedFinalDisbursement = toPositiveNumber(
          sanctionValueRow.final_disbursement ?? sanctionValueRow.finalDisbursement
        )
        const resolvedRepaymentDate = sanctionValueRow.repayment_date || sanctionValueRow.repaymentDate || null

        const resolvedCibilScore = eligibilityRows[0]?.cibil_score
          ?? latestCreditReport?.credit_score
          ?? parsedCreditSummary?.creditScore
          ?? null
        const breInput = latestCreditReport
          ? {
              creditScore: latestCreditReport?.credit_score ?? parsedCreditSummary?.creditScore ?? null,
              ...parsedCreditSummary,
              bureauStatus: latestCreditReport?.bureau_status || parsedCreditSummary?.bureauStatus || null,
              inquiryRefNo: latestCreditReport?.inquiry_ref_no || parsedCreditSummary?.inquiryRefNo || null,
              applicantName: latestCreditReport?.applicant_name || parsedCreditSummary?.applicantName || null,
              reportGeneratedAt: latestCreditReport?.report_generated_at || null,
              dateOfBirth: panRows[0]?.dob || null
            }
          : { dateOfBirth: panRows[0]?.dob || null }
        // Push_Data webhooks never carry transaction/salary data (see
        // camsProfileService.js's push-data mapper, which hardcodes
        // salary_amount/salary_credit_count to null/0) -- only a Processed_Data
        // webhook (cams_salary_profiles / hasFreshProfile) means salary has
        // actually been analyzed. Treating hasPushData as equivalent here raced
        // against Processed_Data arriving moments later and produced spurious
        // SALARY_NOT_FOUND declines for users who were in fact eligible.
        const aaDataArrived = Boolean(aaStatusPayload?.hasFreshProfile || aaStatusPayload?.camsProfile)
        let aaSignals = null
        if (aaDataArrived && salaryCompanyName && salaryBracket) {
          try {
            const hintSignal = await buildAaSignalFromUserHint({
              mobile,
              panNumber: user.pan_number || '',
              companyName: salaryCompanyName,
              salaryBracket,
              queryWebhookDb
            })
            if (hintSignal) {
              aaSignals = {
                ...(aaSignals || {}),
                ...hintSignal
              }
            }
          } catch (error) {
            console.error('AA user-hint salary lookup error:', error.message)
          }
        }
        if (!aaSignals || Number(aaSignals?.monthlySalary || aaSignals?.totalSalary || 0) <= 0) {
          try {
            aaSignals = await getRecentCamsSalarySignal({
              mobileNumber: mobile,
              panNumber: user.pan_number || '',
              latestCamsProfile: latestCamsProfileRaw || latestCamsProfile,
              queryWebhookDb,
              getLatestCamsSalaryProfile: async () => latestCamsProfileRaw || latestCamsProfile,
              parseJsonObject,
              hint: salaryCompanyName && salaryBracket
                ? { companyName: salaryCompanyName, salaryBracket: normalizeSalaryBracketRange(salaryBracket) }
                : null
            })
          } catch (error) {
            console.error('AA salary signal lookup error:', error.message)
          }
        }

        const offerDecisionSalarySignal = resolveOfferDecisionSalarySignal(latestOfferSalaryRows[0] || null)
        // offerDecisionSalarySignal only carries salary fields (no bounce counts) -- when live
        // salary detection is empty, fall back to it for salary but keep aaSignals' bounce counts
        // (and any other live AA signals) instead of discarding them wholesale, which was
        // surfacing as a spurious "Missing field: aaBounceCountLast1Month" INSUFFICIENT_DATA.
        const resolvedAaSignals = aaSignals?.monthlySalary != null || aaSignals?.totalSalary != null || Number(aaSignals?.salaryLikeCreditCount || 0) > 0
          ? aaSignals
          : { ...(aaSignals || {}), ...(offerDecisionSalarySignal || {}) }
        const crifSignals = deriveCrifUnderwritingSignals(breInput)
        const underwritingSnapshot = buildFinncubeUnderwritingSnapshot({
          creditReport: breInput,
          extra: {
            ...crifSignals,
            ...(resolvedAaSignals || {}),
            hasProvidedAaAccount: Boolean(latestCamsProfile)
          }
        })
        let breConfig = null
        let brePassRow = null
        let effectiveUnderwritingSnapshot = underwritingSnapshot
        let brePassFeatureOverrides = {}
        let rawCurrentOfferDecision = null
        let activeEngineVersion = ACTIVE_BRE_ENGINE_VERSION
        let currentOfferDecision = {
          approved: false,
          offeredAmount: 0,
          amount: 0,
          isEligible: false,
          decisionStatus: 'DECLINED',
          ruleCode: 'FALLBACK_EVALUATION_ERROR',
          reason: 'Could not evaluate current offer right now',
          displayReason: 'Could not evaluate current offer right now',
          pricing: null,
          maxTenureDays: null
        }
        try {
          breConfig = await getBreRuleConfigFromDb()
        } catch (error) {
          console.error('BRE config load error:', error.message)
          breConfig = null
        }

        try {
          brePassRow = await findActiveBrePass({
            userId: user.id || null,
            mobileNumber: mobile,
            panNumber: user.pan_number || null,
            sourceContext: 'user_data_current_offer',
            engineVersion: ACTIVE_BRE_ENGINE_VERSION
          })
        } catch (error) {
          console.error('BRE pass lookup error:', error.message)
          brePassRow = null
        }

        try {
          ({
            underwritingSnapshot: effectiveUnderwritingSnapshot,
            appliedOverrides: brePassFeatureOverrides
          } = applyBrePassToUnderwritingSnapshot(underwritingSnapshot, brePassRow))
        } catch (error) {
          console.error('BRE pass application error:', error.message)
          effectiveUnderwritingSnapshot = underwritingSnapshot
          brePassFeatureOverrides = {}
        }

        const aaSalaryAmount = Number(resolvedAaSignals?.monthlySalary || resolvedAaSignals?.totalSalary || 0)
        if (aaSalaryAmount <= 0) {
          const aaIngestSettled = isAaIngestSettled({
            camsProfileRaw: latestCamsProfileRaw,
            aaUpdatedAt: aaStatusPayload?.updatedAt || null
          })
          if (aaDataArrived && aaIngestSettled) {
            rawCurrentOfferDecision = buildAaSalaryNotFoundDecision({ sourceContext: 'user_data_current_offer' })
          } else {
            if (aaDataArrived) {
              logAaEvent?.('AA_SALARY_NOT_FOUND_HELD', {
                mobile,
                userId: user?.id || null,
                reason: 'aa_ingest_not_settled',
                hasAnalyzedProfile: isAnalyzedCamsProfile(latestCamsProfileRaw),
                aaUpdatedAt: aaStatusPayload?.updatedAt || null,
                settleWindowMs: AA_INGEST_SETTLE_WINDOW_MS
              })
            }
            rawCurrentOfferDecision = buildAaPendingCurrentOfferDecision({
              sourceContext: 'user_data_current_offer',
              aaSignals: resolvedAaSignals
            })
          }
          activeEngineVersion = ACTIVE_BRE_ENGINE_VERSION
        } else {
          try {
            ({
              decision: rawCurrentOfferDecision,
              activeEngineVersion
            } = evaluateEligibilityDecision({
              creditReport: breInput,
              legacyConfig: breConfig || undefined,
              underwritingSnapshot: effectiveUnderwritingSnapshot,
              fallbackToLegacyOnInsufficientData: false
            }))
          } catch (error) {
            console.error('Current offer evaluation error:', error.message)
            rawCurrentOfferDecision = null
          }
        }

        currentOfferDecision = safeNormalizeCurrentOfferDecision(applyBrePassToDecision(rawCurrentOfferDecision || {}, brePassRow), {
          underwritingSnapshot: effectiveUnderwritingSnapshot,
          creditScore: latestCreditReport?.creditScore ?? resolvedCibilScore ?? null,
          salaryAmount: resolvedAaSignals?.monthlySalary ?? effectiveUnderwritingSnapshot?.monthlySalary ?? effectiveUnderwritingSnapshot?.totalSalary ?? null,
          salarySource: resolvedAaSignals?.salarySource || effectiveUnderwritingSnapshot?.salarySource || null,
          salaryDetectionMode: resolvedAaSignals?.salaryDetectionMode || effectiveUnderwritingSnapshot?.salaryDetectionMode || null
        })
        if (!currentOfferDecision.engineVersion && activeEngineVersion) {
          currentOfferDecision.engineVersion = activeEngineVersion
        }
        const currentOfferedAmount = Number(currentOfferDecision?.offeredAmount || currentOfferDecision?.amount || 0)
        const clientFacingMessage = buildClientFacingOfferMessage({
          currentOfferDecision,
          currentOfferAmount: currentOfferedAmount,
          resolvedAaSignals,
          effectiveUnderwritingSnapshot
        })
        const isInterimAaPendingDecision = String(currentOfferDecision?.decisionStatus || '').trim().toUpperCase() === 'PENDING'
          && String(currentOfferDecision?.ruleCode || '').trim().toUpperCase() === 'AA_PENDING'
        if (!isInterimAaPendingDecision) {
          try {
            await insertOfferDecisionAuditLog({
              userId: user.id || null,
              mobileNumber: mobile,
              panNumber: user.pan_number || null,
              sourceContext: 'user_data_current_offer',
              engineVersion: currentOfferDecision?.engineVersion || null,
              approved: Boolean(currentOfferDecision?.approved),
              offeredAmount: currentOfferedAmount,
              decisionStatus: currentOfferDecision?.decisionStatus || null,
              ruleCode: currentOfferDecision?.ruleCode || null,
              reason: currentOfferDecision?.reason || null,
              segmentCode: currentOfferDecision?.segment || currentOfferDecision?.segmentCode || null,
              productCode: currentOfferDecision?.product || currentOfferDecision?.productCode || null,
              creditScore: latestCreditReport?.creditScore ?? null,
              salaryAmount: resolvedAaSignals?.monthlySalary ?? effectiveUnderwritingSnapshot?.salaryAmount ?? null,
              salarySource: resolvedAaSignals?.salarySource || effectiveUnderwritingSnapshot?.salarySource || null,
              salaryDetectionMode: resolvedAaSignals?.salaryDetectionMode || null,
              underwritingSnapshot: effectiveUnderwritingSnapshot,
              decisionPayload: currentOfferDecision,
              metadata: {
                route: '/api/user-data',
                inquiryRefNo: latestCreditReport?.inquiryRefNo || null,
                bureauStatus: latestCreditReport?.bureauStatus || null,
                activeEngineVersion,
                aaStatus: aaStatusPayload?.status || null,
                aaPhase: aaStatusPayload?.phase || null,
                brePassApplied: Boolean(brePassRow),
                brePassId: brePassRow?.id || null,
                brePassMode: brePassRow?.pass_mode || null,
                brePassFeatureOverridesApplied: Object.keys(brePassFeatureOverrides || {}).length > 0,
                brePassFeatureOverrideFields: Object.keys(brePassFeatureOverrides || {}),
                clientFacingMessage,
                clientFacingOfferStatus: currentOfferDecision?.approved ? 'APPROVED' : 'NOT_APPROVED',
                clientFacingOfferAmount: currentOfferedAmount,
                clientFacingSalaryAmount: resolvedAaSignals?.monthlySalary ?? effectiveUnderwritingSnapshot?.monthlySalary ?? effectiveUnderwritingSnapshot?.totalSalary ?? null
              }
            })
          } catch (error) {
            console.error('Offer decision audit log error:', error.message)
          }
        }

        res.json({
          success: true,
          user: {
            ...user,
            full_name: fullNameFromPanDetails || user.full_name,
            pan_number: panFromDetails || user.pan_number,
            dob: panRows[0]?.dob || null,
            aadhaar_last4: resolvedAadhaarLast4,
            pan_address: panAddress,
            cibil_score: resolvedCibilScore,
            current_offer: {
              approved: Boolean(currentOfferDecision?.approved),
              amount: currentOfferDecision?.approved ? currentOfferedAmount : 0,
              offeredAmount: currentOfferDecision?.approved ? currentOfferedAmount : 0,
              isEligible: Boolean(currentOfferDecision?.approved),
              brePassApplied: Boolean(currentOfferDecision?.brePassApplied),
              salaryAmount: resolvedAaSignals?.monthlySalary ?? null,
              salarySource: resolvedAaSignals?.salarySource || null,
              salaryDetectionMode: resolvedAaSignals?.salaryDetectionMode || null,
              salaryCreditDayOfMonth: resolvedAaSignals?.meanSalaryCreditDayOfMonth || null,
              productCode: currentOfferDecision?.product || currentOfferDecision?.productCode || null,
              decisionStatus: currentOfferDecision?.decisionStatus || null,
              ruleCode: currentOfferDecision?.ruleCode || null,
              reason: currentOfferDecision?.reason || null,
              displayReason: currentOfferDecision?.displayReason || null,
              decisionExplanationTitle: currentOfferDecision?.decisionExplanationTitle || null,
              decisionExplanation: currentOfferDecision?.decisionExplanation || null,
              decisionMethod: currentOfferDecision?.decisionMethod || null,
              decisionSignalSummary: currentOfferDecision?.decisionSignalSummary || null,
              manualSalaryAccountMessage: currentOfferDecision?.manualSalaryAccountMessage || null,
              fallbackFromAaToCrif: Boolean(currentOfferDecision?.fallbackFromAaToCrif),
              pricing: currentOfferDecision?.pricing || null,
              maxTenureDays: currentOfferDecision?.maxTenureDays || null
            },
            marketing_limit: currentOfferDecision?.approved
              ? currentOfferedAmount
              : 0,
            credit_report: clientCreditReport,
            aadhaar_verification: aadhaarVerificationRows[0] ? mapEAadhaarRowToResponse(aadhaarVerificationRows[0]) : null,
            saved_bank_suggestion: savedBankSuggestion,
            latest_loan_journey: latestLoanJourneyRow ? (() => {
              const isDisbursedJourney = isLoanJourneyDisbursed(latestLoanJourneyRow.stage)
              return {
                loanId: latestLoanJourneyRow.loan_id || null,
                stage: latestLoanJourneyRow.stage || null,
                paymentStatus: latestLoanJourneyRow.payment_status || null,
                disbursedAt: isDisbursedJourney ? (latestLoanJourneyRow.disbursed_at || null) : null,
                closedAt: latestLoanJourneyRow.closed_at || null,
                sanctionedAmount: resolveLoanJourneyPrincipalAmount(latestLoanJourneyRow),
                processingFee: toPositiveNumber(latestLoanJourneyRow.processing_fee ?? latestLoanJourneyRow.processingFee),
                gstAmount: toPositiveNumber(latestLoanJourneyRow.gst_amount ?? latestLoanJourneyRow.gstAmount),
                // Disbursal and repayment financials are final only after DISBURSED stage.
                finalDisbursement: isDisbursedJourney ? toPositiveNumber(latestLoanJourneyRow.final_disbursement ?? latestLoanJourneyRow.finalDisbursement) : null,
                selectedTenureDays: latestLoanJourneyRow.selected_tenure_days ?? null,
                tenureDays: resolveJourneyTenureDays(latestLoanJourneyRow),
                totalInterestCharge: isDisbursedJourney ? toPositiveNumber(latestLoanJourneyRow.total_interest_charge ?? latestLoanJourneyRow.totalInterestCharge) : null,
                totalRepaymentAmount: isDisbursedJourney ? toPositiveNumber(latestLoanJourneyRow.total_repayment_amount ?? latestLoanJourneyRow.totalRepaymentAmount) : null,
                repaymentDate: isDisbursedJourney ? (latestLoanJourneyRow.repayment_date || null) : null,
                bankName: latestLoanJourneyRow.bank_name || null,
                ifscCode: latestLoanJourneyRow.ifsc_code || savedBankSuggestion?.ifscCode || null,
                accountLast4: latestLoanJourneyRow.account_last4 || savedBankSuggestion?.accountLast4 || null,
                sanctionDate: latestLoanJourneyRow.sanction_letter_sent_at || null,
                productCode: latestLoanJourneyRow.product_code || null,
                createdAt: latestLoanJourneyRow.created_at || null,
                updatedAt: latestLoanJourneyRow.updated_at || null
              }
            })() : null,
            has_pending_loan_journey: hasPendingLoanJourney,
            latest_sanction_letter: resolvedSanctionLetter
              ? {
                  loanId: latestSanctionLetterLoanId || null,
                  customerName: resolvedSanctionLetter.customer_name || null,
                  sanctionedAmount: resolvedSanctionedAmount,
                  processingFee: resolvedProcessingFee,
                  gstAmount: resolvedGstAmount,
                  finalDisbursement: resolvedFinalDisbursement,
                  tenureDays: resolvedTenureDays,
                  totalInterestCharge: resolvedTotalInterestCharge,
                  totalRepaymentAmount: resolvedTotalRepaymentAmount,
                  repaymentDate: resolvedRepaymentDate,
                  html: resolvedSanctionLetterHtml || null,
                  sentAt: resolvedSanctionLetter.sanction_letter_sent_at || null,
                  viewUrl: latestSanctionLetterLoanId && typeof buildSanctionLetterViewUrl === 'function'
                    ? buildSanctionLetterViewUrl(latestSanctionLetterLoanId)
                    : null,
                  downloadUrl: latestSanctionLetterLoanId && typeof buildSanctionLetterDownloadUrl === 'function'
                    ? buildSanctionLetterDownloadUrl(latestSanctionLetterLoanId)
                    : null
                }
              : null,
            has_disbursed_loan: hasDisbursedLoan,
            aa_status: {
              status: aaStatusPayload.status,
              phase: aaStatusPayload.phase,
              label: aaStatusPayload.label,
              tone: aaStatusPayload.tone,
              helperMessage: aaStatusPayload.helperMessage,
              sourceDb: aaStatusPayload.sourceDb,
              consentStatus: aaStatusPayload.consentStatus,
              consentId: aaStatusPayload.consentId,
              consentHandle: aaStatusPayload.consentHandle,
              hasFreshProfile: aaStatusPayload.hasFreshProfile,
              hasPushData: aaStatusPayload.hasPushData,
              fiData: aaStatusPayload.fiData,
              updatedAt: aaStatusPayload.updatedAt
            },
            cams_profile: latestCamsProfile
          }
        })
        logAaEvent?.('AA_USER_DATA_RESPONSE', {
          mobile,
          userId: user?.id || null,
          aaStatus: aaStatusPayload.status,
          aaPhase: aaStatusPayload.phase,
          hasFreshProfile: aaStatusPayload.hasFreshProfile,
          hasPushData: aaStatusPayload.hasPushData,
          camsProfilePresent: Boolean(latestCamsProfile),
          currentOfferEligible: Boolean(currentOfferDecision?.approved),
          currentOfferAmount: currentOfferDecision?.approved ? currentOfferedAmount : 0
        })
      } else {
        res.status(404).json({ success: false, message: 'User not found' })
      }
    } catch (error) {
      res.status(500).json({ success: false, error: 'Database error', details: error.message })
    }
  })

  app.get('/api/aa-status', async (req, res) => {
    const { mobile } = req.query
    if (!mobile) return res.status(400).json({ success: false, message: 'Mobile is required' })

    try {
      const results = await db.query(`SELECT * FROM users WHERE mobile_number = ?`, [mobile])
      if (!results.length) {
        return res.status(404).json({ success: false, message: 'User not found' })
      }

      const user = results[0]
      const aaStatusPayload = await buildAaStatusPayload({
        db,
        user,
        mobile,
        getLatestCamsSalaryProfile,
        queryWebhookDb,
        parseJsonObject,
        buildCamsProcessedDataModel,
        buildCamsSalaryProfile,
        getLatestCamsPushDataRecord,
        getSimpleAaStatus,
        SIMPLE_AA_STATUS,
        GENERAL_WEBHOOK_DB_NAME,
        isWithinLast24Hours,
        logAaEvent
      })

      logAaEvent?.('AA_STATUS_RESPONSE', {
        mobile,
        userId: user?.id || null,
        status: aaStatusPayload.status,
        phase: aaStatusPayload.phase,
        consentStatus: aaStatusPayload.consentStatus,
        consentId: aaStatusPayload.consentId,
        consentHandle: aaStatusPayload.consentHandle,
        hasFreshProfile: aaStatusPayload.hasFreshProfile,
        hasPushData: aaStatusPayload.hasPushData,
        camsProfilePresent: Boolean(aaStatusPayload.camsProfile),
        camsProfileCreatedAt: aaStatusPayload.camsProfile?.createdAt || null
      })

      res.json({
        success: true,
        aaStatus: {
          status: aaStatusPayload.status,
          phase: aaStatusPayload.phase,
          label: aaStatusPayload.label,
          tone: aaStatusPayload.tone,
          helperMessage: aaStatusPayload.helperMessage,
          sourceDb: aaStatusPayload.sourceDb,
          consentStatus: aaStatusPayload.consentStatus,
          consentId: aaStatusPayload.consentId,
          consentHandle: aaStatusPayload.consentHandle,
          hasFreshProfile: aaStatusPayload.hasFreshProfile,
          hasPushData: aaStatusPayload.hasPushData,
          fiData: aaStatusPayload.fiData,
          updatedAt: aaStatusPayload.updatedAt
        },
        camsProfile: aaStatusPayload.camsProfile
      })
    } catch (error) {
      res.status(500).json({ success: false, error: 'Database error', details: error.message })
    }
  })
}

module.exports = {
  registerSupportRoutes
}
