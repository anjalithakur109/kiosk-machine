/**
 * Digilocker and e-Aadhaar routes.
 *
 * Purpose:
 * - create Digilocker authorization URLs
 * - check Digilocker authorization progress
 * - fetch and store e-Aadhaar details after authorization
 */

const { checkAadhaarIdentity } = require('../services/aadhaarIdentityGuard')

function registerDigilockerRoutes(app, deps) {
  const {
    db,
    fetchEAadhaarFromSignzy,
    parseEAadhaarResult,
    hasMeaningfulEAadhaarData,
    upsertEAadhaarVerification,
    findLatestDigilockerSession,
    mapEAadhaarRowToResponse,
    isDigilockerAuthorizationPendingError,
    createDigilockerUrlViaSignzy,
    saveDigilockerSession,
    buildSmsProviderConfig,
    dispatchSms,
    isSmsSuccess,
    buildDigilockerSmsMessage,
    verifyUserAccessToken,
    extractBearerToken
  } = deps

  const authenticateDigilockerRequest = (req, res) => {
    const accessToken = extractBearerToken?.(req.headers.authorization)
    if (!accessToken) {
      res.status(401).json({ success: false, message: 'Missing bearer token' })
      return null
    }

    const tokenVerification = verifyUserAccessToken?.(accessToken)
    if (!tokenVerification?.valid) {
      res.status(401).json({
        success: false,
        message: tokenVerification?.message || 'Invalid bearer token',
        code: tokenVerification?.code || 'TOKEN_INVALID'
      })
      return null
    }

    const tokenMobile = String(tokenVerification?.payload?.mobile || '').trim()
    const requestedMobile = String(req.body?.mobile || req.body?.mobileNumber || '').trim()
    if (requestedMobile && tokenMobile && requestedMobile !== tokenMobile) {
      res.status(403).json({
        success: false,
        message: 'Access token mobile does not match request mobile',
        code: 'TOKEN_MOBILE_MISMATCH'
      })
      return null
    }

    return {
      tokenMobile
    }
  }

  // A requestId only ever exists in e_aadhaar_verifications because *we* generated it via
  // /api/digilocker/create-url and saveDigilockerSession stored it — Signzy/DigiLocker's own
  // callback correlates back to us with that same opaque id. That match is what distinguishes a
  // genuine DigiLocker callback from an arbitrary POST, standing in for a bearer token which an
  // external callback (not our own frontend) can never carry.
  const findDigilockerSessionByRequestId = async (requestId) => {
    if (!requestId) return null
    const rows = await db.query(
      `SELECT request_id, user_id, mobile_number, email
       FROM e_aadhaar_verifications
       WHERE request_id = ?
       LIMIT 1`,
      [requestId]
    )
    return rows[0] || null
  }

  // A requestId is only usable by the customer whose session created it: its stored mobile must
  // match the bearer token's mobile, so one customer's verified Aadhaar can't be read or reused by another.
  const normalizeMobile = (value) => String(value || '').replace(/\D/g, '').slice(-10)
  const sessionBelongsToCaller = (sessionRow, auth) => {
    const tokenMobile = normalizeMobile(auth?.tokenMobile)
    return Boolean(tokenMobile && sessionRow && normalizeMobile(sessionRow.mobile_number) === tokenMobile)
  }
  const rejectForeignSession = (res) => res.status(403).json({
    success: false,
    message: 'This Digilocker session does not belong to the logged-in customer',
    code: 'DIGILOCKER_SESSION_MISMATCH'
  })

  // Stored e-Aadhaar stays on record for audit; the customer just can't proceed with it.
  const rejectIfAadhaarIdentityMismatch = async (res, { userId, mobile, aadhaar }) => {
    const result = await checkAadhaarIdentity(db, {
      userId,
      mobile,
      aadhaarLast4: aadhaar?.aadhaarLast4,
      aadhaarName: aadhaar?.name,
      aadhaarDob: aadhaar?.dob
    })
    if (result.ok) return false
    console.warn('[AADHAAR_IDENTITY_GUARD] Blocked e-Aadhaar', { mobile: normalizeMobile(mobile), code: result.code, ...result.detail })
    res.status(409).json({ success: false, authorized: false, code: result.code, message: result.message })
    return true
  }

  const buildCloseOnlyHtml = () => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Closing Verification</title>
  <style>
    html, body {
      margin: 0;
      width: 100%;
      height: 100%;
      background: #ffffff;
      color: #0f172a;
      font-family: Arial, sans-serif;
    }
    body {
      display: grid;
      place-items: center;
      text-align: center;
    }
    .msg {
      padding: 24px;
      font-size: 16px;
      line-height: 1.6;
    }
  </style>
</head>
<body>
  <div class="msg">Closing Aadhaar verification...</div>
  <script>
    (function () {
      try {
        if (window.opener && !window.opener.closed) {
          window.opener.postMessage({ type: 'DIGILOCKER_CLOSE' }, window.location.origin);
        }
      } catch (_error) {}

      setTimeout(function () {
        try {
          window.open('', '_self');
          window.close();
        } catch (_error) {}
      }, 0);
    })();
  </script>
</body>
</html>`

  app.all('/api/digilocker/close-window', (_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
    res.setHeader('Pragma', 'no-cache')
    res.setHeader('Expires', '0')
    return res.status(200).send(buildCloseOnlyHtml())
  })

  app.all('/api/digilocker/eaadhaar', async (req, res) => {
    const requestId = String(
      req.body?.requestId ||
      req.body?.requestID ||
      req.body?.state ||
      req.query?.requestId ||
      req.query?.requestID ||
      req.query?.state ||
      ''
    ).trim()

    // Two legitimate callers hit this route: our own frontend (carries the customer's bearer
    // token) and DigiLocker/Signzy's own callback after consent, which can never carry our
    // session token since it isn't our frontend making the call. When there's no bearer token,
    // a requestId that matches a session *we* created (via /create-url) stands in for it.
    const accessToken = extractBearerToken?.(req.headers.authorization)
    let auth = null
    let sessionRow = null
    if (accessToken) {
      auth = authenticateDigilockerRequest(req, res)
      if (!auth) return
      if (requestId) {
        sessionRow = await findDigilockerSessionByRequestId(requestId)
        if (!sessionRow) {
          return res.status(404).json({ success: false, message: 'Unknown Digilocker requestId' })
        }
        if (!sessionBelongsToCaller(sessionRow, auth)) return rejectForeignSession(res)
      }
    } else if (requestId) {
      sessionRow = await findDigilockerSessionByRequestId(requestId)
      if (!sessionRow) {
        return res.status(401).json({ success: false, message: 'Unknown or unauthorized Digilocker requestId' })
      }
    } else {
      return res.status(401).json({ success: false, message: 'Missing bearer token or requestId' })
    }

    // Identity always comes from the stored session (or the token when looking one up), never from
    // the request: the unauthenticated callback path must not be able to rebind a session to another user.
    const email = String(req.body?.email || req.query?.email || '').trim().toLowerCase() || sessionRow?.email || ''
    // Declared here (not inside the try block) so the catch block below can still reference it —
    // it previously referenced a try-scoped `const resolvedRequestId`, which would have thrown a
    // ReferenceError on every "authorization still pending" response instead of returning it cleanly.
    let resolvedRequestId = requestId || null

    try {
      if (!sessionRow && !requestId) {
        sessionRow = await findLatestDigilockerSession({ mobile: auth?.tokenMobile || '' })
        if (sessionRow && !sessionBelongsToCaller(sessionRow, auth)) return rejectForeignSession(res)
      }
      resolvedRequestId = resolvedRequestId || sessionRow?.request_id || null
      if (!resolvedRequestId) {
        return res.status(400).json({ success: false, message: 'Digilocker requestId is required' })
      }

      const payload = await fetchEAadhaarFromSignzy(resolvedRequestId)
      const parsed = parseEAadhaarResult(payload || {})

      await upsertEAadhaarVerification({
        requestId: resolvedRequestId,
        userId: sessionRow?.user_id || null,
        mobile: sessionRow?.mobile_number || auth?.tokenMobile || '',
        email: sessionRow?.email || email || '',
        parsed,
        payload
      })

      if (await rejectIfAadhaarIdentityMismatch(res, {
        userId: sessionRow?.user_id || null,
        mobile: sessionRow?.mobile_number || auth?.tokenMobile || '',
        aadhaar: parsed
      })) return undefined

      return res.json({
        success: true,
        message: 'e-Aadhaar fetched successfully',
        aadhaar: {
          requestId: resolvedRequestId,
          name: parsed.name,
          maskedUid: parsed.maskedUid,
          aadhaarLast4: parsed.aadhaarLast4,
          dob: parsed.dob,
          gender: parsed.gender,
          address: parsed.address,
          district: parsed.district,
          city: parsed.city,
          state: parsed.state,
          pincode: parsed.pincode,
          country: parsed.country,
          photoUrl: parsed.photoUrl,
          aadhaarPdfUrl: parsed.aadhaarPdfUrl,
          aadhaarJpegUrl: parsed.aadhaarJpegUrl,
          x509SubjectName: parsed.x509SubjectName,
          validAadhaarDsc: parsed.validAadhaarDsc
        }
      })
    } catch (error) {
      console.error('Signzy e-Aadhaar Fetch Error:', error.message)
      if (isDigilockerAuthorizationPendingError(error)) {
        return res.json({
          success: true,
          authorized: false,
          pending: true,
          requestId: resolvedRequestId,
          message: 'Awaiting Digilocker authorization on the customer device.'
        })
      }
      return res.status(error.statusCode || 500).json({
        success: false,
        message: error.message || 'Failed to fetch e-Aadhaar',
        error: error.payload || null
      })
    }
  })

  app.post('/api/digilocker/status', async (req, res) => {
    const auth = authenticateDigilockerRequest(req, res)
    if (!auth) return

    const requestId = String(req.body?.requestId || '').trim()
    const email = String(req.body?.email || '').trim().toLowerCase()

    try {
      let sessionRow = null

      if (requestId) {
        const rows = await db.query(
          `SELECT request_id, user_id, mobile_number, email, name, masked_uid, aadhaar_last4, dob, gender, address, district, city, state, pincode, country,
                  photo_url, aadhaar_pdf_url, aadhaar_jpeg_url, x509_subject_name, valid_aadhaar_dsc, created_at, updated_at
           FROM e_aadhaar_verifications
           WHERE request_id = ?
           LIMIT 1`,
          [requestId]
        )
        sessionRow = rows[0] || null
      } else {
        sessionRow = await findLatestDigilockerSession({ mobile: auth.tokenMobile })
      }

      if (!sessionRow?.request_id) {
        return res.status(404).json({ success: false, message: 'No Digilocker session found for this user' })
      }
      if (!sessionBelongsToCaller(sessionRow, auth)) return rejectForeignSession(res)

      if (sessionRow.aadhaar_last4 && sessionRow.name && String(sessionRow.name).trim().toLowerCase() !== 'customer') {
        if (await rejectIfAadhaarIdentityMismatch(res, {
          userId: sessionRow.user_id,
          mobile: sessionRow.mobile_number,
          aadhaar: mapEAadhaarRowToResponse(sessionRow)
        })) return undefined
        return res.json({
          success: true,
          authorized: true,
          pending: false,
          aadhaar: mapEAadhaarRowToResponse(sessionRow)
        })
      }

      try {
        const payload = await fetchEAadhaarFromSignzy(sessionRow.request_id)
        const parsed = parseEAadhaarResult(payload || {})

        if (hasMeaningfulEAadhaarData(parsed)) {
          await upsertEAadhaarVerification({
            requestId: sessionRow.request_id,
            userId: sessionRow.user_id,
            mobile: sessionRow.mobile_number || '',
            email: sessionRow.email || email || '',
            parsed,
            payload
          })

          if (await rejectIfAadhaarIdentityMismatch(res, {
            userId: sessionRow.user_id,
            mobile: sessionRow.mobile_number,
            aadhaar: parsed
          })) return undefined

          return res.json({
            success: true,
            authorized: true,
            pending: false,
            aadhaar: {
              requestId: sessionRow.request_id,
              ...parsed
            }
          })
        }
      } catch (error) {
        if (isDigilockerAuthorizationPendingError(error)) {
          return res.json({
            success: true,
            authorized: false,
            pending: true,
            requestId: sessionRow.request_id,
            message: 'Awaiting Digilocker authorization on the customer device.'
          })
        }

        return res.status(error.statusCode || 502).json({
          success: false,
          message: error.message || 'Unable to resolve Digilocker authorization status',
          error: error.payload || null
        })
      }

      return res.json({
        success: true,
        authorized: false,
        pending: true,
        requestId: sessionRow.request_id,
        message: 'Digilocker authorization is still pending.'
      })
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: 'Unable to check Digilocker status',
        error: error.message
      })
    }
  })

  app.post('/api/digilocker/create-url', async (req, res) => {
    const auth = authenticateDigilockerRequest(req, res)
    if (!auth) return

    const userId = req.body?.userId ? Number(req.body.userId) : null
    const mobile = String(req.body?.mobile || '').trim() || auth.tokenMobile
    const email = String(req.body?.email || '').trim().toLowerCase()
    const sendSms = String(req.body?.sendSms || 'false').trim().toLowerCase() === 'true'
    const internalId = String(
      req.body?.internalId ||
      [userId || null, mobile || null, email || null].filter(Boolean).join(':')
    ).trim() || undefined

    try {
      const payload = await createDigilockerUrlViaSignzy({ internalId })
      const result = payload?.result || {}
      const url = String(result.url || '').trim() || null
      const requestId = String(result.requestId || '').trim() || null

      if (requestId) {
        await saveDigilockerSession({ requestId, userId, mobile, email, payload })
      }

      let sms = { attempted: false, sent: false, message: '' }
      if (sendSms && mobile && url) {
        sms.attempted = true
        try {
          const smsConfig = buildSmsProviderConfig()
          const smsResponse = await dispatchSms(smsConfig, mobile, buildDigilockerSmsMessage(url))
          sms.sent = isSmsSuccess(smsResponse)
          sms.message = sms.sent ? 'Digilocker link sent to mobile number' : 'SMS provider did not confirm delivery'
        } catch (error) {
          sms.message = error.message || 'Failed to send Digilocker SMS'
        }
      }

      return res.json({
        success: true,
        message: 'Digilocker URL created successfully',
        digilocker: {
          url,
          requestId
        },
        sms
      })
    } catch (error) {
      console.error('Signzy Digilocker Create URL Error:', error.message)
      return res.status(error.statusCode || 500).json({
        success: false,
        message: error.message || 'Failed to create Digilocker URL',
        error: error.payload || null
      })
    }
  })
}

module.exports = {
  registerDigilockerRoutes
}
