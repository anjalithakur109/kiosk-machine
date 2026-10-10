/**
 * Media and face-match routes.
 *
 * Purpose:
 * - proxy stored images
 * - upload selfies and documents
 * - compare selfie images against stored Aadhaar images
 */

function resolvePublicBaseUrl(req) {
  const configuredBaseUrl = String(
    process.env.PUBLIC_BASE_URL
    || process.env.APP_BASE_URL
    || process.env.BACKEND_BASE_URL
    || ''
  ).trim()
  if (configuredBaseUrl) {
    return configuredBaseUrl.replace(/\/+$/, '')
  }

  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim()
  const protocol = forwardedProto || req.protocol || 'http'
  const host = String(req.headers['x-forwarded-host'] || req.get('host') || '').split(',')[0].trim()
  if (!host) return ''
  return `${protocol}://${host}`
}

function registerMediaRoutes(app, deps) {
  const {
    path,
    s3Enabled,
    s3,
    upload,
    uploadDir,
    buildStoredFileUrl,
    db,
    FACE_MATCH_ENABLED,
    FACE_MATCH_SIMILARITY_THRESHOLD,
    findLatestEAadhaarVerification,
    insertFaceMatchLog,
    loadImageBufferFromStoredUrl,
    resolveInternalImageUrlParts,
    sanitizeUploadPathSegment,
    normalizeMobileForComparison,
    callAwsRekognitionCompareFaces,
    promoteSelfieToPermanentStorage
  } = deps

  app.get('/api/view-image', async (req, res) => {
    if (!s3Enabled || !s3) {
      return res.status(503).send('S3 is not configured')
    }
    const { key } = req.query
    if (!key) return res.status(400).send('Key is required')

    try {
      const { GetObjectCommand } = require('@aws-sdk/client-s3')
      const command = new GetObjectCommand({
        Bucket: process.env.AWS_S3_BUCKET,
        Key: key
      })
      const response = await s3.send(command)
      res.setHeader('Content-Type', response.ContentType || 'image/png')
      response.Body.pipe(res)
    } catch (err) {
      console.error('S3 Proxy Error:', err.message)
      res.status(404).send('Image not found')
    }
  })

  app.get(/^\/api\/uploads\/(.+)$/, (req, res) => {
    const requestedPath = decodeURIComponent(req.params[0] || '').replace(/^\/+/, '')
    if (!requestedPath) return res.status(400).send('Filename is required')
    const fullPath = path.resolve(uploadDir, requestedPath)
    const safeRoot = path.resolve(uploadDir)
    if (!fullPath.startsWith(safeRoot)) {
      return res.status(400).send('Invalid file path')
    }
    res.sendFile(fullPath, (err) => {
      if (err) {
        console.error('Local Upload Read Error:', err.message)
        if (!res.headersSent) res.status(404).send('File not found')
      }
    })
  })

  // Only a selfie this customer just uploaded via /api/upload-temp-selfie (stored under temp/<mobile>/)
  // may be compared. Arbitrary URLs would let a caller submit the Aadhaar photo itself as the "selfie"
  // and would make the server fetch any address it is given.
  const isOwnTempSelfie = (selfieUrl, mobile) => {
    const internal = resolveInternalImageUrlParts(selfieUrl)
    const storedPath = internal?.type === 's3' ? internal.key : internal?.relativePath
    if (!storedPath || storedPath.includes('..')) return false
    const mobileSegments = [...new Set([mobile, normalizeMobileForComparison(mobile)].filter(Boolean))]
      .map((value) => sanitizeUploadPathSegment(value, ''))
      .filter(Boolean)
    return mobileSegments.some((segment) => storedPath.startsWith(`temp/${segment}/`))
  }

  app.post('/api/face-match/selfie-vs-aadhaar', async (req, res) => {
    // Identity comes from the bearer token (enforced by the auth middleware), not the request body.
    const mobile = String(req.userAccessToken?.mobile || '').trim()
    const userId = req.body?.userId ? Number(req.body.userId) : null
    const email = String(req.body?.email || '').trim().toLowerCase()
    const aadhaarRequestId = String(req.body?.aadhaarRequestId || '').trim()
    const selfieUrl = String(req.body?.selfieUrl || '').trim()

    const requestPayload = {
      userId: Number.isFinite(userId) ? userId : null,
      mobile: mobile || null,
      email: email || null,
      aadhaarRequestId: aadhaarRequestId || null,
      selfieUrl
    }
    // A comparison that never starts still leaves a NOT_RUN row with the reason. Without it the
    // reviewer only saw "face match never completed" and the server log had nothing either.
    const recordNotRun = async (reason) => {
      console.warn('[FACE_MATCH] Not run', { mobile: normalizeMobileForComparison(mobile) || null, reason, selfieUrl: selfieUrl || null })
      try {
        await insertFaceMatchLog({
          userId,
          mobile,
          email,
          aadhaarRequestId,
          selfieImageUrl: selfieUrl,
          matchStatus: 'NOT_RUN',
          reason,
          requestPayload
        })
      } catch (logError) {
        console.error('Face Match Log Error:', logError.message)
      }
    }

    if (!FACE_MATCH_ENABLED) {
      await recordNotRun('Face match is disabled (FACE_MATCH_ENABLED)')
      return res.status(503).json({ success: false, matched: false, message: 'Face match is disabled' })
    }
    if (!mobile) {
      console.warn('[FACE_MATCH] Not run', { reason: 'No mobile on the access token' })
      return res.status(401).json({ success: false, matched: false, message: 'Login required' })
    }
    if (!selfieUrl) {
      await recordNotRun('Selfie image URL missing from the request')
      return res.status(400).json({ success: false, matched: false, message: 'Selfie image URL is required' })
    }
    if (!isOwnTempSelfie(selfieUrl, mobile)) {
      await recordNotRun('Selfie URL is not a temp upload for this mobile')
      return res.status(400).json({ success: false, matched: false, message: 'Please capture a fresh selfie and try again.' })
    }

    try {
      const candidateAadhaarRow = await findLatestEAadhaarVerification({ requestId: aadhaarRequestId, mobile })
      const eAadhaarRow = candidateAadhaarRow
        && normalizeMobileForComparison(candidateAadhaarRow.mobile_number) === normalizeMobileForComparison(mobile)
        ? candidateAadhaarRow
        : null
      if (!eAadhaarRow) {
        await insertFaceMatchLog({
          userId,
          mobile,
          email,
          aadhaarRequestId,
          selfieImageUrl: selfieUrl,
          matchStatus: 'AADHAAR_NOT_FOUND',
          reason: 'Aadhaar verification record not found',
          requestPayload
        })
        return res.status(404).json({ success: false, matched: false, message: 'Aadhaar image not found. Please complete Aadhaar verification again.' })
      }

      const aadhaarImageUrl = String(eAadhaarRow.aadhaar_jpeg_url || eAadhaarRow.photo_url || '').trim()
      if (!aadhaarImageUrl) {
        await insertFaceMatchLog({
          userId,
          mobile,
          email,
          aadhaarRequestId: eAadhaarRow.request_id || aadhaarRequestId,
          selfieImageUrl: selfieUrl,
          matchStatus: 'AADHAAR_IMAGE_MISSING',
          reason: 'Aadhaar image URL is missing',
          requestPayload
        })
        return res.status(404).json({ success: false, matched: false, message: 'Aadhaar image is not available for face match.' })
      }

      const [selfieBytes, aadhaarBytes] = await Promise.all([
        loadImageBufferFromStoredUrl(selfieUrl),
        loadImageBufferFromStoredUrl(aadhaarImageUrl)
      ])
      const responsePayload = await callAwsRekognitionCompareFaces({
        sourceBytes: selfieBytes,
        targetBytes: aadhaarBytes,
        similarityThreshold: FACE_MATCH_SIMILARITY_THRESHOLD
      })
      const bestMatch = Array.isArray(responsePayload?.FaceMatches) && responsePayload.FaceMatches.length
        ? responsePayload.FaceMatches[0]
        : null
      const similarity = bestMatch?.Similarity != null ? Number(bestMatch.Similarity) : 0
      const matched = similarity >= FACE_MATCH_SIMILARITY_THRESHOLD
      const message = matched
        ? 'Face match successful'
        : 'Selfie does not match the Aadhaar photo. Please capture a clear selfie of the same person.'

      const promotionResult = matched
        ? await promoteSelfieToPermanentStorage({
            selfieUrl,
            mobile: mobile || eAadhaarRow.mobile_number || '',
            userId
          })
        : { finalUrl: selfieUrl, promoted: false }

      const insertResult = await insertFaceMatchLog({
        userId,
        mobile,
        email,
        aadhaarRequestId: eAadhaarRow.request_id || aadhaarRequestId,
        aadhaarImageUrl,
        selfieImageUrl: promotionResult.finalUrl || selfieUrl,
        similarityScore: similarity,
        thresholdScore: FACE_MATCH_SIMILARITY_THRESHOLD,
        matchStatus: matched ? 'MATCHED' : 'MISMATCH',
        reason: matched ? 'Face matched successfully' : 'Similarity below threshold',
        requestPayload,
        responsePayload
      })

      return res.status(matched ? 200 : 422).json({
        success: matched,
        matched,
        similarity,
        threshold: FACE_MATCH_SIMILARITY_THRESHOLD,
        faceMatchLogId: insertResult?.insertId || null,
        aadhaarRequestId: eAadhaarRow.request_id || aadhaarRequestId || null,
        aadhaarImageUrl,
        selfieUrl: promotionResult.finalUrl || selfieUrl,
        promotedSelfieUrl: promotionResult.promoted ? promotionResult.finalUrl : null,
        message
      })
    } catch (error) {
      console.error('Face Match Error:', error.message, error.payload || null)
      try {
        await insertFaceMatchLog({
          userId,
          mobile,
          email,
          aadhaarRequestId,
          selfieImageUrl: selfieUrl,
          matchStatus: 'ERROR',
          reason: error.message,
          requestPayload,
          responsePayload: error.payload || { message: error.message }
        })
      } catch (logError) {
        console.error('Face Match Log Error:', logError.message)
      }
      const statusCode = Number(error.statusCode || 500)
      const clientStatus = statusCode >= 400 && statusCode < 500 ? 422 : 500
      return res.status(clientStatus).json({
        success: false,
        matched: false,
        message: `Face match failed: ${error.message}`,
        error: error.payload || null
      })
    }
  })

  // ---------------------------------------------------------------------------------------------
  // Customer salary-slip upload: the fallback offered when AA salary detection fails.
  //
  // Parsing, the tamper check, the admin review queue and the BRE re-run all live in kiosk-backend
  // behind its public, token-gated endpoint (POST /api/public/statement-upload/:token). This route
  // only authenticates the customer (bearer token), finds or mints their upload token in the shared
  // client_upload_tokens table, and forwards the PDF. ADMIN_API_BASE_URL (e.g. https://admin.example)
  // must point at kiosk-backend; without it the feature reports itself as unavailable.
  // ---------------------------------------------------------------------------------------------
  const multer = require('multer')
  const crypto = require('crypto')
  const salarySlipMemoryUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } })
  const ADMIN_API_BASE_URL = String(process.env.ADMIN_API_BASE_URL || '').trim().replace(/\/+$/, '')
  const SALARY_SLIP_UPLOAD_TIMEOUT_MS = Math.max(30000, Number(process.env.SALARY_SLIP_UPLOAD_TIMEOUT_MS || 120000) || 120000)

  const resolveCustomerFromAccessToken = async (req) => {
    const mobile = String(req.userAccessToken?.mobile || '').trim()
    if (!mobile) return null
    const rows = await db.query(
      'SELECT id, mobile_number, full_name FROM users WHERE mobile_number = ? ORDER BY id DESC LIMIT 1',
      [mobile]
    )
    return rows?.[0] || null
  }

  // Same alphabet and length kiosk-backend uses, so its /^[A-Za-z0-9]{8,20}$/ check accepts it.
  const generateUploadToken = () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
    const bytes = crypto.randomBytes(12)
    let token = ''
    for (let i = 0; i < bytes.length; i += 1) token += alphabet[bytes[i] % alphabet.length]
    return token
  }

  const getOrCreateUploadToken = async (userId) => {
    const existing = await db.query(
      'SELECT token FROM client_upload_tokens WHERE user_id = ? ORDER BY id DESC LIMIT 1',
      [userId]
    )
    if (existing?.[0]?.token) return existing[0].token
    const token = generateUploadToken()
    await db.execute('INSERT INTO client_upload_tokens (user_id, token) VALUES (?, ?)', [userId, token])
    return token
  }

  const mapSalarySlipRowToStatus = (row) => {
    if (!row) return { status: 'NONE' }
    const reviewStatus = String(row.review_status || '').trim().toUpperCase()
    const salaryAmount = row.salary_amount != null ? Number(row.salary_amount) : null
    let status = 'RECEIVED'
    if (reviewStatus === 'MANUAL_REVIEW') status = 'UNDER_REVIEW'
    else if (reviewStatus === 'REJECTED') status = 'REJECTED'
    else if (salaryAmount > 0) status = 'VERIFIED'
    else if (String(row.extraction_status || '').toUpperCase() === 'FAILED') status = 'FAILED'
    return {
      status,
      salaryAmount: status === 'VERIFIED' ? salaryAmount : null,
      uploadedAt: row.created_at || null,
      reviewedAt: row.reviewed_at || null
    }
  }

  app.get('/api/salary-slip/status', async (req, res) => {
    try {
      const customer = await resolveCustomerFromAccessToken(req)
      if (!customer) return res.status(404).json({ success: false, message: 'User not found' })
      let rows = []
      try {
        rows = await db.query(
          `SELECT id, review_status, salary_amount, extraction_status, created_at, reviewed_at
           FROM manual_salary_verifications
           WHERE user_id = ?
           ORDER BY created_at DESC, id DESC
           LIMIT 1`,
          [customer.id]
        )
      } catch (_error) {
        // Table is created by kiosk-backend; treat "not there yet" as "nothing uploaded".
        rows = []
      }
      return res.json({
        success: true,
        upload: mapSalarySlipRowToStatus(rows?.[0] || null),
        uploadsEnabled: Boolean(ADMIN_API_BASE_URL)
      })
    } catch (error) {
      console.error('Salary Slip Status Error:', error.message)
      return res.status(500).json({ success: false, message: error.message })
    }
  })

  app.post('/api/salary-slip/upload', salarySlipMemoryUpload.single('file'), async (req, res) => {
    try {
      if (!ADMIN_API_BASE_URL) {
        return res.status(503).json({ success: false, message: 'Salary slip upload is not available right now.' })
      }
      const customer = await resolveCustomerFromAccessToken(req)
      if (!customer) return res.status(404).json({ success: false, message: 'User not found' })
      if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' })
      const isPdf = req.file.mimetype === 'application/pdf' || /\.pdf$/i.test(req.file.originalname || '')
      if (!isPdf) return res.status(400).json({ success: false, message: 'Only PDF salary slips are supported.' })

      let token
      try {
        token = await getOrCreateUploadToken(customer.id)
      } catch (error) {
        console.error('Salary Slip Token Error:', error.message)
        return res.status(503).json({ success: false, message: 'Salary slip upload is not available right now.' })
      }

      const form = new FormData()
      form.append('file', new Blob([req.file.buffer], { type: 'application/pdf' }), req.file.originalname || 'salary-slip.pdf')
      const password = String(req.body?.password || '').trim()
      if (password) form.append('password', password)

      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), SALARY_SLIP_UPLOAD_TIMEOUT_MS)
      let upstream
      try {
        upstream = await fetch(`${ADMIN_API_BASE_URL}/api/public/statement-upload/${encodeURIComponent(token)}`, {
          method: 'POST',
          body: form,
          signal: controller.signal
        })
      } finally {
        clearTimeout(timeoutId)
      }
      const body = await upstream.json().catch(() => ({}))

      if (body?.success) {
        return res.json({
          success: true,
          underReview: Boolean(body.underReview),
          reviewStatus: body.reviewStatus || (body.underReview ? 'MANUAL_REVIEW' : 'AUTO_ACCEPTED'),
          salaryAmount: body.salaryAmount != null && Number(body.salaryAmount) > 0 ? Number(body.salaryAmount) : null,
          message: body.message || null
        })
      }
      return res.status(upstream.ok ? 200 : (upstream.status || 502)).json({
        success: false,
        needsPassword: Boolean(body?.needsPassword),
        wrongPassword: Boolean(body?.wrongPassword),
        message: body?.message || body?.error || 'Could not process this salary slip.'
      })
    } catch (error) {
      const timedOut = error?.name === 'AbortError'
      console.error('Salary Slip Upload Error:', error.message)
      return res.status(timedOut ? 504 : 500).json({
        success: false,
        message: timedOut ? 'The salary slip took too long to process. Please try again.' : error.message
      })
    }
  })

  app.post('/api/upload-temp-selfie', upload.single('document'), async (req, res) => {
    const userId = req.body?.userId ? Number(req.body.userId) : null
    try {
      if (!req.file) throw new Error('No file uploaded')
      const baseUrl = resolvePublicBaseUrl(req)
      const filePath = buildStoredFileUrl(req.file, baseUrl)

      res.status(201).json({
        success: true,
        message: s3Enabled ? 'Selfie stored successfully' : 'Selfie stored in temporary local storage',
        url: filePath,
        storage: s3Enabled ? 's3-temp' : 'local-temp',
        userId: Number.isFinite(userId) ? userId : null
      })
    } catch (error) {
      console.error('Temporary Selfie Upload Error:', error.message)
      res.status(500).json({ success: false, error: error.message })
    }
  })

  app.post('/api/upload-document', upload.single('document'), async (req, res) => {
    const { applicationId, documentType, userId } = req.body
    try {
      if (!req.file) throw new Error('No file uploaded')

      const baseUrl = resolvePublicBaseUrl(req)
      const filePath = buildStoredFileUrl(req.file, baseUrl)

      let documentId = null
      if (applicationId && applicationId !== 'null') {
        const sql = `INSERT INTO documents (application_id, document_type, file_path) VALUES (?, ?, ?)`
        const result = await db.execute(sql, [applicationId, documentType, filePath])
        documentId = result.insertId
      }

      let profilePicUpdated = false
      if (documentType === 'LIVE_PHOTO' && userId) {
        const existingUser = await db.query('SELECT profile_pic_url FROM users WHERE id = ? LIMIT 1', [userId])
        const hasProfilePic = Boolean(existingUser?.[0]?.profile_pic_url)
        if (!hasProfilePic) {
          await db.execute('UPDATE users SET profile_pic_url = ? WHERE id = ?', [filePath, userId])
          profilePicUpdated = true
        }
      }

      res.status(201).json({
        success: true,
        message: documentType === 'LIVE_PHOTO'
          ? (profilePicUpdated ? 'Profile picture updated' : 'Selfie uploaded')
          : (s3Enabled ? 'Document uploaded to cloud' : 'Document uploaded to local storage'),
        documentId,
        url: filePath,
        profilePicUpdated
      })
    } catch (error) {
      console.error('Upload Error:', error.message)
      res.status(500).json({ success: false, error: error.message })
    }
  })
}

module.exports = {
  registerMediaRoutes
}
