/**
 * Digilocker and e-Aadhaar routes.
 *
 * Purpose:
 * - create Digilocker authorization URLs
 * - check Digilocker authorization progress
 * - fetch and store e-Aadhaar details after authorization
 */

function registerDigilockerRoutes(app, deps) {
  const {
    db,
    fetchEAadhaarFromSignzy,
    parseEAadhaarResult,
    upsertEAadhaarVerification,
    findLatestDigilockerSession,
    mapEAadhaarRowToResponse,
    isDigilockerAuthorizationPendingError,
    createDigilockerUrlViaSignzy,
    saveDigilockerSession,
    buildSmsProviderConfig,
    dispatchSms,
    isSmsSuccess,
    buildDigilockerSmsMessage
  } = deps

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
    const userId = req.body?.userId ? Number(req.body.userId) : (req.query?.userId ? Number(req.query.userId) : null)
    const mobile = String(req.body?.mobile || req.body?.mobileNumber || req.query?.mobile || req.query?.mobileNumber || '').trim()
    const email = String(req.body?.email || req.query?.email || '').trim().toLowerCase()

    try {
      let sessionRow = null
      if (!requestId) {
        sessionRow = await findLatestDigilockerSession({ userId, mobile, email })
      }

      const resolvedRequestId = requestId || sessionRow?.request_id || null
      if (!resolvedRequestId) {
        return res.status(400).json({ success: false, message: 'Digilocker requestId is required' })
      }

      const payload = await fetchEAadhaarFromSignzy(resolvedRequestId)
      const parsed = parseEAadhaarResult(payload?.result || {})

      await upsertEAadhaarVerification({
        requestId: resolvedRequestId,
        userId: Number.isFinite(userId) ? userId : (sessionRow?.user_id || null),
        mobile: mobile || sessionRow?.mobile_number || '',
        email: email || sessionRow?.email || '',
        parsed,
        payload
      })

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
      return res.status(error.statusCode || 500).json({
        success: false,
        message: error.message || 'Failed to fetch e-Aadhaar',
        error: error.payload || null
      })
    }
  })

  app.post('/api/digilocker/status', async (req, res) => {
    const requestId = String(req.body?.requestId || '').trim()
    const userId = req.body?.userId ? Number(req.body.userId) : null
    const mobile = String(req.body?.mobile || '').trim()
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
        sessionRow = await findLatestDigilockerSession({ userId, mobile, email })
      }

      if (!sessionRow?.request_id) {
        return res.status(404).json({ success: false, message: 'No Digilocker session found for this user' })
      }

      if (sessionRow.aadhaar_last4) {
        return res.json({
          success: true,
          authorized: true,
          pending: false,
          aadhaar: mapEAadhaarRowToResponse(sessionRow)
        })
      }

      try {
        const payload = await fetchEAadhaarFromSignzy(sessionRow.request_id)
        const parsed = parseEAadhaarResult(payload?.result || {})

        if (parsed.aadhaarLast4) {
          await upsertEAadhaarVerification({
            requestId: sessionRow.request_id,
            userId: Number.isFinite(userId) ? userId : sessionRow.user_id,
            mobile: mobile || sessionRow.mobile_number || '',
            email: email || sessionRow.email || '',
            parsed,
            payload
          })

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
    const userId = req.body?.userId ? Number(req.body.userId) : null
    const mobile = String(req.body?.mobile || '').trim()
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
