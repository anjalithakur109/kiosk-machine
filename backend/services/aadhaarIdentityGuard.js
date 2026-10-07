/**
 * Blocks an e-Aadhaar that does not belong to the applicant's PAN, or that is already used by
 * another account.
 *
 * 1. PAN mismatch: the PAN API returns the PAN-linked Aadhaar masked either as "XXXXXXXX1234"
 *    (last 4 digits real) or "12XXXXXXXX34" (only the last 2 real). Those trailing digits must
 *    match the e-Aadhaar's last 4.
 * 2. Reuse: an e-Aadhaar with the same last 4, DOB and name already verified on a different
 *    mobile number that also has a loan or a different PAN is the same Aadhaar backing a second
 *    account. Abandoned attempts on another mobile (no PAN, no loan) don't count, so a genuine
 *    customer isn't locked out by a stray DigiLocker session.
 */

const { namesMatch } = require('./identityNameMatch')

const AADHAAR_PAN_MISMATCH = 'AADHAAR_PAN_MISMATCH'
const AADHAAR_ALREADY_USED = 'AADHAAR_ALREADY_USED'

const MESSAGES = {
  [AADHAAR_PAN_MISMATCH]: 'This Aadhaar is not linked to your PAN. Please verify using the Aadhaar linked with your PAN.',
  [AADHAAR_ALREADY_USED]: 'This Aadhaar is already registered with another account. Please contact support.'
}

const lastTenDigits = (value) => String(value || '').replace(/\D/g, '').slice(-10)

// Real digits at the end of the PAN API's masked Aadhaar, capped at 4. Empty when unusable.
const panAadhaarTail = (maskedAadhaar) => {
  const tail = (String(maskedAadhaar || '').match(/(\d+)$/) || [])[1] || ''
  return tail.length >= 2 ? tail.slice(-4) : ''
}

const panAadhaarMatches = (maskedAadhaar, aadhaarLast4) => {
  const tail = panAadhaarTail(maskedAadhaar)
  const last4 = String(aadhaarLast4 || '').replace(/\D/g, '')
  if (!tail || last4.length !== 4) return true
  return last4.endsWith(tail)
}

async function checkAadhaarIdentity(db, { userId, mobile, aadhaarLast4, aadhaarName, aadhaarDob }) {
  const last4 = String(aadhaarLast4 || '').replace(/\D/g, '')
  const mobile10 = lastTenDigits(mobile)
  if (last4.length !== 4) return { ok: true }

  const numericUserId = Number(userId)
  const hasUserId = Number.isFinite(numericUserId) && numericUserId > 0
  let panRow = null
  if (mobile10 || hasUserId) {
    const panRows = await db.query(
      `SELECT pan, aadhaar_number
       FROM pan_details
       WHERE mobile_number = ? OR (? IS NOT NULL AND user_id = ?)
       ORDER BY verified_at DESC, id DESC
       LIMIT 1`,
      [mobile10, hasUserId ? numericUserId : null, hasUserId ? numericUserId : null]
    )
    panRow = panRows[0] || null
    if (panRow && !panAadhaarMatches(panRow.aadhaar_number, last4)) {
      return {
        ok: false,
        code: AADHAAR_PAN_MISMATCH,
        message: MESSAGES[AADHAAR_PAN_MISMATCH],
        detail: { pan: panRow.pan, panAadhaar: panRow.aadhaar_number, aadhaarLast4: last4 }
      }
    }
  }

  const dob = String(aadhaarDob || '').trim()
  if (dob && mobile10 && aadhaarName) {
    const sameAadhaarRows = await db.query(
      `SELECT mobile_number, name
       FROM e_aadhaar_verifications
       WHERE aadhaar_last4 = ? AND dob = ?`,
      [last4, dob]
    )
    const otherMobiles = [...new Set(sameAadhaarRows
      .filter((row) => namesMatch(row.name, aadhaarName))
      .map((row) => lastTenDigits(row.mobile_number))
      .filter((rowMobile) => rowMobile && rowMobile !== mobile10))]
    let other = null
    for (const otherMobile of otherMobiles) {
      const [loanRows, otherPanRows] = await Promise.all([
        db.query('SELECT 1 FROM loan_journeys WHERE mobile_number = ? LIMIT 1', [otherMobile]),
        db.query('SELECT pan FROM pan_details WHERE mobile_number = ? ORDER BY id DESC LIMIT 1', [otherMobile])
      ])
      const otherPan = String(otherPanRows[0]?.pan || '').toUpperCase()
      const ownPan = String(panRow?.pan || '').toUpperCase()
      if (loanRows.length || (otherPan && otherPan !== ownPan)) {
        other = { mobile_number: otherMobile }
        break
      }
    }
    if (other) {
      return {
        ok: false,
        code: AADHAAR_ALREADY_USED,
        message: MESSAGES[AADHAAR_ALREADY_USED],
        detail: { otherMobile: lastTenDigits(other.mobile_number), aadhaarLast4: last4 }
      }
    }
  }

  return { ok: true }
}

module.exports = {
  AADHAAR_PAN_MISMATCH,
  AADHAAR_ALREADY_USED,
  panAadhaarTail,
  panAadhaarMatches,
  checkAadhaarIdentity
}
