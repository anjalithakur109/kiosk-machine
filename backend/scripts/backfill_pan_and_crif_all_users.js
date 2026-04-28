const db = require('../db')
const { loadEnv } = require('../loadEnv')
const { fetchAndStoreCrifCreditReport } = require('../services/crifService')

loadEnv()

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function normalizePan(value) {
  return String(value || '').trim().toUpperCase()
}

function normalizeMobileForComparison(value) {
  const digits = String(value || '').replace(/\D/g, '')
  if (!digits) return ''
  return digits.length > 10 ? digits.slice(-10) : digits
}

function formatCrifDate(date = new Date()) {
  const dd = String(date.getDate()).padStart(2, '0')
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const yyyy = String(date.getFullYear())
  return `${dd}-${mm}-${yyyy}`
}

function formatCrifDateTime(date = new Date()) {
  const hh = String(date.getHours()).padStart(2, '0')
  const mi = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  return `${formatCrifDate(date)} ${hh}:${mi}:${ss}`
}

function normalizeDateOfBirthForCrif(rawDob) {
  const value = String(rawDob || '').trim()
  if (!value) return ''
  if (/^\d{2}-\d{2}-\d{4}$/.test(value)) return value
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(value)) {
    const [dd, mm, yyyy] = value.split('/')
    return `${dd}-${mm}-${yyyy}`
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [yyyy, mm, dd] = value.split('-')
    return `${dd}-${mm}-${yyyy}`
  }
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value : formatCrifDate(parsed)
}

function normalizeCrifState(value) {
  const raw = String(value || '').trim().toUpperCase()
  if (!raw) return ''
  if (raw.length === 2) return raw
  const stateMap = {
    'ANDAMAN AND NICOBAR ISLANDS': 'AN',
    'ANDHRA PRADESH': 'AP',
    'ARUNACHAL PRADESH': 'AR',
    ASSAM: 'AS',
    BIHAR: 'BR',
    CHANDIGARH: 'CH',
    CHHATTISGARH: 'CG',
    'DADRA AND NAGAR HAVELI': 'DN',
    'DAMAN AND DIU': 'DD',
    DELHI: 'DL',
    GOA: 'GA',
    GUJARAT: 'GJ',
    HARYANA: 'HR',
    'HIMACHAL PRADESH': 'HP',
    'JAMMU AND KASHMIR': 'JK',
    JHARKHAND: 'JH',
    KARNATAKA: 'KA',
    KERALA: 'KL',
    LADAKH: 'LA',
    LAKSHADWEEP: 'LD',
    'MADHYA PRADESH': 'MP',
    MAHARASHTRA: 'MH',
    MANIPUR: 'MN',
    MEGHALAYA: 'ML',
    MIZORAM: 'MZ',
    NAGALAND: 'NL',
    ODISHA: 'OR',
    ORISSA: 'OR',
    PUDUCHERRY: 'PY',
    PONDICHERRY: 'PY',
    PUNJAB: 'PB',
    RAJASTHAN: 'RJ',
    SIKKIM: 'SK',
    'TAMIL NADU': 'TN',
    TELANGANA: 'TS',
    TRIPURA: 'TR',
    'UTTAR PRADESH': 'UP',
    UTTARAKHAND: 'UK',
    'WEST BENGAL': 'WB'
  }
  return stateMap[raw] || ''
}

function sanitizeCrifCity(value) {
  return String(value || '').trim().toUpperCase()
}

function sanitizeCrifPin(value) {
  const pin = String(value || '').replace(/\D/g, '').slice(0, 6)
  return pin.length === 6 ? pin : ''
}

function buildAddressText(addressObj = {}) {
  return [
    addressObj.building_name,
    addressObj.flat_no,
    addressObj.locality,
    addressObj.street_name,
    addressObj.address,
    addressObj.line1,
    addressObj.line2,
    addressObj.raw
  ].map((x) => String(x || '').trim()).filter(Boolean).join(', ')
}

function extractPanAddress(address) {
  if (!address) return {}
  if (typeof address === 'string') {
    try {
      return JSON.parse(address)
    } catch (_error) {
      return { raw: address }
    }
  }
  return address
}

function getApplicantNames(panData = {}) {
  const fullName = String(panData.fullname || panData.full_name || panData.name || '').trim()
  const firstName = String(panData.first_name || '').trim() || fullName.split(/\s+/)[0] || 'CUSTOMER'
  const lastName = String(panData.last_name || '').trim() || fullName.split(/\s+/).slice(1).join(' ') || 'NA'
  return { firstName, lastName }
}

function getCrifFallbackAddress() {
  const normalizedState = normalizeCrifState(process.env.CRIF_FALLBACK_STATE || 'HR')
  const normalizedPin = sanitizeCrifPin(process.env.CRIF_FALLBACK_PIN || '122001')
  const normalizedCity = sanitizeCrifCity(process.env.CRIF_FALLBACK_CITY || 'GURGAON')
  const addressText = String(process.env.CRIF_FALLBACK_ADDRESS_TEXT || 'GURGAON').trim()
  return {
    normalizedState,
    normalizedPin,
    normalizedCity,
    addressText,
    country: String(process.env.CRIF_FALLBACK_COUNTRY || 'INDIA').trim().toUpperCase()
  }
}

function resolveCrifAddress(address = {}) {
  const primary = {
    normalizedState: normalizeCrifState(address.state || address.region),
    normalizedPin: sanitizeCrifPin(address.pincode || address.pin),
    normalizedCity: sanitizeCrifCity(address.city || address.district || address.town || address.locality),
    addressText: buildAddressText(address),
    country: String(address.country || 'INDIA').trim().toUpperCase(),
    locality: String(address.locality || '').trim()
  }

  const hasPrimary = !!(primary.normalizedState && primary.normalizedPin && primary.normalizedCity && primary.addressText)
  if (hasPrimary || String(process.env.CRIF_ALLOW_ADDRESS_FALLBACK || 'true').trim().toLowerCase() === 'false') {
    return { ...primary, usedFallback: false }
  }

  const fallback = getCrifFallbackAddress()
  return {
    normalizedState: primary.normalizedState || fallback.normalizedState,
    normalizedPin: primary.normalizedPin || fallback.normalizedPin,
    normalizedCity: primary.normalizedCity || fallback.normalizedCity,
    addressText: primary.addressText || fallback.addressText,
    country: String(address.country || fallback.country || 'INDIA').trim().toUpperCase(),
    locality: String(address.locality || primary.normalizedCity || fallback.normalizedCity || '').trim(),
    usedFallback: true
  }
}

function buildCrifInquiryRef(date = new Date()) {
  const yyyy = String(date.getFullYear())
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const mi = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  return `${yyyy}${mm}${dd}${hh}${mi}${ss}${String(process.env.CRIF_CUSTOMER_ID || 'CRIF').trim()}`
}

function buildCrifRequestPayload({ panNumber, mobile, panData = {} }) {
  const now = new Date()
  const inquiryRefNo = buildCrifInquiryRef(now)
  const address = extractPanAddress(panData.address || panData.address_json)
  const { firstName, lastName } = getApplicantNames(panData)
  const resolvedAddress = resolveCrifAddress(address)
  const phoneValue = String(mobile || panData.mobile_number || panData.mobile || '').replace(/\D/g, '')
  if (!phoneValue || phoneValue.length < 10) {
    throw new Error('CRIF request blocked: mobile number is missing or invalid')
  }
  if (!resolvedAddress.normalizedState || !resolvedAddress.normalizedPin || !resolvedAddress.normalizedCity || !resolvedAddress.addressText) {
    throw new Error('CRIF request blocked: address is missing and fallback address is not configured')
  }
  if (resolvedAddress.usedFallback) {
    console.warn(`[CRIF] Address fallback used for PAN ${panNumber}. city=${resolvedAddress.normalizedCity} state=${resolvedAddress.normalizedState} pin=${resolvedAddress.normalizedPin}`)
  }

  const dobDt = normalizeDateOfBirthForCrif(panData.dob)
  const payload = {
    'REQUEST-FILE': {
      'HEADER-SEGMENT': {
        'PRODUCT-TYPE': String(process.env.CRIF_PRODUCT_TYPE || '').trim(),
        'PRODUCT-VER': String(process.env.CRIF_PRODUCT_VER || '').trim(),
        'USER-ID': String(process.env.CRIF_USER_ID || '').trim(),
        'USER-PWD': String(process.env.CRIF_PASSWORD || '').trim(),
        'REQ-MBR': String(process.env.CRIF_REQ_MBR || 'NB').trim(),
        'INQ-DT-TM': formatCrifDate(now),
        'REQ-VOL-TYPE': String(process.env.CRIF_REQ_VOL_TYPE || 'ORIGINAL').trim(),
        'REQ-ACTN-TYPE': String(process.env.CRIF_REQ_ACTN_TYPE || 'SINGLE').trim(),
        'AUTH-FLG': 'Y',
        'AUTH-TITLE': 'USER',
        'RES-FRMT': String(process.env.CRIF_RES_FRMT || 'JSON').trim(),
        'MEMBER-PREF-OVERRIDE': 'N',
        'RES-FRMT-EMBD': String(process.env.CRIF_RES_FRMT_EMBD || 'Y').trim(),
        'LOS-NAME': 'INHOUSE',
        'LOS-VENDOR': '',
        'LOS-VERSION': '',
        'REQ-SERVICES-TYPE': String(process.env.CRIF_REQ_SERVICES_TYPE || 'CREDIT').trim()
      },
      INQUIRY: {
        'APPLICANT-SEGMENT': {
          'APPLICANT-ID': '1',
          'FIRST-NAME': firstName.toUpperCase(),
          'LAST-NAME': lastName.toUpperCase(),
          DOB: dobDt ? { 'DOB-DT': dobDt } : undefined,
          IDS: [
            {
              TYPE: String(process.env.CRIF_ID_TYPE || 'ID07').trim(),
              VALUE: panNumber
            }
          ],
          PHONES: [
            {
              TYPE: String(process.env.CRIF_PHONE_TYPE || 'P03').trim(),
              VALUE: phoneValue
            }
          ],
          EMAILS: String(panData.email || '').trim() ? [{ EMAIL: String(panData.email || '').trim() }] : [],
          'ACCOUNT-NUMBER': '',
          ADDRESSES: [
            {
              TYPE: String(process.env.CRIF_ADDRESS_TYPE || 'D05').trim(),
              'ADDRESS-TEXT': resolvedAddress.addressText,
              CITY: resolvedAddress.normalizedCity,
              LOCALITY: resolvedAddress.locality,
              STATE: resolvedAddress.normalizedState,
              PIN: resolvedAddress.normalizedPin,
              COUNTRY: resolvedAddress.country
            }
          ]
        },
        'APPLICATION-SEGMENT': {
          'INQUIRY-UNIQUE-REF-NO': inquiryRefNo,
          'CREDIT-RPT-ID': '',
          'CREDIT-RPT-TRN-DT-TM': formatCrifDateTime(now),
          'CREDIT-INQ-PURPS-TYPE': String(process.env.CRIF_CREDIT_PURPOSE_TYPE || '00').trim(),
          'CREDIT-INQUIRY-STAGE': '',
          'CLIENT-CONTRIBUTOR-ID': '',
          'BRANCH-ID': '',
          'APPLICATION-ID': inquiryRefNo,
          'ACNT-OPEN-DT': '',
          'LOAN-AMT': '',
          'LTV': '',
          'TERM': '',
          'LOAN-TYPE': String(process.env.CRIF_LOAN_TYPE || 'A01').trim()
        }
      }
    }
  }

  return { inquiryRefNo, payload }
}

async function fetchPanDetailsFromDigitap(pan, mobile) {
  const url = String(process.env.DIGITAP_PAN_URL || '').trim()
  const authorization = String(process.env.DIGITAP_PAN_AUTHORIZATION || '').trim()
  if (!url || !authorization) {
    throw new Error('Digitap PAN config is missing')
  }

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      client_ref_num: `${normalizeMobileForComparison(mobile) || 'client'}-${Date.now()}`,
      pan
    })
  })

  const responseJson = await response.json()
  if (!response.ok) {
    throw new Error(responseJson?.message || `Digitap PAN lookup failed with HTTP ${response.status}`)
  }

  return responseJson
}

function buildPanVerificationFromDigitapResponse(responseJson, mobile) {
  const result = responseJson?.result || {}
  const pan = normalizePan(result.pan || result.number || '')
  if (!pan) return null

  const normalizedResult = {
    pan,
    pan_type: result.pan_type || result.typeOfHolder || null,
    fullname: result.fullname || result.name || null,
    first_name: result.first_name || result.firstName || null,
    middle_name: result.middle_name || result.middleName || null,
    last_name: result.last_name || result.lastName || null,
    gender: result.gender || null,
    aadhaar_number: result.aadhaar_number || result.maskedAadhaarNumber || null,
    aadhaar_linked: typeof result.aadhaar_linked === 'boolean'
      ? result.aadhaar_linked
      : result.aadhaarLinked === true
        ? true
        : result.aadhaarLinked === false
          ? false
          : null,
    dob: result.dob || result.dateOfBirth || null,
    mobile: normalizeMobileForComparison(mobile) || result.mobile || result.mobileNumber || null,
    email: result.email || result.emailId || null,
    address_json: result.address || result.address_json || {}
  }

  return {
    isValid: Boolean(responseJson?.result_code === 101 && responseJson?.http_response_code === 200 && result.pan),
    clientRefNum: responseJson?.client_ref_num || null,
    responseJson: {
      ...responseJson,
      result: normalizedResult
    }
  }
}

async function savePanVerificationToDb({ userId = null, mobile = null, panNumber, panVerification }) {
  const normalizedPan = normalizePan(panNumber || panVerification?.responseJson?.result?.pan || '')
  if (!normalizedPan || !panVerification?.responseJson) return null

  const result = panVerification.responseJson.result || {}
  const addressJson = result.address_json || result.address || {}
  const apiResultCodeRaw = panVerification.responseJson?.result_code ?? panVerification.responseJson?.http_response_code ?? null
  const apiResultCode = apiResultCodeRaw === null || typeof apiResultCodeRaw === 'undefined' || apiResultCodeRaw === ''
    ? null
    : Number(apiResultCodeRaw)
  const requestId = panVerification.responseJson?.request_id || null
  const clientRefNum = panVerification.responseJson?.client_ref_num || panVerification.clientRefNum || null
  const normalizedMobile = normalizeMobileForComparison(mobile || result.mobile || result.mobileNumber || '')

  const existingRows = await db.query(
    `SELECT id
     FROM pan_details
     WHERE (? IS NOT NULL AND user_id = ?)
        OR pan = ?
     ORDER BY verified_at DESC, id DESC
     LIMIT 1`,
    [Number.isFinite(userId) ? userId : null, Number.isFinite(userId) ? userId : null, normalizedPan]
  )
  const existingRow = existingRows[0] || null
  const values = [
    Number.isFinite(userId) ? userId : null,
    normalizedMobile || String(mobile || '').trim(),
    normalizedPan,
    result.pan_type || null,
    result.fullname || null,
    result.first_name || null,
    result.middle_name || null,
    result.last_name || null,
    result.gender || null,
    result.aadhaar_number || null,
    typeof result.aadhaar_linked === 'boolean' ? result.aadhaar_linked : null,
    result.dob || null,
    result.mobile || null,
    result.email || null,
    JSON.stringify(addressJson || {}),
    Number.isFinite(apiResultCode) ? apiResultCode : null,
    requestId,
    clientRefNum,
    JSON.stringify(panVerification.responseJson)
  ]

  if (existingRow?.id) {
    await db.execute(
      `UPDATE pan_details
       SET user_id = ?,
           mobile_number = ?,
           pan = ?,
           pan_type = ?,
           fullname = ?,
           first_name = ?,
           middle_name = ?,
           last_name = ?,
           gender = ?,
           aadhaar_number = ?,
           aadhaar_linked = ?,
           dob = ?,
           mobile = ?,
           email = ?,
           address_json = ?,
           api_result_code = ?,
           request_id = ?,
           client_ref_num = ?,
           response_payload = ?,
           verified_at = NOW()
       WHERE id = ?`,
      [...values, existingRow.id]
    )
  } else {
    await db.execute(
      `INSERT INTO pan_details
       (user_id, mobile_number, pan, pan_type, fullname, first_name, middle_name, last_name, gender, aadhaar_number, aadhaar_linked, dob, mobile, email, address_json, api_result_code, request_id, client_ref_num, response_payload, verified_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      values
    )
  }
}

async function getExistingPanDetails(user) {
  const rows = await db.query(
    `SELECT *
     FROM pan_details
     WHERE user_id = ? OR pan = ?
     ORDER BY verified_at DESC, id DESC
     LIMIT 1`,
    [user.id || null, user.pan_number || null]
  )
  const row = rows[0] || null
  if (!row) return null

  let responsePayload = null
  try {
    responsePayload = typeof row.response_payload === 'string'
      ? JSON.parse(row.response_payload)
      : row.response_payload
  } catch (_error) {
    responsePayload = null
  }

  const result = responsePayload?.result || {
    pan: row.pan || user.pan_number || null,
    pan_type: row.pan_type || null,
    fullname: row.fullname || null,
    first_name: row.first_name || null,
    middle_name: row.middle_name || null,
    last_name: row.last_name || null,
    gender: row.gender || null,
    aadhaar_number: row.aadhaar_number || null,
    aadhaar_linked: row.aadhaar_linked === 1 || row.aadhaar_linked === true,
    dob: row.dob || null,
    mobile: row.mobile || row.mobile_number || null,
    email: row.email || null,
    address_json: row.address_json || {}
  }

  return {
    isValid: true,
    clientRefNum: row.client_ref_num || null,
    responseJson: responsePayload || {
      result_code: row.api_result_code || 101,
      request_id: row.request_id || null,
      client_ref_num: row.client_ref_num || null,
      result
    }
  }
}

async function main() {
  const limit = Number.parseInt(process.env.BACKFILL_LIMIT || '0', 10) || 0
  const delayMs = Number.parseInt(process.env.BACKFILL_DELAY_MS || '250', 10) || 0
  const startId = Number.parseInt(process.env.BACKFILL_START_ID || '0', 10) || 0
  const onlyMissingPanDetails = String(process.env.BACKFILL_ONLY_MISSING_PAN_DETAILS || 'false').trim().toLowerCase() === 'true'

  const where = ['pan_number IS NOT NULL', "TRIM(pan_number) <> ''"]
  const params = []
  if (startId > 0) {
    where.push('id >= ?')
    params.push(startId)
  }
  if (onlyMissingPanDetails) {
    where.push(`id NOT IN (
      SELECT DISTINCT user_id
      FROM pan_details
      WHERE user_id IS NOT NULL
    )`)
  }

  const sql = `
    SELECT id, full_name, mobile_number, pan_number
    FROM users
    WHERE ${where.join(' AND ')}
    ORDER BY id ASC
    ${limit > 0 ? 'LIMIT ?' : ''}
  `
  if (limit > 0) params.push(limit)

  const users = await db.query(sql, params)
  const summary = {
    scanned: users.length,
    panSaved: 0,
    crifSaved: 0,
    panFailures: 0,
    crifFailures: 0,
    reusedExistingPan: 0
  }

  for (const user of users) {
    const panNumber = normalizePan(user.pan_number)
    const mobile = normalizeMobileForComparison(user.mobile_number)
    if (!panNumber) continue

    try {
      let panVerification = null
      try {
        const responseJson = await fetchPanDetailsFromDigitap(panNumber, mobile || user.mobile_number || null)
        panVerification = buildPanVerificationFromDigitapResponse(responseJson, mobile || user.mobile_number || null)
      } catch (digitapError) {
        console.warn('[BACKFILL][PAN] Digitap lookup failed, trying existing row', {
          userId: user.id,
          pan: panNumber,
          error: digitapError.message
        })
        panVerification = await getExistingPanDetails(user)
        if (panVerification) {
          summary.reusedExistingPan += 1
        }
      }

      if (!panVerification || !panVerification.responseJson?.result) {
        summary.panFailures += 1
        console.warn('[BACKFILL][PAN] skipped user; no PAN data available', {
          userId: user.id,
          pan: panNumber
        })
        continue
      }

      await savePanVerificationToDb({
        userId: user.id,
        mobile: mobile || user.mobile_number || null,
        panNumber,
        panVerification
      })
      summary.panSaved += 1

      const crifResult = await fetchAndStoreCrifCreditReport({
        userId: user.id,
        mobile: user.mobile_number || panVerification.responseJson.result.mobile || null,
        panNumber,
        panData: panVerification.responseJson.result,
        db,
        fetchImpl: fetch,
        crifConfig: {
          apiUrl: process.env.CRIF_API_URL,
          customerId: process.env.CRIF_CUSTOMER_ID,
          productType: process.env.CRIF_PRODUCT_TYPE,
          productVer: process.env.CRIF_PRODUCT_VER,
          password: process.env.CRIF_PASSWORD,
          userId: process.env.CRIF_USER_ID,
          cacheHours: 0
        },
        buildCrifRequestPayload,
        sanitizeCrifResponsePayloadForStorage: (payload) => JSON.stringify(payload || {}),
        detectAndDecodeEmbeddedReport: () => null,
        findFirstNumericByKey: (input, matcher) => {
          const stack = [input]
          while (stack.length) {
            const current = stack.pop()
            if (!current || typeof current !== 'object') continue
            for (const [key, value] of Object.entries(current)) {
              if (matcher(key, value)) {
                const numeric = Number(String(value).replace(/[^\d.-]/g, ''))
                if (Number.isFinite(numeric)) return numeric
              }
              if (value && typeof value === 'object') stack.push(value)
            }
          }
          return null
        },
        normalizeMobileForComparison,
        parseNumberLike: (value) => {
          if (value === null || typeof value === 'undefined') return null
          const numeric = Number(String(value).replace(/[^\d.-]/g, ''))
          return Number.isFinite(numeric) ? numeric : null
        }
      })

      if (Number.isFinite(Number(crifResult?.creditScore))) {
        summary.crifSaved += 1
      }

      console.log('[BACKFILL][OK]', JSON.stringify({
        userId: user.id,
        pan: panNumber,
        name: panVerification.responseJson.result.fullname || panVerification.responseJson.result.name || null,
        dob: panVerification.responseJson.result.dob || null,
        creditScore: crifResult?.creditScore ?? null,
        bureauStatus: crifResult?.bureauStatus || null
      }))
    } catch (error) {
      summary.crifFailures += 1
      console.error('[BACKFILL][ERROR]', JSON.stringify({
        userId: user.id,
        pan: panNumber,
        error: error.message
      }))
    }

    if (delayMs > 0) {
      await sleep(delayMs)
    }
  }

  console.log(JSON.stringify(summary, null, 2))
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error.message || error)
    process.exit(1)
  })
