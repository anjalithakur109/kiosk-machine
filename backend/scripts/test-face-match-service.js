// Face-match service checks with fake dependencies. Run: node scripts/test-face-match-service.js
const assert = require('node:assert/strict')
const { createFaceMatchService } = require('../services/faceMatchService')

function makeFakes({ aadhaarRows = [], faceLogs = [], loans = [], users = [], similarity = 95, rekognitionError = null } = {}) {
  const inserted = []
  const executed = []
  const db = {
    async query(sql, params = []) {
      const text = String(sql)
      if (text.includes('FROM e_aadhaar_verifications')) {
        const last4 = text.includes('aadhaar_last4') ? String(params[params.length - 1]) : null
        return aadhaarRows
          .filter((row) => (row.aadhaar_jpeg_url || row.photo_url))
          .filter((row) => !last4 || String(row.aadhaar_last4) === last4)
          .sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at))
          .slice(0, 1)
      }
      if (text.includes('FROM face_match_logs') && text.includes('aadhaar_request_id = ?')) {
        return faceLogs.filter((row) => row.aadhaar_request_id === params[0] && String(row.mobile_number).slice(-10) === String(params[1]).slice(-10))
      }
      if (text.includes('FROM face_match_logs')) return faceLogs.filter((row) => row.selfie_image_url).map((row) => ({ selfie_image_url: row.selfie_image_url }))
      if (text.includes('FROM loan_journeys')) return loans.filter((row) => row.kyc_review_status === 'PENDING' && String(row.kyc_review_reason || '').includes('FACE_MATCH_NOT_CONFIRMED'))
      if (text.includes('FROM users')) return users.filter((row) => row.id === params[0]).map((row) => ({ profile_pic_url: row.profile_pic_url }))
      throw new Error('unexpected query: ' + text.slice(0, 60))
    },
    async execute(sql, params = []) { executed.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params }); return { affectedRows: 1 } }
  }
  const service = createFaceMatchService({
    db,
    s3Enabled: false,
    findLatestEAadhaarVerification: async ({ requestId, userId, mobile }) => {
      const byReq = aadhaarRows.find((row) => requestId && row.request_id === requestId)
      if (byReq) return byReq
      return aadhaarRows.filter((row) => (userId && row.user_id === userId) || (mobile && row.mobile_number === mobile)).sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at))[0] || null
    },
    insertFaceMatchLog: async (fields) => { inserted.push(fields); return { insertId: inserted.length } },
    loadImageBufferFromStoredUrl: async (url) => Buffer.from('img:' + url),
    resolveInternalImageUrlParts: (url) => {
      const text = String(url || '')
      const match = text.match(/[?&]key=([^&]+)/)
      if (match) return { type: 's3', key: decodeURIComponent(match[1]) }
      if (text.includes('/api/uploads/')) return { type: 'local', relativePath: text.split('/api/uploads/')[1] }
      return null
    },
    sanitizeUploadPathSegment: (value, fallback) => String(value || fallback).replace(/[^0-9a-zA-Z_-]/g, ''),
    normalizeMobileForComparison: (value) => String(value || '').replace(/\D/g, '').slice(-10),
    callAwsRekognitionCompareFaces: async () => { if (rekognitionError) throw rekognitionError; return { FaceMatches: similarity > 0 ? [{ Similarity: similarity }] : [], UnmatchedFaces: [] } },
    promoteSelfieToPermanentStorage: async ({ selfieUrl }) => ({ finalUrl: selfieUrl.replace(/temp(%2F|\/)/, 'selfies$1'), promoted: true }),
    similarityThreshold: 50,
    autoClearThreshold: 80,
    logger: { info() {}, warn() {}, error() {} }
  })
  return { service, inserted, executed }
}

const mobile = '9330210816'
const selfie = `/api/view-image?key=${encodeURIComponent('temp/9330210816/1.png')}`
const rowsWithOldPhoto = [
  { id: 1, request_id: 'REQ-OLD', user_id: 7, mobile_number: mobile, aadhaar_last4: '1234', photo_url: 'https://persist.example/photo-old', updated_at: '2026-10-16T09:00:00Z' },
  { id: 2, request_id: 'REQ-NEW', user_id: 7, mobile_number: mobile, aadhaar_last4: '1234', photo_url: null, aadhaar_jpeg_url: null, updated_at: '2026-10-17T06:00:00Z' }
]

;(async () => {
  // 1. photo-aware Aadhaar lookup: newest row has no photo, older row of the same Aadhaar does
  {
    const { service } = makeFakes({ aadhaarRows: rowsWithOldPhoto })
    const { row, anchor } = await service.findAadhaarRowWithPhoto({ requestId: 'REQ-NEW', userId: 7, mobile })
    assert.equal(anchor.request_id, 'REQ-NEW'); assert.equal(row.request_id, 'REQ-OLD', 'falls back to the older row that carries the photo')
  }
  // a different Aadhaar's photo is never borrowed
  {
    const { service } = makeFakes({ aadhaarRows: [rowsWithOldPhoto[1], { ...rowsWithOldPhoto[0], aadhaar_last4: '9999' }] })
    const { row } = await service.findAadhaarRowWithPhoto({ requestId: 'REQ-NEW', userId: 7, mobile })
    assert.equal(row.request_id, 'REQ-NEW', 'no photo row of the same Aadhaar → anchor row stays (image missing)')
  }
  // 2. comparison outcomes, every one logged
  {
    const { service, inserted } = makeFakes({ aadhaarRows: rowsWithOldPhoto, similarity: 97 })
    const result = await service.compareSelfieWithAadhaar({ userId: 7, mobile, aadhaarRequestId: 'REQ-NEW', selfieUrl: selfie, source: 'test' })
    assert.equal(result.status, 'MATCHED'); assert.equal(result.autoClear, true); assert.equal(result.aadhaarRequestId, 'REQ-OLD')
    assert.equal(inserted.length, 1); assert.equal(inserted[0].matchStatus, 'MATCHED'); assert.equal(inserted[0].requestPayload.source, 'test')
    assert.match(result.selfieUrl, /selfies(%2F|\/)/, 'matched selfie is promoted')
  }
  {
    const { service, inserted } = makeFakes({ aadhaarRows: rowsWithOldPhoto, similarity: 62 })
    const result = await service.compareSelfieWithAadhaar({ userId: 7, mobile, aadhaarRequestId: 'REQ-NEW', selfieUrl: selfie, source: 'test' })
    assert.equal(result.status, 'MATCHED'); assert.equal(result.autoClear, false, 'above threshold but under the auto-clear bar')
    assert.equal(inserted[0].matchStatus, 'MATCHED')
  }
  {
    const { service, inserted } = makeFakes({ aadhaarRows: rowsWithOldPhoto, similarity: 0 })
    const result = await service.compareSelfieWithAadhaar({ userId: 7, mobile, aadhaarRequestId: 'REQ-NEW', selfieUrl: selfie, source: 'test' })
    assert.equal(result.status, 'MISMATCH'); assert.equal(inserted[0].matchStatus, 'MISMATCH')
  }
  {
    const { service, inserted } = makeFakes({ aadhaarRows: [rowsWithOldPhoto[1]] })
    const result = await service.compareSelfieWithAadhaar({ userId: 7, mobile, aadhaarRequestId: 'REQ-NEW', selfieUrl: selfie, source: 'test' })
    assert.equal(result.status, 'AADHAAR_IMAGE_MISSING'); assert.equal(inserted[0].matchStatus, 'AADHAAR_IMAGE_MISSING')
  }
  {
    const { service, inserted } = makeFakes({ aadhaarRows: rowsWithOldPhoto, rekognitionError: Object.assign(new Error('Request has invalid parameters'), { statusCode: 400 }) })
    const result = await service.compareSelfieWithAadhaar({ userId: 7, mobile, aadhaarRequestId: 'REQ-NEW', selfieUrl: selfie, source: 'test' })
    assert.equal(result.status, 'ERROR'); assert.equal(inserted[0].matchStatus, 'ERROR')
  }
  {
    const { service, inserted } = makeFakes({ aadhaarRows: rowsWithOldPhoto })
    const foreign = await service.compareSelfieWithAadhaar({ userId: 7, mobile, aadhaarRequestId: 'REQ-NEW', selfieUrl: 'https://evil.example/x.png', source: 'test' })
    assert.equal(foreign.status, 'NOT_RUN'); assert.equal(inserted[0].matchStatus, 'NOT_RUN', 'an external URL is refused and logged')
    const other = await service.compareSelfieWithAadhaar({ userId: 7, mobile, aadhaarRequestId: 'REQ-NEW', selfieUrl: `/api/view-image?key=${encodeURIComponent('temp/9999999999/1.png')}`, source: 'test' })
    assert.equal(other.status, 'NOT_RUN', "another customer's temp selfie is refused")
  }
  // 3. loan initiation: reuse a recent match, otherwise compare now and derive the hold reason
  {
    const { service, inserted } = makeFakes({ aadhaarRows: rowsWithOldPhoto, faceLogs: [{ aadhaar_request_id: 'REQ-NEW', mobile_number: mobile, match_status: 'MATCHED', similarity_score: 99, selfie_image_url: selfie }] })
    const result = await service.ensureFaceMatchForLoan({ userId: 7, mobile, aadhaarRequestId: 'REQ-NEW', selfieUrl: selfie })
    assert.equal(result.reused, true); assert.equal(result.holdReason, null); assert.equal(inserted.length, 0, 'no second comparison when one already matched')
  }
  {
    const { service, inserted } = makeFakes({ aadhaarRows: rowsWithOldPhoto, similarity: 91 })
    const result = await service.ensureFaceMatchForLoan({ userId: 7, mobile, aadhaarRequestId: 'REQ-NEW', selfieUrl: selfie })
    assert.equal(result.reused, false); assert.equal(result.holdReason, null); assert.equal(inserted[0].matchStatus, 'MATCHED', 'server ran the comparison itself')
  }
  {
    const { service } = makeFakes({ aadhaarRows: rowsWithOldPhoto, similarity: 0 })
    const result = await service.ensureFaceMatchForLoan({ userId: 7, mobile, aadhaarRequestId: 'REQ-NEW', selfieUrl: selfie })
    assert.equal(result.holdReason, 'FACE_MISMATCH')
  }
  {
    const { service } = makeFakes({ aadhaarRows: rowsWithOldPhoto })
    const result = await service.ensureFaceMatchForLoan({ userId: 7, mobile, aadhaarRequestId: 'REQ-NEW', selfieUrl: '' })
    assert.equal(result.holdReason, 'FACE_MATCH_NOT_CONFIRMED', 'no selfie → still held, never silently cleared')
  }
  // 4. retry job over held loans
  const heldLoan = { loan_id: 'FC1', user_id: 7, mobile_number: mobile, email: '', aadhaar_request_id: 'REQ-NEW', kyc_review_status: 'PENDING', kyc_review_reason: 'FACE_MATCH_NOT_CONFIRMED' }
  {
    const { service, executed } = makeFakes({ aadhaarRows: rowsWithOldPhoto, loans: [heldLoan], users: [{ id: 7, profile_pic_url: selfie }], similarity: 93 })
    const summary = await service.retryHeldLoans()
    assert.equal(summary.cleared.length, 1); assert.equal(summary.cleared[0].loanId, 'FC1')
    const clear = executed.find((item) => item.sql.includes("kyc_review_status = 'CLEARED'"))
    assert.ok(clear, 'hold cleared'); assert.equal(clear.params[0], 'FACE_MATCH_AUTO_CLEARED'); assert.equal(clear.params[1], 'auto-face-match')
    assert.ok(clear.sql.includes("AND kyc_review_status = 'PENDING'"), 'only a still-pending hold is cleared')
    assert.ok(executed.some((item) => item.sql.includes('face_match_score')), 'score written to the journey')
  }
  {
    const { service, executed } = makeFakes({ aadhaarRows: rowsWithOldPhoto, loans: [{ ...heldLoan, kyc_review_reason: 'FACE_MATCH_NOT_CONFIRMED,DOB_NOT_AVAILABLE' }], users: [{ id: 7, profile_pic_url: selfie }], similarity: 93 })
    const summary = await service.retryHeldLoans()
    assert.equal(summary.cleared.length, 0); assert.equal(summary.stillPending.length, 1); assert.deepEqual(summary.stillPending[0].remaining, ['DOB_NOT_AVAILABLE'])
    assert.ok(!executed.some((item) => item.sql.includes("kyc_review_status = 'CLEARED'")), 'another open reason keeps the hold')
  }
  {
    const { service, executed } = makeFakes({ aadhaarRows: rowsWithOldPhoto, loans: [heldLoan], users: [{ id: 7, profile_pic_url: selfie }], similarity: 70 })
    const summary = await service.retryHeldLoans()
    assert.equal(summary.cleared.length, 0); assert.equal(summary.stillPending[0].belowAutoClear, true, 'a weak match stays with the reviewer')
    assert.ok(!executed.some((item) => item.sql.includes("'CLEARED'")))
  }
  {
    const { service, executed } = makeFakes({ aadhaarRows: rowsWithOldPhoto, loans: [heldLoan], users: [{ id: 7, profile_pic_url: selfie }], similarity: 0 })
    const summary = await service.retryHeldLoans()
    assert.equal(summary.mismatched.length, 1)
    const relabel = executed.find((item) => item.sql.includes('kyc_review_reason = ?') && !item.sql.includes('CLEARED'))
    assert.equal(relabel.params[0], 'FACE_MISMATCH', 'a real mismatch is relabelled for the reviewer, still pending')
  }
  {
    const { service, executed } = makeFakes({ aadhaarRows: rowsWithOldPhoto, loans: [heldLoan], users: [{ id: 7, profile_pic_url: '' }], similarity: 93 })
    const summary = await service.retryHeldLoans()
    assert.equal(summary.noSelfie.length, 1); assert.equal(executed.length, 0, 'nothing to compare → nothing changes')
  }
  {
    const { service, executed } = makeFakes({ aadhaarRows: rowsWithOldPhoto, loans: [heldLoan], users: [{ id: 7, profile_pic_url: selfie }], similarity: 93 })
    const summary = await service.retryHeldLoans({ dryRun: true })
    assert.equal(summary.cleared[0].dryRun, true); assert.equal(executed.length, 0, 'dry run writes nothing')
  }
  console.log('face match service: all checks passed')
})().catch((error) => { console.error(error); process.exit(1) })
