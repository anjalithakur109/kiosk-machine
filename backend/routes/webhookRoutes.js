/**
 * Webhook routes.
 *
 * Purpose:
 * - receive provider callbacks that update voucher and catalog state
 * - keep webhook verification and persistence behavior unchanged
 * - move transport-level route wiring out of `server.js`
 */

function registerWebhookRoutes(app, deps) {
  const {
    createRequestTrackingId,
    normalizeVoucherOrderStatus,
    getVoucherOrderByHubbleOrderId,
    verifyAndLogHubbleWebhook,
    fetchHubbleOrderByReference,
    syncVoucherOrderFromHubble,
    updateVoucherOrderState,
    upsertHubbleBrandUpdate,
    insertHubbleWalletAlert,
    getMoneyoneWebhookVerification,
    normalizeMoneyoneEventPayload,
    logWebhookAttempt,
    insertMoneyoneWebhookLog,
    findMoneyoneSessionForWebhook,
    insertMoneyoneConsentLog,
    updateMoneyoneSessionById,
    upsertMoneyoneSession,
    getGeneralWebhookVerification,
    getCamsWebhookVerification,
    normalizeCamsWebhookPayload,
    isRequestFromAllowedIp,
    parseIpAllowlist,
    isLikelyCamsWebhookPayload,
    CAMS_GENERAL_INGEST_IP_ALLOWLIST,
    WEBHOOK_SECRET,
    insertGeneralWebhookLog,
    insertCamsWebhookEventLog,
    insertAccountAggregatorLog,
    syncMoneyoneSessionFromCamsWebhook,
    ingestCamsPushData,
    ingestCamsProcessedData,
    reprocessGeneralWebhookLogIntoCamsProcessedData,
    reprocessAllGeneralWebhookLogsIntoCamsProcessedData,
    logAaEvent,
    recomputeOfferDecisionFromAaWebhook,
    buildAdminSalaryAnalysis
  } = deps

  const runWebhookBackgroundTask = (taskName, task) => {
    Promise.resolve()
      .then(task)
      .catch((error) => {
        console.error(`${taskName} background task failed:`, error.message)
      })
  }

  app.post('/api/webhooks/hubble/order-status', async (req, res) => {
    const orderId = String(req.body?.id || '').trim()
    const status = normalizeVoucherOrderStatus(req.body?.status)
    if (!orderId) {
      return res.status(400).json({ success: false, message: 'order id is required' })
    }

    try {
      const voucherOrder = await getVoucherOrderByHubbleOrderId(orderId)
      const verification = await verifyAndLogHubbleWebhook(req, {
        eventType: 'ORDER_REACHED_TERMINAL_STATE',
        hubbleOrderId: orderId,
        referenceId: voucherOrder?.reference_id || null,
        status
      })
      if (!verification.ok) {
        return res.status(verification.httpStatus).json({ success: false, message: verification.message })
      }
      if (!voucherOrder) {
        return res.status(404).json({ success: false, message: 'Voucher order not found' })
      }

      if (status === 'SUCCESS') {
        const { payload, requestId } = await fetchHubbleOrderByReference(voucherOrder.reference_id)
        await syncVoucherOrderFromHubble({
          voucherOrder,
          payload,
          requestId,
          productTitle: voucherOrder.product_title
        })
      } else {
        await updateVoucherOrderState(voucherOrder.reference_id, {
          hubbleOrderId: orderId,
          requestId: createRequestTrackingId('hubble_webhook'),
          productTitle: voucherOrder.product_title,
          status,
          vouchers: [],
          responsePayload: req.body || {},
          nextPollAt: null,
          lastPolledAt: new Date(),
          pollAttemptCount: Number(voucherOrder.poll_attempt_count || 0)
        })
      }

      return res.json({ success: true, message: 'Webhook processed' })
    } catch (error) {
      return res.status(error.statusCode || 500).json({
        success: false,
        message: 'Failed to process Hubble webhook',
        error: error.message
      })
    }
  })

  app.post('/api/webhooks/hubble/brand-updated', async (req, res) => {
    const productId = String(req.body?.id || '').trim()
    const status = String(req.body?.status || '').trim() || 'RECEIVED'
    if (!productId) {
      return res.status(400).json({ success: false, message: 'product id is required' })
    }

    try {
      const verification = await verifyAndLogHubbleWebhook(req, {
        eventType: 'BRAND_UPDATED',
        referenceId: productId,
        status
      })
      if (!verification.ok) {
        return res.status(verification.httpStatus).json({ success: false, message: verification.message })
      }

      await upsertHubbleBrandUpdate(req.body || {})
      return res.json({ success: true, message: 'Brand update webhook processed' })
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: 'Failed to process Hubble brand update webhook',
        error: error.message
      })
    }
  })

  app.post('/api/webhooks/hubble/wallet-low-balance', async (req, res) => {
    const balance = req.body?.balance
    const threshold = req.body?.threshold

    try {
      const verification = await verifyAndLogHubbleWebhook(req, {
        eventType: 'WALLET_LOW_BALANCE',
        status: 'RECEIVED'
      })
      if (!verification.ok) {
        return res.status(verification.httpStatus).json({ success: false, message: verification.message })
      }

      await insertHubbleWalletAlert(req.body || {})
      return res.json({
        success: true,
        message: 'Wallet low balance webhook processed',
        balance: balance == null ? null : Number(balance),
        threshold: threshold == null ? null : Number(threshold)
      })
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: 'Failed to process Hubble wallet low balance webhook',
        error: error.message
      })
    }
  })

  const handleMoneyoneWebhook = async (req, res) => {
    const signature = String(req.headers['x-webhook-signature'] || '').trim()
    const rawBody = typeof req.rawBody === 'string' && req.rawBody.trim()
      ? req.rawBody
      : JSON.stringify(req.body || {})
    const verification = getMoneyoneWebhookVerification(rawBody, signature)
    const normalized = normalizeMoneyoneEventPayload(req.body || {})

    logWebhookAttempt(req, {
      provider: 'moneyone',
      endpoint: req.originalUrl || req.url,
      outcome: 'RECEIVED',
      verified: verification.verified,
      reason: verification.reason,
      identifiers: {
        consentHandle: normalized.consentHandle || null,
        consentId: normalized.consentId || null,
        sessionId: normalized.sessionId || null,
        eventType: normalized.eventType || null,
        eventStatus: normalized.eventStatus || null
      }
    })

    if (!verification.verified) {
      await insertMoneyoneWebhookLog(req, {
        ...normalized,
        signature,
        verified: false,
        payload: req.body || {}
      })
      return res.status(401).json({
        success: false,
        message: verification.reason === 'missing_signature' ? 'Missing webhook signature' : 'Invalid webhook signature'
      })
    }

    const responsePayload = {
      success: true,
      message: 'Webhook received successfully',
      verified: true,
      eventStatus: normalized.eventStatus || null,
      signatureRequired: verification.signatureRequired
    }

    res.json(responsePayload)

    Promise.resolve()
      .then(async () => {
        const existingSession = await findMoneyoneSessionForWebhook({
          consentId: normalized.consentId,
          consentHandle: normalized.consentHandle,
          sessionId: normalized.sessionId,
          clienttxnid: normalized.clientTxnId,
          mobileNumber: normalized.vua && String(normalized.vua).includes('@')
            ? String(normalized.vua).split('@')[0].trim()
            : null
        })

        await insertMoneyoneWebhookLog(req, {
          ...normalized,
          signature,
          verified: verification.verified,
          payload: req.body || {}
        })

        if (normalized.consentHandle || normalized.consentId) {
          await insertMoneyoneConsentLog(req, {
            consentHandle: normalized.consentHandle,
            consentId: normalized.consentId,
            vua: normalized.vua,
            accountId: normalized.accountId,
            productId: normalized.productId,
            fetchType: normalized.fetchType,
            status: normalized.eventStatus || normalized.eventType || 'WEBHOOK_RECEIVED',
            requestPayload: req.body || {},
            responsePayload: { acknowledged: true }
          })
        }

        const sessionPayload = {
          consentHandle: normalized.consentHandle,
          consentId: normalized.consentId,
          sessionId: normalized.sessionId,
          vua: normalized.vua,
          accountId: normalized.accountId,
          productId: normalized.productId,
          fetchType: normalized.fetchType,
          status: normalized.eventStatus || normalized.eventType || 'WEBHOOK_RECEIVED',
          lastEventType: normalized.eventType || 'WEBHOOK_RECEIVED',
          lastEventStatus: normalized.eventStatus || normalized.eventType || 'WEBHOOK_RECEIVED',
          source: 'WEBHOOK',
          requestPayload: req.body || {},
          responsePayload: { acknowledged: true, verified: verification.verified }
        }

        if (existingSession?.id) {
          await updateMoneyoneSessionById(existingSession.id, sessionPayload)
        } else {
          await upsertMoneyoneSession(sessionPayload)
        }
      })
      .catch((error) => {
        console.error('Moneyone Webhook Persistence Error:', error.message)
      })
  }

  app.post('/api/moneyone/account-aggregators', handleMoneyoneWebhook)
  app.post('/api/moneyone/webhook', handleMoneyoneWebhook)

  app.post('/api/webhooks/general-ingest', async (req, res) => {
    try {
      const receivedSecret = String(req.headers['x-webhook-secret'] || '').trim()
      const payload = req.body && typeof req.body === 'object' ? { ...req.body } : {}
      const headersJson = Object.fromEntries(
        Object.entries(req.headers || {}).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : String(value || '')])
      )
      const signature = String(
        req.headers['x-webhook-signature'] ||
        req.headers['x-signature'] ||
        req.headers['x-hook-signature'] ||
        ''
      ).trim()
      const rawBody = typeof req.rawBody === 'string' && req.rawBody.trim()
        ? req.rawBody
        : JSON.stringify(req.body || {})
      const normalizedCams = normalizeCamsWebhookPayload(payload)
      const source = String(payload?.source || req.headers['x-webhook-source'] || req.headers['x-source'] || 'unknown').trim() || 'unknown'
      const eventType = String(payload?.eventType || payload?.event_type || req.headers['x-event-type'] || 'GENERIC').trim() || 'GENERIC'
      const referenceId = String(payload?.referenceId || payload?.reference_id || payload?.id || payload?.eventId || '').trim() || null
      const camsAllowlistedIp = isRequestFromAllowedIp(req, parseIpAllowlist(CAMS_GENERAL_INGEST_IP_ALLOWLIST))
      const camsPayloadDetected = isLikelyCamsWebhookPayload(payload, req.headers || {})
      const camsSignatureVerification = getCamsWebhookVerification(rawBody, signature)
      const generalVerification = getGeneralWebhookVerification(rawBody, signature)
      const isTrustedCamsIngest = camsAllowlistedIp && (camsPayloadDetected || !payload || !Object.keys(payload).length)
      const verification = isTrustedCamsIngest
        ? {
            signatureRequired: false,
            verified: true,
            reason: camsSignatureVerification.verified ? 'cams_signature_verified' : 'cams_ip_allowlisted'
          }
        : generalVerification

      logWebhookAttempt(req, {
        provider: 'general-ingest',
        endpoint: req.originalUrl || req.url,
        outcome: 'RECEIVED',
        verified: null,
        identifiers: {
          source,
          referenceId,
          camsPayloadDetected,
          camsAllowlistedIp
        }
      })
      if (WEBHOOK_SECRET && (!receivedSecret || receivedSecret !== WEBHOOK_SECRET)) {
        if (!isTrustedCamsIngest) {
          logWebhookAttempt(req, {
            provider: 'general-ingest',
            endpoint: req.originalUrl || req.url,
            outcome: 'REJECTED',
            verified: false,
            reason: 'invalid_webhook_secret',
            identifiers: {
              source,
              camsPayloadDetected,
              camsAllowlistedIp
            }
          })
          return res.status(401).json({
            success: false,
            message: 'Unauthorized webhook'
          })
        }
      }
      const status = verification.verified ? 'RECEIVED' : 'REJECTED'

      console.log('[GENERAL_WEBHOOK_INGEST_RECEIVED]', {
        path: req.originalUrl || req.url,
        ip: req.ip || null,
        source,
        eventType,
        referenceId,
        webhookSecretPresent: Boolean(receivedSecret),
        webhookSecretRequired: Boolean(WEBHOOK_SECRET) && !isTrustedCamsIngest,
        signaturePresent: Boolean(signature),
        signatureRequired: verification.signatureRequired,
        camsPayloadDetected,
        camsAllowlistedIp,
        purpose: normalizedCams.purpose || null,
        consentHandle: normalizedCams.consentHandle || null,
        consentId: normalizedCams.consentId || null,
        sessionId: normalizedCams.sessionId || null,
        customerId: normalizedCams.customerId || null,
        mobileNumber: normalizedCams.mobileNumber || null,
        pan: String(payload?.pan || '').trim().toUpperCase() || null
      })

      const generalWebhookLogId = await insertGeneralWebhookLog(req, {
        source,
        eventType,
        referenceId,
        signature,
        verified: verification.verified,
        payload,
        headersJson,
        status
      })

      console.log('[GENERAL_WEBHOOK_INGEST_VERIFICATION]', {
        generalWebhookLogId,
        verified: verification.verified,
        reason: verification.reason,
        signatureRequired: verification.signatureRequired,
        source,
        eventType,
        referenceId
      })

      if (!verification.verified) {
        logWebhookAttempt(req, {
          provider: 'general-ingest',
          endpoint: req.originalUrl || req.url,
          outcome: 'REJECTED',
          verified: false,
          reason: verification.reason,
          identifiers: {
            source,
            eventType,
            referenceId,
            camsPayloadDetected,
            camsAllowlistedIp
          }
        })
        return res.status(401).json({
          success: false,
          message: verification.reason === 'missing_signature' ? 'Missing webhook signature' : 'Invalid webhook signature',
          signatureRequired: verification.signatureRequired
        })
      }

      logWebhookAttempt(req, {
        provider: 'general-ingest',
        endpoint: req.originalUrl || req.url,
        outcome: 'ACCEPTED',
        verified: true,
        identifiers: {
          source,
          eventType,
          referenceId,
          camsPayloadDetected,
          camsAllowlistedIp,
          verificationReason: verification.reason
        }
      })

      console.log('Webhook received:', req.body)

      let camsWebhookEventId = null
      if (normalizedCams.purpose || normalizedCams.consentId || normalizedCams.consentHandle || normalizedCams.sessionId || normalizedCams.mobileNumber) {
        camsWebhookEventId = await insertCamsWebhookEventLog(req, {
          source: 'general-ingest',
          ...normalizedCams,
          signature,
          verified: verification.verified,
          query: req.query || {},
          body: payload,
          headersJson
        })
      }

      const responsePayload = {
        success: true,
        message: 'General webhook received successfully',
        signatureRequired: verification.signatureRequired,
        source,
        eventType,
        referenceId
      }

      res.status(200).json(responsePayload)

      if (normalizedCams.purpose || normalizedCams.consentId || normalizedCams.consentHandle || normalizedCams.sessionId || normalizedCams.mobileNumber) {
        runWebhookBackgroundTask('CAMS general-ingest', async () => {
          try {
            await syncMoneyoneSessionFromCamsWebhook(normalizedCams, payload, headersJson)
            await ingestCamsPushData(payload, normalizedCams, {
              generalWebhookLogId,
              camsWebhookEventId,
              source: 'general-ingest'
            })
            let batchId = await ingestCamsProcessedData(payload, normalizedCams, {
              generalWebhookLogId,
              camsWebhookEventId,
              source: 'general-ingest'
            })
            if (!batchId && normalizedCams.purpose === 'Processed_Data' && generalWebhookLogId) {
              const retryResult = await reprocessGeneralWebhookLogIntoCamsProcessedData(generalWebhookLogId, { force: true })
              if (retryResult?.success && retryResult.batchId) {
                batchId = retryResult.batchId
              }
            }
            if (!batchId && normalizedCams.purpose === 'Processed_Data') {
              console.error('CAMS general-ingest processing failed after raw log insert', {
                generalWebhookLogId,
                camsWebhookEventId,
                source,
                referenceId,
                customerId: normalizedCams.customerId || null,
                consentId: normalizedCams.consentId || null,
                consentHandle: normalizedCams.consentHandle || null,
                sessionId: normalizedCams.sessionId || null,
                mobileNumber: normalizedCams.mobileNumber || null
              })
            }
            if (batchId && normalizedCams.purpose === 'Processed_Data' && typeof recomputeOfferDecisionFromAaWebhook === 'function') {
              await recomputeOfferDecisionFromAaWebhook({
                sourceContext: 'webhook_general_ingest_processed_data',
                mobileNumber: normalizedCams.mobileNumber || null,
                panNumber: String(payload?.pan || '').trim().toUpperCase() || null,
                customerId: normalizedCams.customerId || null,
                consentId: normalizedCams.consentId || null,
                batchId
              })
            }
          } catch (processingError) {
            console.error('CAMS general-ingest post-log processing error:', {
              message: processingError.message,
              generalWebhookLogId,
              camsWebhookEventId,
              source,
              referenceId,
              customerId: normalizedCams.customerId || null,
              consentId: normalizedCams.consentId || null,
              consentHandle: normalizedCams.consentHandle || null,
              sessionId: normalizedCams.sessionId || null,
              mobileNumber: normalizedCams.mobileNumber || null
            })
          }
        })
      }
    } catch (error) {
      console.error('general-ingest webhook error:', error)
      return res.status(500).json({
        success: false,
        message: 'Internal server error'
      })
    }
  })

  app.post('/api/webhooks/general-ingest/reprocess/:logId', async (req, res) => {
    try {
      const logId = Number(req.params?.logId || 0)
      const force = String(req.query?.force || req.body?.force || '').trim().toLowerCase() === 'true'
      const result = await reprocessGeneralWebhookLogIntoCamsProcessedData(logId, { force })

      if (!result.success) {
        return res.status(400).json(result)
      }

      return res.json(result)
    } catch (error) {
      console.error('General Webhook Reprocess Error:', error.message)
      return res.status(500).json({
        success: false,
        message: 'Failed to reprocess webhook log',
        error: error.message
      })
    }
  })

  app.post('/api/webhooks/general-ingest/reprocess-all', async (req, res) => {
    try {
      const force = String(req.query?.force || req.body?.force || '').trim().toLowerCase() === 'true'
      const limit = Number(req.query?.limit || req.body?.limit || 100) || 100
      const fromId = Number(req.query?.fromId || req.body?.fromId || 0) || null
      const toId = Number(req.query?.toId || req.body?.toId || 0) || null

      const result = await reprocessAllGeneralWebhookLogsIntoCamsProcessedData({
        force,
        limit,
        fromId,
        toId
      })

      return res.json(result)
    } catch (error) {
      console.error('General Webhook Bulk Reprocess Error:', error.message)
      return res.status(500).json({
        success: false,
        message: 'Failed to bulk reprocess webhook logs',
        error: error.message
      })
    }
  })

  // Admin-triggered offer-decision refresh for a user with no AA webhook to reprocess (e.g. a
  // manually-uploaded salary slip) -- reuses the exact same recompute path the AA webhook
  // handlers call, just without needing a batchId/webhook log to hang the trigger off of.
  // Auth is the existing USER_AUTH_PROTECTED_API_PATHS bearer-token middleware (this path is
  // registered there) -- the same USER_ACCESS_TOKEN_SECRET kiosk-backend already mints tokens
  // with for run-aggregator, so no new shared secret needs configuring on either side.
  app.post('/api/admin/recompute-offer-decision', async (req, res) => {
    try {
      const mobileNumber = String(req.body?.mobileNumber || '').trim()
      const panNumber = String(req.body?.panNumber || '').trim().toUpperCase()
      if (!mobileNumber && !panNumber) {
        return res.status(400).json({ success: false, message: 'mobileNumber or panNumber is required' })
      }
      const result = await recomputeOfferDecisionFromAaWebhook({
        sourceContext: String(req.body?.sourceContext || 'admin_manual_recompute').trim() || 'admin_manual_recompute',
        mobileNumber,
        panNumber
      })
      if (!result?.success) {
        return res.status(400).json(result)
      }
      return res.json(result)
    } catch (error) {
      console.error('Admin Recompute Offer Decision Error:', error.message)
      return res.status(500).json({ success: false, message: error.message })
    }
  })

  // Read-only admin (kiosk-backend) view of the salary engine for one customer: the same engine,
  // inputs and batch the BRE uses, plus per-credit verdicts and the full statement, so the admin
  // panel shows the figure the BRE sees instead of computing its own. Same bearer-token auth as
  // recompute-offer-decision above.
  app.post('/api/admin/salary-analysis', async (req, res) => {
    try {
      const mobileNumber = String(req.body?.mobileNumber || '').trim()
      const panNumber = String(req.body?.panNumber || '').trim().toUpperCase()
      if (!mobileNumber && !panNumber) {
        return res.status(400).json({ success: false, message: 'mobileNumber or panNumber is required' })
      }
      const result = await buildAdminSalaryAnalysis({
        mobileNumber,
        panNumber,
        batchId: req.body?.batchId || null,
        includeTransactions: req.body?.includeTransactions !== false
      })
      if (!result?.success) {
        return res.status(400).json(result)
      }
      return res.json(result)
    } catch (error) {
      console.error('Admin Salary Analysis Error:', error.message)
      return res.status(500).json({ success: false, message: error.message })
    }
  })

  app.post('/api/webhooks/cams', async (req, res) => {
    const signature = String(
      req.headers['x-webhook-signature'] ||
      req.headers['x-signature'] ||
      req.headers['x-hook-signature'] ||
      ''
    ).trim()
    const rawBody = typeof req.rawBody === 'string' && req.rawBody.trim()
      ? req.rawBody
      : JSON.stringify(req.body || {})
    const verification = getCamsWebhookVerification(rawBody, signature)
    const payload = req.body && typeof req.body === 'object' ? { ...req.body } : {}
    const headersJson = Object.fromEntries(
      Object.entries(req.headers || {}).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : String(value || '')])
    )
    const normalized = normalizeCamsWebhookPayload(payload)

    logWebhookAttempt(req, {
      provider: 'cams',
      endpoint: req.originalUrl || req.url,
      outcome: 'RECEIVED',
      verified: verification.verified,
      reason: verification.reason,
      identifiers: {
        consentHandle: normalized.consentHandle || null,
        consentId: normalized.consentId || null,
        customerId: normalized.customerId || null,
        purpose: normalized.purpose || null
      }
    })

    console.log('[CAMS_WEBHOOK_RECEIVED]', {
      path: req.originalUrl || req.url,
      ip: req.ip || null,
      signaturePresent: Boolean(signature),
      signatureRequired: verification.signatureRequired,
      purpose: normalized.purpose || null,
      consentHandle: normalized.consentHandle || null,
      consentId: normalized.consentId || null,
      sessionId: normalized.sessionId || null,
      customerId: normalized.customerId || null,
      mobileNumber: normalized.mobileNumber || null,
      pan: String(payload?.pan || '').trim().toUpperCase() || null
    })

    const camsWebhookEventId = await insertCamsWebhookEventLog(req, {
      source: 'cams-webhook',
      ...normalized,
      signature,
      verified: verification.verified,
      query: req.query || {},
      body: payload,
      headersJson
    })

    console.log('[CAMS_WEBHOOK_VERIFICATION]', {
      camsWebhookEventId,
      verified: verification.verified,
      reason: verification.reason,
      signatureRequired: verification.signatureRequired,
      purpose: normalized.purpose || null,
      consentHandle: normalized.consentHandle || null,
      consentId: normalized.consentId || null,
      sessionId: normalized.sessionId || null,
      customerId: normalized.customerId || null
    })

    if (!verification.verified) {
      logWebhookAttempt(req, {
        provider: 'cams',
        endpoint: req.originalUrl || req.url,
        outcome: 'REJECTED',
        verified: false,
        reason: verification.reason,
        identifiers: {
          consentHandle: normalized.consentHandle || null,
          consentId: normalized.consentId || null,
          customerId: normalized.customerId || null,
          purpose: normalized.purpose || null
        }
      })
      return res.status(401).json({
        clienttxnid: normalized.clienttxnid || null,
        timestamp: new Date().toISOString(),
        result: 'false',
        message: verification.reason === 'missing_signature' ? 'Missing webhook signature' : 'Invalid webhook signature'
      })
    }

    logWebhookAttempt(req, {
      provider: 'cams',
      endpoint: req.originalUrl || req.url,
      outcome: 'ACCEPTED',
      verified: true,
      identifiers: {
        consentHandle: normalized.consentHandle || null,
        consentId: normalized.consentId || null,
        customerId: normalized.customerId || null,
        purpose: normalized.purpose || null
      }
    })

    const sessionUpsertPromise = upsertMoneyoneSession({
      consentHandle: normalized.consentHandle,
      consentId: normalized.consentId,
      sessionId: normalized.sessionId || normalized.consentHandle,
      mobileNumber: normalized.mobileNumber,
      status: normalized.status,
      lastEventType: normalized.purpose || 'CAMS_WEBHOOK',
      lastEventStatus: normalized.status,
      source: 'CAMS_WEBHOOK',
      requestPayload: payload,
      responsePayload: { acknowledged: true, purpose: normalized.purpose }
    })

    res.json({
      clienttxnid: normalized.clienttxnid || null,
      timestamp: new Date().toISOString(),
      result: 'true',
      message: 'success'
    })

    sessionUpsertPromise.catch((error) => {
      console.error('CAMS session upsert failed:', error.message)
    })

    runWebhookBackgroundTask('CAMS direct webhook', async () => {
      await ingestCamsPushData(payload, normalized, {
        generalWebhookLogId: null,
        camsWebhookEventId,
        source: 'cams-webhook'
      })
      const batchId = await ingestCamsProcessedData(payload, normalized, {
        generalWebhookLogId: null,
        camsWebhookEventId,
        source: 'cams-webhook'
      })
      if (!batchId && normalized.purpose === 'Processed_Data') {
        console.error('CAMS direct webhook processing failed after event log insert', {
          camsWebhookEventId,
          customerId: normalized.customerId || null,
          consentId: normalized.consentId || null,
          consentHandle: normalized.consentHandle || null,
          mobileNumber: normalized.mobileNumber || null
        })
      }
      if (batchId && normalized.purpose === 'Processed_Data' && typeof recomputeOfferDecisionFromAaWebhook === 'function') {
        await recomputeOfferDecisionFromAaWebhook({
          sourceContext: 'webhook_cams_processed_data',
          mobileNumber: normalized.mobileNumber || null,
          panNumber: String(payload?.pan || '').trim().toUpperCase() || null,
          customerId: normalized.customerId || null,
          consentId: normalized.consentId || null,
          batchId
        })
      }
    })
  })

  app.all('/api/webhooks/cams-consent-callback', async (req, res) => {
    const query = req.query && typeof req.query === 'object' ? { ...req.query } : {}
    const body = req.body && typeof req.body === 'object' ? { ...req.body } : {}
    const headersJson = Object.fromEntries(
      Object.entries(req.headers || {}).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : String(value || '')])
    )

    const consentHandle = String(
      body.consentHandle ||
      body.consent_handle ||
      body.consenthandle ||
      body.requestId ||
      body.request_id ||
      body.requestid ||
      query.consentHandle ||
      query.consent_handle ||
      query.consenthandle ||
      query.requestId ||
      query.request_id ||
      query.requestid ||
      ''
    ).trim() || null
    const consentId = String(
      body.consentId ||
      body.consent_id ||
      body.consentid ||
      query.consentId ||
      query.consent_id ||
      query.consentid ||
      ''
    ).trim() || null
    const sessionId = String(
      body.sessionId ||
      body.session_id ||
      body.sessionid ||
      query.sessionId ||
      query.session_id ||
      query.sessionid ||
      ''
    ).trim() || null
    logWebhookAttempt(req, {
      provider: 'cams-consent-callback',
      endpoint: req.originalUrl || req.url,
      outcome: 'RECEIVED',
      verified: true,
      identifiers: {
        consentHandle,
        consentId,
        sessionId
      }
    })
    const status = String(
      body.status ||
      body.eventStatus ||
      body.consentStatus ||
      query.status ||
      query.eventStatus ||
      query.consentStatus ||
      ''
    ).trim() || null
    const redirectTarget = String(body.redirectTarget || query.redirectTarget || query.redirect || '').trim() || null
    const userId = body.userId ? Number(body.userId) : (query.userId ? Number(query.userId) : null)
    const mobileNumber = String(body.mobile || body.mobileNumber || query.mobile || query.mobileNumber || '').trim() || null
    const debugEvent = String(body.debugEvent || query.debugEvent || '').trim() || null
    const currentUrl = String(body.currentUrl || query.currentUrl || '').trim() || null

    const rawCallbackLogId = await insertGeneralWebhookLog(req, {
      source: 'frontend-return',
      eventType: 'CAMS_CALLBACK',
      referenceId: consentId || consentHandle || sessionId || null,
      verified: true,
      status: status || (consentId ? 'CONSENT_APPROVED' : 'CONSENT_CALLBACK_RECEIVED'),
      payload: {
        query,
        body,
        debugEvent,
        consentHandle,
        consentId,
        sessionId,
        status,
        redirectTarget,
        userId,
        mobileNumber,
        currentUrl
      },
      headersJson
    })

    const accountAggregatorLogId = await insertAccountAggregatorLog(req, {
      generalWebhookLogId: rawCallbackLogId,
      source: 'cams-consent-callback',
      provider: 'finduit',
      consentHandle,
      consentId,
      sessionId,
      status: status || (consentId ? 'CONSENT_APPROVED' : 'CONSENT_CALLBACK_RECEIVED'),
      redirectTarget,
      userId,
      mobileNumber,
      debugEvent,
      currentUrl,
      requestPayload: {
        query,
        body,
        debugEvent,
        consentHandle,
        consentId,
        sessionId,
        status,
        redirectTarget,
        userId,
        mobileNumber,
        currentUrl
      },
      responsePayload: {
        acknowledged: true,
        generalWebhookLogId: rawCallbackLogId
      },
      headersJson
    })

    console.log('[CAMS Popup Debug]', JSON.stringify({
      at: new Date().toISOString(),
      debugEvent,
      consentHandle,
      consentId,
      sessionId,
      status,
      mobileNumber,
      currentUrl,
      rawCallbackLogId,
      query,
      body
    }))
    if (accountAggregatorLogId) {
      console.log('[ACCOUNT_AGGREGATOR_SAVED]', {
        accountAggregatorLogId,
        consentHandle,
        consentId,
        sessionId
      })
    }
    logAaEvent?.('AA_POPUP_DEBUG', {
      route: req.originalUrl || req.url,
      debugEvent,
      consentHandle,
      consentId,
      sessionId,
      status,
      mobileNumber,
      currentUrl,
      rawCallbackLogId,
      query,
      body
    })

    await insertCamsWebhookEventLog(req, {
      source: 'frontend-return',
      purpose: 'FrontendReturn',
      version: null,
      timestampUtc: new Date().toISOString(),
      txnid: null,
      clienttxnid: null,
      customerId: null,
      notifierType: null,
      notifierId: null,
      fipId: null,
      consentHandle,
      consentId,
      consentStatus: status,
      maskedAccountNumber: null,
      accRefNumber: null,
      dataRequested: null,
      encryptionEnabled: null,
      signature: null,
      verified: true,
      status,
      redirectTarget,
      query,
      body,
      headersJson
    })

    if (consentHandle || consentId || sessionId || Number.isFinite(userId) || mobileNumber) {
      await upsertMoneyoneSession({
        consentHandle: consentHandle || sessionId,
        consentId,
        sessionId: sessionId || consentHandle,
        userId: Number.isFinite(userId) ? userId : null,
        mobileNumber,
        status: status || (consentId ? 'CONSENT_APPROVED' : 'CONSENT_CALLBACK_RECEIVED'),
        lastEventType: 'CAMS_CALLBACK',
        lastEventStatus: status || (consentId ? 'CONSENT_APPROVED' : 'CONSENT_CALLBACK_RECEIVED'),
        source: 'CAMS_CALLBACK',
        requestPayload: body,
        responsePayload: { query, headers: headersJson }
      })
    }

    if (req.method === 'GET' && redirectTarget) {
      const redirectUrl = new URL(redirectTarget)
      Object.entries(query).forEach(([key, value]) => {
        if (key === 'redirect' || key === 'redirectTarget') return
        if (Array.isArray(value)) {
          value.forEach((entry) => redirectUrl.searchParams.append(key, String(entry)))
        } else if (typeof value !== 'undefined') {
          redirectUrl.searchParams.set(key, String(value))
        }
      })
      return res.redirect(302, redirectUrl.toString())
    }

    return res.json({
      success: true,
      message: 'CAMS callback stored successfully',
      consentHandle,
      consentId,
      sessionId,
      status
    })
  })
}

module.exports = {
  registerWebhookRoutes
}
