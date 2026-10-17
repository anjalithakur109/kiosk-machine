// Selfie-vs-Aadhaar face match as a service, so the comparison runs the same way from the kiosk
// endpoint, from loan initiation (server-side safety net: a client that never calls the endpoint
// can no longer skip it) and from the retry job that clears held loans.
//
// Why this exists: every loan created from a build without the face-match call landed in the KYC
// review queue as "face match never completed", 21 of 22 held loans had no face_match_logs row at
// all, and the e-Aadhaar lookup picked the newest row even when an older row of the same Aadhaar
// carried the photo.

const DAY_HOURS = 24
const FACE_MATCH_HOLD_REASON = 'FACE_MATCH_NOT_CONFIRMED'
const FACE_MISMATCH_REASON = 'FACE_MISMATCH'
const AUTO_CLEARED_REASON = 'FACE_MATCH_AUTO_CLEARED'
const AUTO_REVIEWER = 'auto-face-match'

function hasPhoto(row) {
  return Boolean(String(row?.aadhaar_jpeg_url || row?.photo_url || '').trim())
}

function pickAadhaarImageUrl(row) {
  return String(row?.aadhaar_jpeg_url || row?.photo_url || '').trim()
}

function createFaceMatchService({
  db,
  s3 = null,
  s3Enabled = false,
  s3Bucket = '',
  findLatestEAadhaarVerification,
  insertFaceMatchLog,
  loadImageBufferFromStoredUrl,
  resolveInternalImageUrlParts,
  sanitizeUploadPathSegment,
  normalizeMobileForComparison,
  callAwsRekognitionCompareFaces,
  promoteSelfieToPermanentStorage,
  similarityThreshold = 50,
  autoClearThreshold = 80,
  enabled = true,
  logger = console
} = {}) {
  const normalizeMobile = (value) => String(normalizeMobileForComparison ? normalizeMobileForComparison(value) : value || '').trim()
  const effectiveAutoClearThreshold = Math.max(Number(autoClearThreshold) || 0, Number(similarityThreshold) || 0)

  // The customer's own stored selfie: a temp upload under temp/<mobile>/ or the permanent
  // profile photo. Anything else (external URLs, another customer's key) is refused.
  function isOwnStoredSelfie(selfieUrl, mobile, profilePicUrl = '') {
    const internal = resolveInternalImageUrlParts(selfieUrl)
    const storedPath = internal?.type === 's3' ? internal.key : internal?.relativePath
    if (!storedPath || storedPath.includes('..')) return false
    if (profilePicUrl && String(profilePicUrl).trim() === String(selfieUrl).trim()) return true
    const segments = [...new Set([mobile, normalizeMobile(mobile)].filter(Boolean))]
      .map((value) => sanitizeUploadPathSegment(value, ''))
      .filter(Boolean)
    return segments.some((segment) => storedPath.startsWith(`temp/${segment}/`) || storedPath.startsWith(`selfies/${segment}/`) || storedPath.startsWith(`users/${segment}/`))
  }

  // Newest e-Aadhaar row for this customer that actually carries a photo. A row found by request
  // id anchors the Aadhaar (last 4 digits); an older row of the same Aadhaar may hold the photo
  // the newest one lacks, which is what AADHAAR_IMAGE_MISSING holds were made of.
  async function findAadhaarRowWithPhoto({ requestId = '', userId = null, mobile = '' } = {}) {
    const anchor = await findLatestEAadhaarVerification({ requestId, userId, mobile })
    if (anchor && hasPhoto(anchor)) return { row: anchor, anchor }
    const normalizedMobile = normalizeMobile(mobile || anchor?.mobile_number)
    const last4 = String(anchor?.aadhaar_last4 || '').replace(/\D/g, '')
    const clauses = []
    const params = []
    if (Number.isFinite(Number(userId)) && Number(userId) > 0) { clauses.push('user_id = ?'); params.push(Number(userId)) }
    if (normalizedMobile) { clauses.push("RIGHT(REGEXP_REPLACE(COALESCE(mobile_number, ''), '[^0-9]', ''), 10) = RIGHT(?, 10)"); params.push(normalizedMobile) }
    if (!clauses.length) return { row: anchor, anchor }
    const rows = await db.query(
      `SELECT *
       FROM e_aadhaar_verifications
       WHERE (${clauses.join(' OR ')})
         AND ((aadhaar_jpeg_url IS NOT NULL AND aadhaar_jpeg_url <> '') OR (photo_url IS NOT NULL AND photo_url <> ''))
         ${last4 ? 'AND REGEXP_REPLACE(COALESCE(aadhaar_last4, \'\'), \'[^0-9]\', \'\') = ?' : ''}
       ORDER BY updated_at DESC, created_at DESC
       LIMIT 1`,
      last4 ? params.concat([last4]) : params
    )
    const withPhoto = Array.isArray(rows) && rows.length ? rows[0] : null
    return { row: withPhoto || anchor, anchor }
  }

  async function hasRecentMatch({ aadhaarRequestId = '', mobile = '', withinHours = DAY_HOURS } = {}) {
    const rows = await db.query(
      `SELECT match_status, similarity_score, selfie_image_url, created_at
       FROM face_match_logs
       WHERE aadhaar_request_id = ?
         AND RIGHT(REGEXP_REPLACE(COALESCE(mobile_number, ''), '[^0-9]', ''), 10) = RIGHT(?, 10)
         AND created_at >= (NOW() - INTERVAL ? HOUR)
       ORDER BY id DESC
       LIMIT 20`,
      [String(aadhaarRequestId || ''), normalizeMobile(mobile), Number(withinHours) || DAY_HOURS]
    )
    const statuses = rows.map((row) => String(row.match_status || '').toUpperCase())
    const matchedRow = rows.find((row) => String(row.match_status || '').toUpperCase() === 'MATCHED') || null
    return { statuses, matchedRow, rows }
  }

  // One comparison, always logged. Never throws: every outcome is a status.
  async function compareSelfieWithAadhaar({ userId = null, mobile = '', email = '', aadhaarRequestId = '', selfieUrl = '', source = 'unknown', profilePicUrl = '' } = {}) {
    const requestPayload = { userId: Number.isFinite(Number(userId)) ? Number(userId) : null, mobile: mobile || null, email: email || null, aadhaarRequestId: aadhaarRequestId || null, selfieUrl, source }
    const log = async (fields) => {
      try {
        const result = await insertFaceMatchLog({ userId, mobile, email, aadhaarRequestId, selfieImageUrl: selfieUrl, requestPayload, ...fields })
        return result?.insertId || null
      } catch (error) {
        logger.error('[FACE_MATCH] log insert failed:', error.message)
        return null
      }
    }
    const notRun = async (reason) => {
      logger.warn('[FACE_MATCH] Not run', { mobile: normalizeMobile(mobile) || null, source, reason })
      const logId = await log({ matchStatus: 'NOT_RUN', reason })
      return { status: 'NOT_RUN', matched: false, similarity: null, threshold: similarityThreshold, reason, logId }
    }

    if (!enabled) return notRun('Face match is disabled (FACE_MATCH_ENABLED)')
    if (!mobile) return notRun('Mobile is missing')
    if (!selfieUrl) return notRun('Selfie image URL missing from the request')
    if (!isOwnStoredSelfie(selfieUrl, mobile, profilePicUrl)) return notRun('Selfie URL is not a stored selfie for this mobile')

    try {
      const { row: eAadhaarRow } = await findAadhaarRowWithPhoto({ requestId: aadhaarRequestId, userId, mobile })
      if (!eAadhaarRow || normalizeMobile(eAadhaarRow.mobile_number) !== normalizeMobile(mobile)) {
        const logId = await log({ matchStatus: 'AADHAAR_NOT_FOUND', reason: 'Aadhaar verification record not found' })
        return { status: 'AADHAAR_NOT_FOUND', matched: false, similarity: null, threshold: similarityThreshold, reason: 'Aadhaar verification record not found', logId }
      }
      const aadhaarImageUrl = pickAadhaarImageUrl(eAadhaarRow)
      const resolvedRequestId = eAadhaarRow.request_id || aadhaarRequestId
      if (!aadhaarImageUrl) {
        const logId = await log({ matchStatus: 'AADHAAR_IMAGE_MISSING', reason: 'Aadhaar image URL is missing', aadhaarRequestId: resolvedRequestId })
        return { status: 'AADHAAR_IMAGE_MISSING', matched: false, similarity: null, threshold: similarityThreshold, reason: 'Aadhaar image URL is missing', eAadhaarRow, logId }
      }

      const [selfieBytes, aadhaarBytes] = await Promise.all([
        loadImageBufferFromStoredUrl(selfieUrl),
        loadImageBufferFromStoredUrl(aadhaarImageUrl)
      ])
      const responsePayload = await callAwsRekognitionCompareFaces({ sourceBytes: selfieBytes, targetBytes: aadhaarBytes, similarityThreshold })
      const bestMatch = Array.isArray(responsePayload?.FaceMatches) && responsePayload.FaceMatches.length ? responsePayload.FaceMatches[0] : null
      const similarity = bestMatch?.Similarity != null ? Number(bestMatch.Similarity) : 0
      const matched = similarity >= similarityThreshold

      const promotion = matched && promoteSelfieToPermanentStorage
        ? await promoteSelfieToPermanentStorage({ selfieUrl, mobile: mobile || eAadhaarRow.mobile_number || '', userId })
        : { finalUrl: selfieUrl, promoted: false }
      const finalSelfieUrl = promotion?.finalUrl || selfieUrl
      const logId = await log({
        aadhaarRequestId: resolvedRequestId,
        aadhaarImageUrl,
        selfieImageUrl: finalSelfieUrl,
        similarityScore: similarity,
        thresholdScore: similarityThreshold,
        matchStatus: matched ? 'MATCHED' : 'MISMATCH',
        reason: matched ? 'Face matched successfully' : 'Similarity below threshold',
        responsePayload
      })
      logger.info('[FACE_MATCH] Compared', { mobile: normalizeMobile(mobile), source, matched, similarity: Math.round(similarity) })
      return {
        status: matched ? 'MATCHED' : 'MISMATCH',
        matched,
        similarity,
        threshold: similarityThreshold,
        autoClear: matched && similarity >= effectiveAutoClearThreshold,
        reason: matched ? 'Face matched successfully' : 'Similarity below threshold',
        eAadhaarRow,
        aadhaarRequestId: resolvedRequestId,
        aadhaarImageUrl,
        selfieUrl: finalSelfieUrl,
        promotedSelfieUrl: promotion?.promoted ? finalSelfieUrl : null,
        logId
      }
    } catch (error) {
      logger.error('[FACE_MATCH] Error:', error.message, error.payload || null)
      const logId = await log({ matchStatus: 'ERROR', reason: error.message, responsePayload: error.payload || { message: error.message } })
      return { status: 'ERROR', matched: false, similarity: null, threshold: similarityThreshold, reason: error.message, statusCode: Number(error.statusCode || 500), logId }
    }
  }

  // Loan initiation: reuse a confirmed match from the last 24 hours, otherwise compare now with
  // the selfie the client sent. Returns the hold reason the loan should carry, if any.
  async function ensureFaceMatchForLoan({ userId = null, mobile = '', email = '', aadhaarRequestId = '', selfieUrl = '', profilePicUrl = '' } = {}) {
    const recent = await hasRecentMatch({ aadhaarRequestId, mobile })
    if (recent.matchedRow) {
      return { status: 'MATCHED', matched: true, similarity: Number(recent.matchedRow.similarity_score) || null, reused: true, holdReason: null, selfieUrl: recent.matchedRow.selfie_image_url || selfieUrl }
    }
    const result = selfieUrl
      ? await compareSelfieWithAadhaar({ userId, mobile, email, aadhaarRequestId, selfieUrl, source: 'loan-initiate', profilePicUrl })
      : { status: 'NOT_RUN', matched: false, similarity: null, reason: 'No selfie URL on the loan initiation request' }
    const statuses = recent.statuses.concat([result.status])
    const holdReason = result.matched ? null : (statuses.includes('MISMATCH') ? FACE_MISMATCH_REASON : FACE_MATCH_HOLD_REASON)
    return { ...result, reused: false, holdReason }
  }

  // Selfie candidates for a held loan, newest first: the permanent profile photo, the selfie on
  // the newest face-match row, then the newest temp upload in S3 under temp/<mobile>/.
  async function findSelfieCandidates({ userId = null, mobile = '' } = {}) {
    const candidates = []
    const seen = new Set()
    const push = (url) => { const value = String(url || '').trim(); if (value && !seen.has(value)) { seen.add(value); candidates.push(value) } }
    if (Number.isFinite(Number(userId)) && Number(userId) > 0) {
      const rows = await db.query('SELECT profile_pic_url FROM users WHERE id = ? LIMIT 1', [Number(userId)])
      push(rows?.[0]?.profile_pic_url)
    }
    const logRows = await db.query(
      `SELECT selfie_image_url FROM face_match_logs
       WHERE RIGHT(REGEXP_REPLACE(COALESCE(mobile_number, ''), '[^0-9]', ''), 10) = RIGHT(?, 10)
         AND selfie_image_url IS NOT NULL AND selfie_image_url <> ''
       ORDER BY id DESC LIMIT 3`,
      [normalizeMobile(mobile)]
    )
    for (const row of logRows || []) push(row.selfie_image_url)
    if (s3Enabled && s3 && s3Bucket) {
      try {
        const { ListObjectsV2Command } = require('@aws-sdk/client-s3')
        const segments = [...new Set([mobile, normalizeMobile(mobile)].filter(Boolean))].map((value) => sanitizeUploadPathSegment(value, '')).filter(Boolean)
        for (const segment of segments) {
          const listed = await s3.send(new ListObjectsV2Command({ Bucket: s3Bucket, Prefix: `temp/${segment}/`, MaxKeys: 50 }))
          const objects = (listed?.Contents || []).filter((item) => item?.Key && /\.(png|jpe?g|webp)$/i.test(item.Key)).sort((a, b) => new Date(b.LastModified) - new Date(a.LastModified))
          for (const item of objects.slice(0, 2)) push(`/api/view-image?key=${encodeURIComponent(item.Key)}`)
        }
      } catch (error) {
        logger.warn('[FACE_MATCH] temp selfie listing failed:', error.message)
      }
    }
    return candidates
  }

  async function markLoanFaceMatch({ loanId, similarity = null, matched = false } = {}) {
    if (!loanId) return
    await db.execute(
      `UPDATE loan_journeys SET face_match_score = ?, face_verified_at = ${matched ? 'NOW()' : 'face_verified_at'} WHERE loan_id = ?`,
      [similarity, loanId]
    )
  }

  // Loans held only because the face match never completed: compare again with whatever selfie
  // exists; a confirmed match clears the hold, a real mismatch is relabelled for the reviewer,
  // everything else stays as it is.
  async function retryHeldLoans({ limit = 50, dryRun = false } = {}) {
    const loans = await db.query(
      `SELECT lj.loan_id, lj.user_id, lj.mobile_number, lj.email, lj.aadhaar_request_id, lj.kyc_review_reason, lj.created_at, u.profile_pic_url
       FROM loan_journeys lj
       LEFT JOIN users u ON u.id = lj.user_id
       WHERE lj.kyc_review_status = 'PENDING'
         AND lj.kyc_review_reason LIKE '%${FACE_MATCH_HOLD_REASON}%'
       ORDER BY lj.id DESC
       LIMIT ?`,
      [Number(limit) || 50]
    )
    const summary = { scanned: loans.length, cleared: [], mismatched: [], noSelfie: [], noAadhaarImage: [], errors: [], stillPending: [] }
    for (const loan of loans) {
      const reasons = String(loan.kyc_review_reason || '').split(',').map((item) => item.trim()).filter(Boolean)
      const otherReasons = reasons.filter((item) => item !== FACE_MATCH_HOLD_REASON)
      const candidates = await findSelfieCandidates({ userId: loan.user_id, mobile: loan.mobile_number })
      if (!candidates.length) { summary.noSelfie.push(loan.loan_id); continue }
      let outcome = null
      for (const selfieUrl of candidates) {
        outcome = await compareSelfieWithAadhaar({ userId: loan.user_id, mobile: loan.mobile_number, email: loan.email || '', aadhaarRequestId: loan.aadhaar_request_id || '', selfieUrl, source: 'kyc-retry', profilePicUrl: loan.profile_pic_url || '' })
        if (outcome.status === 'MATCHED' || outcome.status === 'MISMATCH' || outcome.status === 'AADHAAR_IMAGE_MISSING' || outcome.status === 'AADHAAR_NOT_FOUND') break
      }
      if (!outcome) { summary.noSelfie.push(loan.loan_id); continue }
      if (outcome.status === 'MATCHED' && outcome.autoClear) {
        if (!dryRun) {
          await markLoanFaceMatch({ loanId: loan.loan_id, similarity: outcome.similarity, matched: true })
          if (otherReasons.length) {
            await db.execute(`UPDATE loan_journeys SET kyc_review_reason = ? WHERE loan_id = ? AND kyc_review_status = 'PENDING'`, [otherReasons.join(','), loan.loan_id])
            summary.stillPending.push({ loanId: loan.loan_id, remaining: otherReasons })
          } else {
            await db.execute(
              `UPDATE loan_journeys
               SET kyc_review_status = 'CLEARED', kyc_review_reason = ?, kyc_reviewed_by = ?, kyc_reviewed_at = NOW()
               WHERE loan_id = ? AND kyc_review_status = 'PENDING'`,
              [AUTO_CLEARED_REASON, AUTO_REVIEWER, loan.loan_id]
            )
            summary.cleared.push({ loanId: loan.loan_id, similarity: Math.round(outcome.similarity) })
          }
        } else {
          summary.cleared.push({ loanId: loan.loan_id, similarity: Math.round(outcome.similarity), dryRun: true })
        }
      } else if (outcome.status === 'MATCHED') {
        // Matched, but under the auto-clear bar: leave it to the reviewer with the score visible.
        if (!dryRun) await markLoanFaceMatch({ loanId: loan.loan_id, similarity: outcome.similarity, matched: true })
        summary.stillPending.push({ loanId: loan.loan_id, similarity: Math.round(outcome.similarity), belowAutoClear: true })
      } else if (outcome.status === 'MISMATCH') {
        if (!dryRun) {
          await markLoanFaceMatch({ loanId: loan.loan_id, similarity: outcome.similarity, matched: false })
          await db.execute(`UPDATE loan_journeys SET kyc_review_reason = ? WHERE loan_id = ? AND kyc_review_status = 'PENDING'`, [[FACE_MISMATCH_REASON].concat(otherReasons).join(','), loan.loan_id])
        }
        summary.mismatched.push({ loanId: loan.loan_id, similarity: Math.round(outcome.similarity) })
      } else if (outcome.status === 'AADHAAR_IMAGE_MISSING' || outcome.status === 'AADHAAR_NOT_FOUND') {
        summary.noAadhaarImage.push(loan.loan_id)
      } else {
        summary.errors.push({ loanId: loan.loan_id, status: outcome.status, reason: outcome.reason })
      }
    }
    logger.info('[FACE_MATCH] Retry pass', { scanned: summary.scanned, cleared: summary.cleared.length, mismatched: summary.mismatched.length, noSelfie: summary.noSelfie.length, noAadhaarImage: summary.noAadhaarImage.length, errors: summary.errors.length, dryRun })
    return summary
  }

  let retryTimer = null
  let retryRunning = false
  function startRetryScheduler({ intervalMs = 10 * 60 * 1000, initialDelayMs = 45 * 1000 } = {}) {
    if (retryTimer) return retryTimer
    const tick = async () => {
      if (retryRunning) return
      retryRunning = true
      try { await retryHeldLoans() } catch (error) { logger.error('[FACE_MATCH] Retry pass failed:', error.message) } finally { retryRunning = false }
    }
    setTimeout(tick, initialDelayMs).unref()
    retryTimer = setInterval(tick, intervalMs)
    retryTimer.unref()
    logger.info(`[FACE_MATCH] Retry scheduler on: every ${Math.round(intervalMs / 60000)} min, auto-clear at similarity >= ${effectiveAutoClearThreshold}`)
    return retryTimer
  }

  return {
    FACE_MATCH_HOLD_REASON,
    FACE_MISMATCH_REASON,
    AUTO_CLEARED_REASON,
    autoClearThreshold: effectiveAutoClearThreshold,
    similarityThreshold,
    isOwnStoredSelfie,
    findAadhaarRowWithPhoto,
    hasRecentMatch,
    compareSelfieWithAadhaar,
    ensureFaceMatchForLoan,
    findSelfieCandidates,
    markLoanFaceMatch,
    retryHeldLoans,
    startRetryScheduler
  }
}

module.exports = { createFaceMatchService, FACE_MATCH_HOLD_REASON, FACE_MISMATCH_REASON, AUTO_CLEARED_REASON, AUTO_REVIEWER }
