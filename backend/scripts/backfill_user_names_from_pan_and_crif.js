const db = require('../db')
const { loadEnv } = require('../loadEnv')
const { extractCrifApplicantName } = require('../services/crifService')

loadEnv()

const PLACEHOLDER_NAMES = new Set([
  'NEW USER',
  'DEMO USER',
  'CUSTOMER',
  'UNKNOWN',
  'NA',
  'N/A'
])

function normalizeName(value) {
  return String(value || '')
    .trim()
    .replace(/\s+/g, ' ')
}

function isMeaningfulName(value) {
  const normalized = normalizeName(value).toUpperCase()
  return Boolean(normalized) && !PLACEHOLDER_NAMES.has(normalized)
}

function maskPan(value) {
  const normalized = normalizeName(value).toUpperCase()
  if (!normalized) {
    return null
  }
  if (normalized.length <= 4) {
    return '*'.repeat(normalized.length)
  }
  return `${'*'.repeat(normalized.length - 4)}${normalized.slice(-4)}`
}

function parseAadhaarLinkedValue(value) {
  if (value === null || typeof value === 'undefined' || value === '') {
    return null
  }
  if (value === true || value === 1) {
    return 1
  }
  if (value === false || value === 0) {
    return 0
  }
  const normalized = String(value).trim().toLowerCase()
  if (['true', 'yes', 'y', '1'].includes(normalized)) {
    return 1
  }
  if (['false', 'no', 'n', '0'].includes(normalized)) {
    return 0
  }
  const numeric = Number.parseInt(normalized, 10)
  if (Number.isFinite(numeric)) {
    return numeric > 0 ? 1 : 0
  }
  return null
}

async function fetchPanDetailsFromDigitap(pan) {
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
      client_ref_num: `backfill-${pan}-${Date.now()}`,
      pan
    })
  })

  const responseJson = await response.json()
  if (!response.ok) {
    throw new Error(responseJson?.message || `Digitap PAN lookup failed with HTTP ${response.status}`)
  }

  return responseJson
}

function extractNameFromPanRow(row = {}) {
  const direct = normalizeName(row.fullname)
  if (isMeaningfulName(direct)) return direct

  const parts = [row.first_name, row.middle_name, row.last_name]
    .map((part) => normalizeName(part))
    .filter(Boolean)
  const joined = parts.join(' ')
  return isMeaningfulName(joined) ? joined : null
}

async function fetchBestPanDetails(user) {
  const rows = await db.query(
    `SELECT id, user_id, mobile_number, pan, fullname, first_name, middle_name, last_name, verified_at
     FROM pan_details
     WHERE (user_id = ? OR mobile_number = ? OR pan = ?)
     ORDER BY verified_at DESC, id DESC
     LIMIT 5`,
    [user.id || null, user.mobile_number || null, user.pan_number || null]
  )
  for (const row of rows) {
    const candidate = extractNameFromPanRow(row)
    if (candidate) return { name: candidate, row }
  }
  return { name: null, row: null }
}

async function fetchBestCrifName(user) {
  const rows = await db.query(
    `SELECT applicant_name, parsed_summary, request_payload, response_payload, created_at
     FROM credit_bureau_checks
     WHERE (user_id = ? OR pan_number = ? OR mobile_number = ?)
     ORDER BY created_at DESC, id DESC
     LIMIT 5`,
    [user.id || null, user.pan_number || null, user.mobile_number || null]
  )
  for (const row of rows) {
    const parsedSummary = (() => {
      try {
        return row.parsed_summary
          ? (typeof row.parsed_summary === 'string' ? JSON.parse(row.parsed_summary) : row.parsed_summary)
          : {}
      } catch (_error) {
        return {}
      }
    })()

    const responsePayload = (() => {
      try {
        return row.response_payload
          ? (typeof row.response_payload === 'string' ? JSON.parse(row.response_payload) : row.response_payload)
          : null
      } catch (_error) {
        return null
      }
    })()

    const requestPayload = (() => {
      try {
        return row.request_payload
          ? (typeof row.request_payload === 'string' ? JSON.parse(row.request_payload) : row.request_payload)
          : null
      } catch (_error) {
        return null
      }
    })()

    const candidate = [
      parsedSummary?.applicantName,
      row.applicant_name,
      extractCrifApplicantName(responsePayload || {}),
      extractCrifApplicantName(requestPayload || {})
    ].map((value) => normalizeName(value)).find((value) => isMeaningfulName(value))
    if (candidate) return candidate
  }
  return null
}

function extractDigitapName(responseJson = {}) {
  const result = responseJson?.result || {}
  const direct = normalizeName(result.fullname || result.full_name)
  if (isMeaningfulName(direct)) return direct
  const parts = [result.first_name, result.middle_name, result.last_name]
    .map((part) => normalizeName(part))
    .filter(Boolean)
  const joined = parts.join(' ')
  return isMeaningfulName(joined) ? joined : null
}

async function updateUserAndPanDetailsAtomically(user, chosenName, panResult, digitapResponse) {
  const connection = await db.getPool().getConnection()
  try {
    await connection.beginTransaction()
    await connection.execute('UPDATE users SET full_name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [chosenName, user.id])

    const sourceRow = panResult?.row || null
    const sourcePayload = digitapResponse || (sourceRow ? {
      result: {
        pan_type: sourceRow.pan_type || null,
        fullname: sourceRow.fullname || null,
        first_name: sourceRow.first_name || null,
        middle_name: sourceRow.middle_name || null,
        last_name: sourceRow.last_name || null,
        gender: sourceRow.gender || null,
        aadhaar_number: sourceRow.aadhaar_number || null,
        aadhaar_linked: parseAadhaarLinkedValue(sourceRow.aadhaar_linked),
        dob: sourceRow.dob || null,
        mobile: sourceRow.mobile || user.mobile_number || null,
        email: sourceRow.email || null,
        address_json: sourceRow.address_json || null
      },
      http_response_code: sourceRow.api_result_code || null,
      request_id: sourceRow.request_id || null,
      client_ref_num: sourceRow.client_ref_num || null,
      response_payload: sourceRow.response_payload || null
    } : null)

    if (sourcePayload) {
      const result = sourcePayload?.result || {}
      const addressJson = result.address_json || result.address || {}
      const addressPayload = typeof addressJson === 'string' ? addressJson : JSON.stringify(addressJson || {})
      const storedResponsePayload = sourcePayload.response_payload || sourcePayload
      let existingRow = null
      if (user.id) {
        const [rowsByUser] = await connection.execute(
          `SELECT id
           FROM pan_details
           WHERE user_id = ?
           ORDER BY verified_at DESC, id DESC
           LIMIT 1 FOR UPDATE`,
          [user.id]
        )
        existingRow = rowsByUser[0] || null
      }
      if (!existingRow && user.pan_number) {
        const [rowsByPan] = await connection.execute(
          `SELECT id
           FROM pan_details
           WHERE pan = ?
           ORDER BY verified_at DESC, id DESC
           LIMIT 1 FOR UPDATE`,
          [user.pan_number]
        )
        existingRow = rowsByPan[0] || null
      }

      const values = [
        user.id || null,
        user.mobile_number || null,
        user.pan_number || null,
        result.pan_type || null,
        chosenName,
        result.first_name || null,
        result.middle_name || null,
        result.last_name || null,
        result.gender || null,
        result.aadhaar_number || null,
        parseAadhaarLinkedValue(result.aadhaar_linked),
        result.dob || null,
        result.mobile || user.mobile_number || null,
        result.email || null,
        addressPayload,
        sourcePayload.http_response_code || null,
        sourcePayload.request_id || null,
        sourcePayload.client_ref_num || null,
        JSON.stringify(storedResponsePayload || {})
      ]

      if (existingRow?.id) {
        await connection.execute(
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
        await connection.execute(
          `INSERT INTO pan_details
           (user_id, mobile_number, pan, pan_type, fullname, first_name, middle_name, last_name, gender, aadhaar_number, aadhaar_linked, dob, mobile, email, address_json, api_result_code, request_id, client_ref_num, response_payload, verified_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
          values
        )
      }
    }

    await connection.commit()
  } catch (error) {
    try {
      await connection.rollback()
    } catch (_rollbackError) {
      // ignore rollback failures
    }
    throw error
  } finally {
    connection.release()
  }
}

async function main() {
  const users = await db.query(
    `SELECT id, full_name, mobile_number, pan_number
     FROM users
     WHERE full_name IS NULL
        OR TRIM(full_name) = ''
        OR UPPER(TRIM(full_name)) IN ('NEW USER', 'DEMO USER', 'CUSTOMER', 'UNKNOWN', 'NA', 'N/A')`
  )

  let processed = 0
  let updated = 0
  let fromPan = 0
  let fromCrif = 0
  const skipped = []

  for (const user of users) {
    processed += 1
    const currentName = normalizeName(user.full_name)
    let chosenName = null
    let digitapResponse = null

    const panResult = await fetchBestPanDetails(user)
    if (panResult.name) {
      chosenName = panResult.name
    } else if (isMeaningfulName(user.pan_number)) {
      try {
        digitapResponse = await fetchPanDetailsFromDigitap(user.pan_number)
        chosenName = extractDigitapName(digitapResponse)
      } catch (error) {
        console.error('[PAN_NAME_BACKFILL] Digitap lookup failed', {
          userId: user.id,
          panNumber: maskPan(user.pan_number),
          error: error.message
        })
      }
    }

    if (!chosenName) {
      const crifName = await fetchBestCrifName(user)
      if (crifName) {
        chosenName = crifName
      }
    }

    if (!chosenName) {
      skipped.push({ id: user.id, reason: 'no_verified_name' })
      continue
    }

    if (chosenName !== currentName) {
      await updateUserAndPanDetailsAtomically(user, chosenName, panResult, digitapResponse)
      updated += 1
      if (panResult.name || digitapResponse) fromPan += 1
      else fromCrif += 1
    }
  }

  console.log(JSON.stringify({
    processed,
    updated,
    fromPan,
    fromCrif,
    skippedCount: skipped.length,
    skipped
  }, null, 2))
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error.message || error)
    process.exit(1)
  })
