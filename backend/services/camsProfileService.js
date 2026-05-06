/**
 * CAMS profile service.
 *
 * Purpose:
 * - load the latest CAMS salary/profile data for a user
 * - fall back to webhook payloads when summarized rows are unavailable
 * - expose simple AA verification status helpers
 * - validate entered bank details against the latest CAMS salary account
 *
 * Inputs:
 * - webhook DB query function
 * - payload/model helper functions injected from `server.js`
 *
 * Outputs:
 * - normalized CAMS profile rows
 * - stored FI item view models
 * - AA verification status
 * - account validation result
 */

function normalizePdfBase64Value(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  return raw || null
}

function parseJsonObjectSafely(value) {
  if (!value) return null
  if (typeof value === 'object') return value
  try {
    return JSON.parse(value)
  } catch (_error) {
    return null
  }
}

function findNestedFirstStringValue(payload, predicate) {
  const visited = new Set()

  const walk = (node) => {
    if (!node || typeof node !== 'object' || visited.has(node)) return null
    visited.add(node)

    for (const [key, value] of Object.entries(node)) {
      if (predicate(key, value) && typeof value === 'string' && value.trim()) {
        return value
      }

      if (value && typeof value === 'object') {
        const nested = walk(value)
        if (nested) return nested
      }
    }

    return null
  }

  return walk(payload)
}

function isWithinLast24Hours(value) {
  if (!value) return false
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return false
  return (Date.now() - parsed.getTime()) <= 24 * 60 * 60 * 1000
}

function hasCamsPdfData(pushDataRecord = {}) {
  const pdfBase64 = normalizePdfBase64Value(pushDataRecord?.pdf_base64 || pushDataRecord?.pdfBase64)
  const pdfBinary = normalizePdfBase64Value(pushDataRecord?.pdf_binary || pushDataRecord?.pdfBinary)
  const reportData = pushDataRecord?.report_data_json || pushDataRecord?.reportDataJson || pushDataRecord?.raw_data_detail_json?.reportData || null
  return Boolean(pdfBase64 || pdfBinary || reportData)
}

function extractIfscCodeFromPayload(payload = {}) {
  const value = findNestedFirstStringValue(payload, (key, currentValue) => {
    const normalizedKey = String(key || '').trim().toLowerCase()
    return ['ifsc', 'ifsccode', 'ifsc_code', 'beneifsc', 'beneficiaryifsc'].includes(normalizedKey)
      && typeof currentValue === 'string'
      && currentValue.trim()
  })
  const normalized = String(value || '').trim().toUpperCase()
  return /^[A-Z]{4}0[A-Z0-9]{6}$/.test(normalized) ? normalized : null
}

function extractBankNameFromPayload(payload = {}) {
  const value = findNestedFirstStringValue(payload, (key, currentValue) => {
    const normalizedKey = String(key || '').trim().toLowerCase()
    return ['bank', 'bankname', 'bank_name', 'institution', 'institution_name', 'fipname', 'fip_name'].includes(normalizedKey)
      && typeof currentValue === 'string'
      && currentValue.trim()
  })
  return String(value || '').trim() || null
}

function extractHolderNameFromPayload(payload = {}) {
  const value = findNestedFirstStringValue(payload, (key, currentValue) => {
    const normalizedKey = String(key || '').trim().toLowerCase()
    return ['name', 'fullname', 'full_name', 'applicantname', 'applicant_name', 'customername', 'customer_name', 'holdername', 'holder_name'].includes(normalizedKey)
      && typeof currentValue === 'string'
      && currentValue.trim()
  })
  return String(value || '').trim() || null
}

function buildFallbackCamsProfileFromPushData(pushDataRecord = {}) {
  if (!pushDataRecord) return null

  const rawJson = parseJsonObjectSafely(
    pushDataRecord.json_data_json
    || pushDataRecord.jsonDataJson
    || pushDataRecord.raw_data_detail_json?.jsonData
  ) || {}
  const rawDataDetail = parseJsonObjectSafely(pushDataRecord.raw_data_detail_json) || {}
  const combinedPayload = {
    ...rawJson,
    ...(rawDataDetail && typeof rawDataDetail === 'object' ? rawDataDetail : {})
  }

  const maskedAccountNumber = String(
    pushDataRecord.masked_account_number
    || rawJson?.maskedAccountNumber
    || rawJson?.account_number_masked
    || rawJson?.accountNumberMasked
    || ''
  ).trim() || null

  const ifscCode = extractIfscCodeFromPayload(combinedPayload)
    || extractIfscCodeFromPayload(rawJson)
    || extractIfscCodeFromPayload(rawDataDetail)
    || null

  const bankName = String(
    pushDataRecord.bank_name
    || rawJson?.bankName
    || rawJson?.bank_name
    || extractBankNameFromPayload(combinedPayload)
    || ''
  ).trim() || null

  const fullName = String(
    rawJson?.fullName
    || rawJson?.full_name
    || rawJson?.name
    || extractHolderNameFromPayload(combinedPayload)
    || ''
  ).trim() || null

  const accountLast4 = maskedAccountNumber ? String(maskedAccountNumber).replace(/\D/g, '').slice(-4) || null : null

  if (!maskedAccountNumber && !ifscCode && !bankName && !fullName) {
    return null
  }

  return {
    id: null,
    batch_id: null,
    general_webhook_log_id: pushDataRecord.general_webhook_log_id || null,
    cams_webhook_event_id: pushDataRecord.cams_webhook_event_id || null,
    source: pushDataRecord.source || null,
    consent_id: pushDataRecord.consent_id || null,
    consent_handle: pushDataRecord.consent_handle || null,
    clienttxnid: pushDataRecord.clienttxnid || null,
    txnid: pushDataRecord.txnid || null,
    customer_id: pushDataRecord.customer_id || null,
    mobile_number: pushDataRecord.mobile_number || null,
    pan_number: String(pushDataRecord.pan || '').trim().toUpperCase() || null,
    aadhaar_last4: String(rawJson?.aadhaarLast4 || rawJson?.aadhaar_last4 || '').trim() || null,
    full_name: fullName,
    bank_name: bankName,
    account_type: String(rawJson?.accountType || rawJson?.account_type || '').trim() || null,
    account_number_masked: maskedAccountNumber,
    account_last4: accountLast4,
    ifsc_code: ifscCode,
    salary_amount: null,
    latest_salary_amount: null,
    latest_salary_date: null,
    latest_salary_narration: null,
    salary_credit_count: 0,
    created_at: pushDataRecord.created_at || null
  }
}

function getSimpleAaStatus({ camsProfile, pushDataRecord, session, simpleAaStatus }) {
  if (camsProfile?.created_at && isWithinLast24Hours(camsProfile.created_at)) {
    return simpleAaStatus.VERIFIED
  }
  if (pushDataRecord?.created_at && isWithinLast24Hours(pushDataRecord.created_at) && hasCamsPdfData(pushDataRecord)) {
    return simpleAaStatus.VERIFIED
  }

  const status = String(session?.last_event_status || session?.status || '').trim().toUpperCase()
  const hasSessionTrail = Boolean(
    session?.consent_id ||
    session?.consent_handle ||
    session?.session_id ||
    status
  )
  const terminalFailureStatuses = new Set([
    'DATA_DENIED',
    'SESSION_FAILED',
    'SESSION_EXPIRED',
    'CONSENT_REJECTED',
    'CONSENT_REVOKED',
    'CONSENT_EXPIRED',
    'FAILED'
  ])
  const pendingStatuses = new Set([
    'PENDING',
    'CONSENT',
    'CONSENT_PENDING',
    'WAITING_FOR_CONSENT',
    'CONSENT_CREATED',
    'CONSENT_APPROVED',
    'CONSENT_CALLBACK_RECEIVED',
    'FI_REQUESTED',
    'FI_STATUS_POLLED',
    'DATA_READY',
    'FI_DATA_READY',
    'WEBHOOK_RECEIVED'
  ])

  if (status && terminalFailureStatuses.has(status)) {
    return simpleAaStatus.NOT_VERIFIED
  }

  if (hasSessionTrail && (!status || pendingStatuses.has(status))) {
    return simpleAaStatus.PENDING
  }

  return simpleAaStatus.NOT_VERIFIED
}

function mapSalaryProfileToStoredFinduitItem(row = {}) {
  return {
    linkReferenceNumber: `cams-${row.id || row.general_webhook_log_id || row.txnid || row.customer_id || 'profile'}`,
    linkRefNumber: `cams-${row.id || row.general_webhook_log_id || row.txnid || row.customer_id || 'profile'}`,
    maskedAccountNumber: row.account_number_masked || '',
    bank: row.bank_name || '',
    fiType: 'DEPOSIT',
    Profile: {
      Holders: {
        Holder: [
          {
            name: row.full_name || ''
          }
        ]
      }
    },
    Summary: {
      type: row.account_type || '',
      ifscCode: row.ifsc_code || ''
    },
    camsProfile: {
      salaryAmount: row.salary_amount == null ? null : Number(row.salary_amount),
      latestSalaryAmount: row.latest_salary_amount == null ? null : Number(row.latest_salary_amount),
      latestSalaryDate: row.latest_salary_date || null,
      latestSalaryNarration: row.latest_salary_narration || null,
      salaryCreditCount: Number(row.salary_credit_count || 0),
      accountLast4: row.account_last4 || null,
      mobileNumber: row.mobile_number || null,
      panNumber: row.pan_number || null
    }
  }
}

async function getLatestCamsSalaryProfileFromWebhookLogs({
  mobileNumber,
  panNumber,
  queryWebhookDb,
  parseJsonObject,
  buildCamsProcessedDataModel,
  buildCamsSalaryProfile
} = {}) {
  const normalizedMobile = String(mobileNumber || '').trim()
  const normalizedPan = String(panNumber || '').trim().toUpperCase()
  if (!normalizedMobile && !normalizedPan) return null

  try {
    const conditions = [`payload LIKE ?`]
    const params = []
    const identityClauses = []

    if (normalizedMobile) {
      identityClauses.push(normalizedMobile)
    }
    if (normalizedPan) {
      identityClauses.push(normalizedPan)
    }

    if (!identityClauses.length) return null
    params.push(`%${identityClauses.join('%')}%`)

    const rows = await queryWebhookDb(
      `SELECT id, source, payload, status, created_at
       FROM general_webhook_logs
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC, id DESC
       LIMIT 5`,
      params
    )

    for (const row of rows) {
      const payload = parseJsonObject(row.payload) || row.payload
      if (!payload || typeof payload !== 'object') continue
      if (String(payload?.purpose || '').trim() !== 'Processed_Data') continue

      const customerId = String(payload?.customerId || '').trim() || null
      const derivedMobile = customerId && customerId.includes('@')
        ? String(customerId.split('@')[0] || '').trim() || null
        : null
      const normalized = {
        purpose: String(payload?.purpose || '').trim() || null,
        consentId: String(payload?.consentid || payload?.consentId || '').trim() || null,
        consentHandle: String(payload?.consentHandle || payload?.sessionId || '').trim() || null,
        clienttxnid: String(payload?.clienttxnid || '').trim() || null,
        txnid: String(payload?.txnid || '').trim() || null,
        customerId,
        mobileNumber: normalizedMobile || derivedMobile,
        maskedAccountNumber: String(payload?.maskedAccountNumber || payload?.dataDetail?.maskedAccountNumber || '').trim() || null,
        accRefNumber: String(payload?.accRefNumber || payload?.dataDetail?.accRefNumber || '').trim() || null,
        timestampUtc: String(payload?.timestamp || '').trim() || null,
        status: String(row.status || '').trim() || null
      }

      const model = buildCamsProcessedDataModel(payload, normalized)
      const salaryProfile = buildCamsSalaryProfile(payload, normalized, model)
      if (!salaryProfile) continue

      return {
        id: null,
        batch_id: null,
        general_webhook_log_id: row.id,
        cams_webhook_event_id: null,
        source: row.source || null,
        consent_id: salaryProfile.consentId,
        consent_handle: salaryProfile.consentHandle,
        clienttxnid: salaryProfile.clienttxnid,
        txnid: salaryProfile.txnid,
        customer_id: salaryProfile.customerId,
        mobile_number: salaryProfile.mobileNumber,
        pan_number: salaryProfile.panNumber,
        aadhaar_last4: salaryProfile.aadhaarLast4,
        full_name: salaryProfile.fullName,
        bank_name: salaryProfile.bankName,
        account_type: salaryProfile.accountType,
        account_number_masked: salaryProfile.accountNumberMasked,
        account_last4: salaryProfile.accountLast4,
        ifsc_code: salaryProfile.ifscCode,
        salary_amount: salaryProfile.salaryAmount,
        latest_salary_amount: salaryProfile.latestSalaryAmount,
        latest_salary_date: salaryProfile.latestSalaryDate,
        latest_salary_narration: salaryProfile.latestSalaryNarration,
        salary_credit_count: salaryProfile.salaryCreditCount,
        created_at: row.created_at || null
      }
    }

    const sessionConditions = []
    const sessionParams = []
    if (normalizedMobile) {
      sessionConditions.push(`mobile_number = ?`)
      sessionParams.push(normalizedMobile)
    }
    if (normalizedPan) {
      sessionConditions.push(`UPPER(pan_number) = ?`)
      sessionParams.push(normalizedPan)
    }
    const sessionRows = sessionConditions.length
      ? await queryWebhookDb(
          `SELECT id, response_payload AS payload, status, created_at
           FROM moneyone_sessions
           WHERE ${sessionConditions.join(' OR ')}
           ORDER BY updated_at DESC, id DESC
           LIMIT 5`,
          sessionParams
        )
      : []

    for (const row of sessionRows) {
      const payload = parseJsonObject(row.payload) || row.payload
      if (!payload || typeof payload !== 'object') continue
      if (String(payload?.purpose || '').trim() !== 'Processed_Data') continue

      const customerId = String(payload?.customerId || '').trim() || null
      const derivedMobile = customerId && customerId.includes('@')
        ? String(customerId.split('@')[0] || '').trim() || null
        : null
      const normalized = {
        purpose: String(payload?.purpose || '').trim() || null,
        consentId: String(payload?.consentid || payload?.consentId || '').trim() || null,
        consentHandle: String(payload?.consentHandle || payload?.sessionId || '').trim() || null,
        clienttxnid: String(payload?.clienttxnid || '').trim() || null,
        txnid: String(payload?.txnid || '').trim() || null,
        customerId,
        mobileNumber: normalizedMobile || derivedMobile,
        maskedAccountNumber: String(payload?.maskedAccountNumber || payload?.dataDetail?.maskedAccountNumber || '').trim() || null,
        accRefNumber: String(payload?.accRefNumber || payload?.dataDetail?.accRefNumber || '').trim() || null,
        timestampUtc: String(payload?.timestamp || '').trim() || null,
        status: String(row.status || '').trim() || null
      }

      const model = buildCamsProcessedDataModel(payload, normalized)
      const salaryProfile = buildCamsSalaryProfile(payload, normalized, model)
      if (!salaryProfile) continue

      return {
        id: null,
        batch_id: null,
        general_webhook_log_id: null,
        cams_webhook_event_id: null,
        source: 'moneyone_sessions',
        consent_id: salaryProfile.consentId,
        consent_handle: salaryProfile.consentHandle,
        clienttxnid: salaryProfile.clienttxnid,
        txnid: salaryProfile.txnid,
        customer_id: salaryProfile.customerId,
        mobile_number: salaryProfile.mobileNumber,
        pan_number: salaryProfile.panNumber,
        aadhaar_last4: salaryProfile.aadhaarLast4,
        full_name: salaryProfile.fullName,
        bank_name: salaryProfile.bankName,
        account_type: salaryProfile.accountType,
        account_number_masked: salaryProfile.accountNumberMasked,
        account_last4: salaryProfile.accountLast4,
        ifsc_code: salaryProfile.ifscCode,
        salary_amount: salaryProfile.salaryAmount,
        latest_salary_amount: salaryProfile.latestSalaryAmount,
        latest_salary_date: salaryProfile.latestSalaryDate,
        latest_salary_narration: salaryProfile.latestSalaryNarration,
        salary_credit_count: salaryProfile.salaryCreditCount,
        created_at: row.created_at || null
      }
    }

    const latestPushDataRecord = await getLatestCamsPushDataRecord({
      mobileNumber: normalizedMobile,
      panNumber: normalizedPan,
      queryWebhookDb
    })
    const fallbackProfile = buildFallbackCamsProfileFromPushData(latestPushDataRecord || {})
    if (fallbackProfile) return fallbackProfile
    return null
  } catch (error) {
    console.error('CAMS Salary Profile Webhook Fallback Error:', error.message)
    try {
      const latestPushDataRecord = await getLatestCamsPushDataRecord({
        mobileNumber: normalizedMobile,
        panNumber: normalizedPan,
        queryWebhookDb
      })
      const fallbackProfile = buildFallbackCamsProfileFromPushData(latestPushDataRecord || {})
      if (fallbackProfile) return fallbackProfile
    } catch (_fallbackError) {
    }
    return null
  }
}

async function getLatestCamsSalaryProfile({
  mobileNumber,
  panNumber,
  queryWebhookDb,
  parseJsonObject,
  buildCamsProcessedDataModel,
  buildCamsSalaryProfile
} = {}) {
  const normalizedMobile = String(mobileNumber || '').trim()
  const normalizedPan = String(panNumber || '').trim().toUpperCase()
  if (!normalizedMobile && !normalizedPan) return null

  try {
    const conditions = []
    const params = []

    if (normalizedMobile) {
      conditions.push(`mobile_number = ?`)
      params.push(normalizedMobile)
    }
    if (normalizedPan) {
      conditions.push(`pan_number = ?`)
      params.push(normalizedPan)
    }

    const rows = await queryWebhookDb(
      `SELECT *
       FROM cams_salary_profiles
       WHERE ${conditions.join(' OR ')}
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      params
    )
    if (rows[0]) return rows[0]
    return getLatestCamsSalaryProfileFromWebhookLogs({
      mobileNumber: normalizedMobile,
      panNumber: normalizedPan,
      queryWebhookDb,
      parseJsonObject,
      buildCamsProcessedDataModel,
      buildCamsSalaryProfile
    })
  } catch (error) {
    console.error('CAMS Salary Profile Lookup Error:', error.message)
    return getLatestCamsSalaryProfileFromWebhookLogs({
      mobileNumber: normalizedMobile,
      panNumber: normalizedPan,
      queryWebhookDb,
      parseJsonObject,
      buildCamsProcessedDataModel,
      buildCamsSalaryProfile
    })
  }
}

async function getLatestCamsPushDataRecord({ mobileNumber, panNumber, queryWebhookDb } = {}) {
  const normalizedMobile = String(mobileNumber || '').trim()
  const normalizedPan = String(panNumber || '').trim().toUpperCase()
  if (!normalizedMobile && !normalizedPan) return null

  try {
    const conditions = []
    const params = []

    if (normalizedMobile) {
      conditions.push(`mobile_number = ?`)
      params.push(normalizedMobile)
      conditions.push(`customer_id LIKE ?`)
      params.push(`${normalizedMobile}@%`)
    }
    if (normalizedPan) {
      conditions.push(`pan = ?`)
      params.push(normalizedPan)
    }

    const rows = await queryWebhookDb(
      `SELECT *
       FROM cams_push_data_records
       WHERE ${conditions.join(' OR ')}
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      params
    )

    if (rows[0]) return rows[0]

    const fallbackConditions = [`payload LIKE ?`]
    const fallbackParams = []
    const identityClauses = []

    if (normalizedMobile) {
      identityClauses.push(normalizedMobile)
    }
    if (normalizedPan) {
      identityClauses.push(normalizedPan)
    }

    if (!identityClauses.length) return null
    fallbackParams.push(`%${identityClauses.join('%')}%`)

    const webhookRows = await queryWebhookDb(
      `SELECT id, source, payload, created_at
       FROM general_webhook_logs
       WHERE ${fallbackConditions.join(' AND ')}
       ORDER BY created_at DESC, id DESC
       LIMIT 10`,
      fallbackParams
    )

    for (const row of webhookRows) {
      const payload = parseJsonObjectSafely(row.payload)
      if (!payload || typeof payload !== 'object') continue
      const purpose = String(payload?.purpose || '').trim()
      if (!['Push_Data', 'Processed_Data'].includes(purpose)) continue
      const dataDetail = payload?.dataDetail && typeof payload.dataDetail === 'object'
        ? payload.dataDetail
        : {}
      const pdfBase64 = normalizePdfBase64Value(dataDetail.pdfbase64 || dataDetail.pdfBase64)
      const pdfBinary = normalizePdfBase64Value(dataDetail.pdfbinary || dataDetail.pdfBinary)
      const reportData = dataDetail.reportData || null

      if (!pdfBase64 && !pdfBinary && !reportData) {
        continue
      }

      return {
        id: null,
        source: row.source || null,
        purpose: String(payload?.purpose || '').trim() || null,
        customer_id: String(payload?.customerId || '').trim() || null,
        mobile_number: normalizedMobile || null,
        pan: String(payload?.pan || '').trim().toUpperCase() || null,
        pdf_base64: pdfBase64,
        pdf_binary: pdfBinary,
        raw_data_detail_json: dataDetail,
        created_at: row.created_at || null
      }
    }

    return null
  } catch (error) {
    console.error('CAMS Push Data Lookup Error:', error.message)
    return null
  }
}

async function getStoredFinduitFiItems({
  mobileNumber,
  panNumber,
  consentId,
  sessionId,
  queryWebhookDb,
  parseJsonObject,
  buildCamsProcessedDataModel,
  buildCamsSalaryProfile
} = {}) {
  const conditions = []
  const params = []

  const normalizedMobile = String(mobileNumber || '').trim()
  const normalizedPan = String(panNumber || '').trim().toUpperCase()
  const normalizedConsentId = String(consentId || '').trim()
  const normalizedSessionId = String(sessionId || '').trim()

  if (normalizedConsentId) {
    conditions.push(`sp.consent_id = ?`)
    params.push(normalizedConsentId)
  }
  if (normalizedSessionId) {
    conditions.push(`sp.consent_handle = ?`)
    params.push(normalizedSessionId)
  }
  if (normalizedMobile) {
    conditions.push(`sp.mobile_number = ?`)
    params.push(normalizedMobile)
  }
  if (normalizedPan) {
    conditions.push(`sp.pan_number = ?`)
    params.push(normalizedPan)
  }

  if (!conditions.length) return []

  try {
    const rows = await queryWebhookDb(
      `SELECT sp.*
       FROM cams_salary_profiles sp
       WHERE ${conditions.join(' OR ')}
       ORDER BY sp.created_at DESC, sp.id DESC
       LIMIT 20`,
      params
    )
    if (rows.length) {
      return rows.map((row) => mapSalaryProfileToStoredFinduitItem(row))
    }

    const webhookFallback = await getLatestCamsSalaryProfileFromWebhookLogs({
      mobileNumber: normalizedMobile,
      panNumber: normalizedPan,
      queryWebhookDb,
      parseJsonObject,
      buildCamsProcessedDataModel,
      buildCamsSalaryProfile
    })
    return webhookFallback ? [mapSalaryProfileToStoredFinduitItem(webhookFallback)] : []
  } catch (error) {
    console.error('Stored Finduit FI Item Lookup Error:', error.message)
    const webhookFallback = await getLatestCamsSalaryProfileFromWebhookLogs({
      mobileNumber: normalizedMobile,
      panNumber: normalizedPan,
      queryWebhookDb,
      parseJsonObject,
      buildCamsProcessedDataModel,
      buildCamsSalaryProfile
    })
    return webhookFallback ? [mapSalaryProfileToStoredFinduitItem(webhookFallback)] : []
  }
}

async function validateAccountAgainstCamsProfile({
  accountNumber,
  ifscCode,
  mobileNumber,
  panNumber,
  getLast4Digits,
  queryWebhookDb,
  parseJsonObject,
  buildCamsProcessedDataModel,
  buildCamsSalaryProfile
} = {}) {
  const enteredLast4 = getLast4Digits(accountNumber)
  if (!enteredLast4) {
    return { valid: false, reason: 'Entered account number is invalid.' }
  }

  const profile = await getLatestCamsSalaryProfile({
    mobileNumber,
    panNumber,
    queryWebhookDb,
    parseJsonObject,
    buildCamsProcessedDataModel,
    buildCamsSalaryProfile
  })
  if (!profile || !profile.account_last4) {
    return { valid: true, profile: null }
  }

  const expectedLast4 = String(profile.account_last4 || '').trim()
  const expectedIfsc = String(profile.ifsc_code || '').trim().toUpperCase()
  const normalizedIfsc = String(ifscCode || '').trim().toUpperCase()
  const mismatchReasons = []

  if (expectedLast4 && expectedLast4 !== enteredLast4) {
    mismatchReasons.push(`account number ending with ${expectedLast4}`)
  }

  if (expectedIfsc && normalizedIfsc && expectedIfsc !== normalizedIfsc) {
    mismatchReasons.push(`IFSC ${expectedIfsc}`)
  }

  if (mismatchReasons.length) {
    return {
      valid: false,
      profile,
      reason: `Entered bank details do not match the salary account received from CAMS. Please check the ${mismatchReasons.join(' and ')}.`
    }
  }

  return { valid: true, profile }
}

module.exports = {
  isWithinLast24Hours,
  getSimpleAaStatus,
  getLatestCamsSalaryProfile,
  getLatestCamsPushDataRecord,
  getStoredFinduitFiItems,
  validateAccountAgainstCamsProfile
}
