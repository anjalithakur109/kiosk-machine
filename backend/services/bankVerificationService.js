/**
 * Bank verification service.
 *
 * Purpose:
 * - centralize logging for hybrid bank verification and penny-drop flows
 * - persist audit rows for account verification and penny-drop attempts
 * - provide lightweight user lookup used before penny-drop validation
 *
 * This module keeps route handlers smaller without changing any API contract.
 */

function logBankVerificationEvent(event, context = {}) {
  const ip = context.ip || 'unknown'
  const mobile = String(context.mobile || 'unknown').trim() || 'unknown'
  const account = String(context.accountNumber || 'unknown').trim() || 'unknown'
  const ifsc = String(context.ifscCode || 'unknown').trim().toUpperCase() || 'unknown'
  const reason = context.reason ? ` reason=${context.reason}` : ''
  const httpStatus = context.httpStatus ? ` http=${context.httpStatus}` : ''
  console.log(`[BANK_VERIFICATION] event=${event} mobile=${mobile} account=${account} ifsc=${ifsc} ip=${ip}${httpStatus}${reason}`)
}

function logBankVerificationDetails(label, details = {}) {
  console.log(`[BANK_VERIFICATION_DETAILS] ${label}`)
  console.dir(details, { depth: null, colors: false })
}

async function insertBankVerificationLog(req, details = {}, { db, getClientIp }) {
  try {
    await db.execute(
      `INSERT INTO bank_verification_logs
       (mobile_number, beneficiary_name, account_last4, ifsc_code, request_payload, response_payload, verification_status, reason, provider_reference_id, ip_address, user_agent)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        details.mobileNumber || null,
        details.beneficiaryName || null,
        details.accountLast4 || null,
        details.ifscCode || null,
        JSON.stringify(details.requestPayload || {}),
        JSON.stringify(details.responsePayload || {}),
        details.verificationStatus || null,
        details.reason || null,
        details.providerReferenceId || null,
        getClientIp(req),
        String(req?.headers?.['user-agent'] || '').slice(0, 500)
      ]
    )
  } catch (error) {
    console.error('Bank Verification Log Error:', error.message)
  }
}

async function insertPennyDropLog(req, details = {}, { db, getClientIp }) {
  try {
    await db.execute(
      `INSERT INTO penny_drop_logs
       (user_id, mobile_number, pan_number, account_number, ifsc_code, beneficiary_name, email, user_validation_status, penny_drop_status, failure_stage, reason, provider_reference_id, provider_active, provider_reason, provider_name_match, provider_mobile_match, provider_name_match_score, provider_bank_response, provider_bank_rrn, provider_bene_name, provider_bene_mobile, provider_bene_ifsc, provider_ifsc_status, provider_ifsc_bank_name, provider_audit_nature, provider_audit_value, provider_audit_timestamp, request_payload, response_payload, ip_address, user_agent)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        details.userId || null,
        details.mobileNumber || null,
        details.panNumber || null,
        details.accountNumber || null,
        details.ifscCode || null,
        details.beneficiaryName || null,
        details.email || null,
        details.userValidationStatus || null,
        details.pennyDropStatus || null,
        details.failureStage || null,
        details.reason || null,
        details.providerReferenceId || null,
        details.providerActive || null,
        details.providerReason || null,
        details.providerNameMatch || null,
        details.providerMobileMatch || null,
        Number.isFinite(Number(details.providerNameMatchScore)) ? Number(details.providerNameMatchScore) : null,
        details.providerBankResponse || null,
        details.providerBankRrn || null,
        details.providerBeneName || null,
        details.providerBeneMobile || null,
        details.providerBeneIfsc || null,
        details.providerIfscStatus || null,
        details.providerIfscBankName || null,
        details.providerAuditNature || null,
        details.providerAuditValue || null,
        details.providerAuditTimestamp || null,
        JSON.stringify(details.requestPayload || {}),
        JSON.stringify(details.responsePayload || {}),
        getClientIp(req),
        String(req?.headers?.['user-agent'] || '').slice(0, 500)
      ]
    )
  } catch (error) {
    console.error('Penny Drop Log Error:', error.message)
  }
}

async function getUserByMobile(mobile, { db }) {
  const normalizedMobile = String(mobile || '').trim()
  if (!normalizedMobile) return null
  try {
    const rows = await db.query(
      `SELECT id, full_name, mobile_number, pan_number, email
       FROM users
       WHERE mobile_number = ?
       LIMIT 1`,
      [normalizedMobile]
    )
    return rows[0] || null
  } catch (error) {
    console.error('User Lookup Error:', error.message)
    return null
  }
}

module.exports = {
  logBankVerificationEvent,
  logBankVerificationDetails,
  insertBankVerificationLog,
  insertPennyDropLog,
  getUserByMobile
}
