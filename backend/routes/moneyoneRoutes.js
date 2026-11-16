/**
 * MoneyOne and Finduit AA routes.
 *
 * Purpose:
 * - create and monitor AA consent sessions
 * - fetch FI data from MoneyOne or Finduit
 * - keep AA provider switching logic out of `server.js`
 */

function registerMoneyoneRoutes(app, deps) {
  const {
    db,
    crypto,
    isFinduitProviderActive,
    authenticateFinduit,
    callFinduitApi,
    callMoneyoneApi,
    MONEYONE_ACCOUNT_AGGREGATOR_LIST_PATH,
    MONEYONE_FIP_LIST_PATH,
    MONEYONE_CHECK_PROFILE_PATH,
    MONEYONE_CONSENT_REQUEST_PATH,
    MONEYONE_FI_REQUEST_PATH,
    MONEYONE_FI_REQUEST_STATUS_PATH,
    MONEYONE_FI_DATA_PATH,
    MONEYONE_PRODUCT_ID,
    FINDUIT_FIU_ID,
    FINDUIT_FIP_ID,
    FINDUIT_BASE_URL,
    FINDUIT_REDIRECT_AA_PATH,
    FINDUIT_USE_CASE_ID,
    FINDUIT_USER_ID,
    FINDUIT_CONSENT_DEFAULT_FETCH_TYPE,
    FINDUIT_CONSENT_DEFAULT_MONTHS,
    FINDUIT_CONSENT_DEFAULT_FREQUENCY_UNIT,
    FINDUIT_CONSENT_DEFAULT_FREQUENCY_VALUE,
    FINDUIT_GET_CONSENT_DATA_PATH,
    FINDUIT_FETCH_PERIODIC_DATA_PATH,
    MONEYONE_BASE_URL,
    maskMobile,
    maskEmail,
    parseJsonObject,
    buildDefaultFinduitConsentWindow,
    findMoneyoneSessionForWebhook,
    shouldReuseFinduitSession,
    buildCamsConsentCallbackUrl,
    extractFinduitRedirectUrl,
    extractFinduitSessionId,
    extractFinduitConsentId,
    extractFinduitStatus,
    extractProviderErrorMessage,
    normalizeMoneyoneEventPayload,
    extractMoneyoneRedirectUrl,
    insertMoneyoneConsentLog,
    upsertMoneyoneSession,
    extractFinduitFiItems,
    getStoredFinduitFiItems,
    queryWebhookDb,
    buildCamsProcessedDataModel,
    buildCamsSalaryProfile,
    analyzeMoneyoneFiData,
    insertMoneyoneFiDataLog,
    logAaEvent
  } = deps

  app.get('/api/moneyone/account-aggregators', async (_req, res) => {
    try {
      if (isFinduitProviderActive()) {
        return res.json({
          success: true,
          message: 'Account aggregators fetched successfully',
          data: {
            provider: 'finduit',
            items: [
              { id: 'onemoney', name: 'OneMoney' },
              { id: 'CAMSAA', name: 'CAMSAA' }
            ]
          }
        })
      }

      const payload = await callMoneyoneApi({
        endpointPath: MONEYONE_ACCOUNT_AGGREGATOR_LIST_PATH,
        method: 'POST'
      })
      return res.json({ success: true, message: 'Account aggregators fetched successfully', data: payload })
    } catch (error) {
      return res.status(error.statusCode || 500).json({
        success: false,
        message: error.message || 'Failed to fetch account aggregators',
        error: error.payload || null
      })
    }
  })

  app.get('/api/moneyone/fips', async (_req, res) => {
    try {
      if (isFinduitProviderActive()) {
        const items = String(FINDUIT_FIP_ID || '')
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)

        return res.json({
          success: true,
          message: 'FIP list fetched successfully',
          data: {
            provider: 'finduit',
            items
          }
        })
      }

      const payload = await callMoneyoneApi({
        endpointPath: MONEYONE_FIP_LIST_PATH,
        method: 'GET'
      })
      return res.json({ success: true, message: 'FIP list fetched successfully', data: payload })
    } catch (error) {
      return res.status(error.statusCode || 500).json({
        success: false,
        message: error.message || 'Failed to fetch FIP list',
        error: error.payload || null
      })
    }
  })

  app.post('/api/moneyone/check-profile', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {}
    try {
      if (isFinduitProviderActive()) {
        const token = await authenticateFinduit()
        return res.json({
          success: true,
          message: 'Finduit provider is configured successfully',
          data: {
            provider: 'finduit',
            authenticated: Boolean(token),
            fiuID: FINDUIT_FIU_ID || null
          }
        })
      }

      const payload = await callMoneyoneApi({
        endpointPath: MONEYONE_CHECK_PROFILE_PATH,
        method: 'POST',
        body
      })
      return res.json({ success: true, message: 'Profile status fetched successfully', data: payload })
    } catch (error) {
      return res.status(error.statusCode || 500).json({
        success: false,
        message: error.message || 'Failed to check profile',
        error: error.payload || null
      })
    }
  })

  app.post('/api/moneyone/consent', async (req, res) => {
    const userId = req.body?.userId ? Number(req.body.userId) : null
    const loanId = String(req.body?.loanId || '').trim() || null
    const mobile = String(req.body?.mobile || '').trim()
    const email = String(req.body?.email || '').trim().toLowerCase()
    const requestPayload = req.body && typeof req.body === 'object' ? { ...req.body } : {}
    const providerPayload = { ...requestPayload }

    delete providerPayload.userId
    delete providerPayload.loanId
    delete providerPayload.mobile
    delete providerPayload.email

    if (!isFinduitProviderActive() && !String(providerPayload.productID || providerPayload.productId || '').trim()) {
      providerPayload.productID = MONEYONE_PRODUCT_ID
    }

    if (!isFinduitProviderActive() && !String(providerPayload.productID || '').trim()) {
      return res.status(400).json({
        success: false,
        message: 'Moneyone product ID is not configured'
      })
    }

    console.log('[MONEYONE_CONSENT_CLICK]', {
      userId,
      loanId,
      mobile: maskMobile(mobile),
      email: maskEmail(email),
      consentPath: isFinduitProviderActive() ? FINDUIT_REDIRECT_AA_PATH : MONEYONE_CONSENT_REQUEST_PATH,
      baseUrl: isFinduitProviderActive() ? FINDUIT_BASE_URL : MONEYONE_BASE_URL,
      requestPayload: {
        ...requestPayload,
        mobile: requestPayload.mobile ? maskMobile(requestPayload.mobile) : null,
        email: requestPayload.email ? maskEmail(requestPayload.email) : null
      },
      providerPayload
    })
    logAaEvent('AA_CONSENT_CLICK', {
      route: req.originalUrl || req.url,
      userId,
      loanId,
      mobile,
      provider: isFinduitProviderActive() ? 'finduit' : 'moneyone',
      consentPath: isFinduitProviderActive() ? FINDUIT_REDIRECT_AA_PATH : MONEYONE_CONSENT_REQUEST_PATH,
      aaHandle: String(requestPayload.vua || '').trim() || null
    })

    try {
      let payload
      let redirectUrl = null
      let normalized

      if (isFinduitProviderActive()) {
        const requestedFetchType = String(
          providerPayload.fetchType ||
          providerPayload.Fetchtype ||
          FINDUIT_CONSENT_DEFAULT_FETCH_TYPE
        ).trim().toUpperCase() || 'PERIODIC'
        // Every customer is asked for the full default window (12 months). A client may ask for
        // more, never for less.
        const requestedMonths = Math.max(
          FINDUIT_CONSENT_DEFAULT_MONTHS,
          Number(
            providerPayload.months ||
            providerPayload.consentMonths ||
            providerPayload.lookbackMonths ||
            0
          ) || 0
        )
        const defaultConsentWindow = buildDefaultFinduitConsentWindow(requestedMonths)
        const consentStartDate = defaultConsentWindow.consentStartDate
        const consentEndDate = defaultConsentWindow.consentEndDate
        // The statement itself is requested backwards from today, the consent validity forwards.
        const dataRangeFrom = defaultConsentWindow.dataRangeFrom
        const dataRangeTo = defaultConsentWindow.dataRangeTo
        const requestedFrequencyUnit = String(
          providerPayload.frequencyUnit ||
          providerPayload.FrequencyUnit ||
          FINDUIT_CONSENT_DEFAULT_FREQUENCY_UNIT
        ).trim().toUpperCase() || 'MONTH'
        const requestedFrequencyValue = Math.max(
          1,
          Number(
            providerPayload.frequencyValue ||
            providerPayload.FrequencyValue ||
            FINDUIT_CONSENT_DEFAULT_FREQUENCY_VALUE
          ) || FINDUIT_CONSENT_DEFAULT_FREQUENCY_VALUE
        )
        if (requestedFetchType === 'PERIODIC' && !String(providerPayload.consent || '').trim()) {
          providerPayload.consent = 'Y'
        }
        const reusableSession = await findMoneyoneSessionForWebhook({
          consentId: String(providerPayload.consentId || '').trim() || null,
          consentHandle: String(providerPayload.consentHandle || '').trim() || null,
          sessionId: String(providerPayload.sessionId || '').trim() || null,
          mobileNumber: mobile || String(providerPayload.partyIdentifierValue || '').trim() || null
        })

        if (
          shouldReuseFinduitSession(reusableSession) &&
          String(reusableSession.consent_handle || reusableSession.session_id || '').trim()
        ) {
          logAaEvent('AA_CONSENT_REUSED', {
            route: req.originalUrl || req.url,
            userId,
            mobile,
            consentHandle: String(reusableSession.consent_handle || reusableSession.session_id || '').trim() || null,
            consentId: String(reusableSession.consent_id || '').trim() || null,
            status: String(reusableSession.last_event_status || reusableSession.status || 'PENDING').trim() || 'PENDING'
          })
          return res.json({
            success: true,
            message: 'Reusing existing salary account consent session',
            consent: {
              consentHandle: String(reusableSession.consent_handle || reusableSession.session_id || '').trim() || null,
              consentId: String(reusableSession.consent_id || '').trim() || null,
              redirectUrl: String(reusableSession.redirect_url || '').trim() || null,
              status: String(reusableSession.last_event_status || reusableSession.status || 'PENDING').trim() || 'PENDING'
            },
            data: reusableSession.response_payload ? parseJsonObject(reusableSession.response_payload) : null,
            reused: true
          })
        }

        const aaMobile = String(providerPayload.partyIdentifierValue || mobile || '').trim()
        const aaHandleId = String(providerPayload.vua || '').trim()
        const generatedSessionId = crypto.randomUUID()
        const clientTransactionId = crypto.randomUUID()
        const requestedRedirectUrl = String(providerPayload.redirectUrl || '').trim() || null
        const callbackRedirectUrl = buildCamsConsentCallbackUrl(req, requestedRedirectUrl)
        const token = await authenticateFinduit()

        const finduitPayload = {
          clienttrnxid: clientTransactionId,
          fiuID: FINDUIT_FIU_ID,
          userId: FINDUIT_USER_ID,
          aaCustomerHandleId: aaHandleId,
          aaCustomerMobile: aaMobile,
          sessionId: generatedSessionId,
          useCaseid: FINDUIT_USE_CASE_ID,
          fetchType: requestedFetchType,
          Fetchtype: requestedFetchType,
          consentStartDate,
          consentEndDate,
          fromDate: dataRangeFrom,
          toDate: dataRangeTo,
          months: requestedMonths,
          frequencyUnit: requestedFrequencyUnit,
          frequencyValue: requestedFrequencyValue,
          Frequency: `${requestedFrequencyValue} times a ${requestedFrequencyUnit}`,
          redirectUrl: callbackRedirectUrl,
          redirectURL: callbackRedirectUrl,
          redirectionUrl: callbackRedirectUrl,
          redirect_url: callbackRedirectUrl,
          callbackUrl: callbackRedirectUrl,
          callbackURL: callbackRedirectUrl,
          fipid: Array.isArray(providerPayload.fipID)
            ? providerPayload.fipID.join(',')
            : String(providerPayload.fipid || FINDUIT_FIP_ID || '').trim()
        }

        payload = await callFinduitApi({
          endpointPath: FINDUIT_REDIRECT_AA_PATH,
          method: 'POST',
          token,
          body: finduitPayload
        })

        redirectUrl = extractFinduitRedirectUrl(payload)
        const sessionId = extractFinduitSessionId(payload) || generatedSessionId
        const consentId = extractFinduitConsentId(payload)
        const eventStatus = extractFinduitStatus(payload) || (consentId ? 'CONSENT_APPROVED' : 'PENDING')

        normalized = {
          timestamp: new Date().toISOString(),
          consentHandle: sessionId,
          eventType: 'CONSENT',
          eventStatus,
          consentId,
          vua: aaHandleId || null,
          eventMessage: extractProviderErrorMessage(payload, eventStatus),
          productId: FINDUIT_USE_CASE_ID || null,
          accountId: String(providerPayload.accountID || '').trim() || null,
          fetchType: requestedFetchType,
          consentExpiry: null,
          dataExpiry: null,
          sessionId
        }
      } else {
        payload = await callMoneyoneApi({
          endpointPath: MONEYONE_CONSENT_REQUEST_PATH,
          method: 'POST',
          body: providerPayload
        })
        normalized = normalizeMoneyoneEventPayload(payload?.data || payload)
        redirectUrl = extractMoneyoneRedirectUrl(payload)
      }

      console.log('[MONEYONE_CONSENT_SUCCESS]', {
        userId,
        mobile: maskMobile(mobile),
        status: payload?.status || null,
        consentHandle: normalized?.consentHandle || null,
        redirectUrl
      })
      logAaEvent('AA_CONSENT_SUCCESS', {
        route: req.originalUrl || req.url,
        userId,
        loanId,
        mobile,
        provider: isFinduitProviderActive() ? 'finduit' : 'moneyone',
        consentHandle: normalized?.consentHandle || null,
        consentId: normalized?.consentId || null,
        sessionId: normalized?.sessionId || null,
        status: normalized?.eventStatus || payload?.status || null,
        redirectUrl: redirectUrl || null
      })

      await insertMoneyoneConsentLog(req, {
        userId,
        mobileNumber: mobile,
        email,
        consentHandle: normalized.consentHandle,
        consentId: normalized.consentId,
        vua: normalized.vua,
        accountId: normalized.accountId,
        productId: normalized.productId,
        fetchType: normalized.fetchType,
        status: normalized.eventStatus || payload?.status || 'CONSENT_CREATED',
        redirectUrl,
        requestPayload,
        responsePayload: payload
      })
      await upsertMoneyoneSession({
        loanId,
        userId,
        mobileNumber: mobile,
        email,
        consentHandle: normalized.consentHandle,
        consentId: normalized.consentId,
        sessionId: normalized.sessionId || normalized.consentHandle,
        vua: normalized.vua,
        accountId: normalized.accountId,
        productId: normalized.productId,
        fetchType: normalized.fetchType,
        status: normalized.eventStatus || payload?.status || 'CONSENT_CREATED',
        lastEventType: normalized.eventType || 'CONSENT_CREATED',
        lastEventStatus: normalized.eventStatus || payload?.status || 'CONSENT_CREATED',
        redirectUrl,
        source: 'CONSENT',
        requestPayload,
        responsePayload: payload
      })

      return res.json({
        success: true,
        message: 'Salary account consent created successfully',
        consent: {
          consentHandle: normalized.consentHandle,
          consentId: normalized.consentId,
          redirectUrl,
          status: normalized.eventStatus || payload?.status || null
        },
        data: payload
      })
    } catch (error) {
      console.error('[MONEYONE_CONSENT_ERROR]', {
        userId,
        loanId,
        mobile: maskMobile(mobile),
        email: maskEmail(email),
        consentPath: isFinduitProviderActive() ? FINDUIT_REDIRECT_AA_PATH : MONEYONE_CONSENT_REQUEST_PATH,
        baseUrl: isFinduitProviderActive() ? FINDUIT_BASE_URL : MONEYONE_BASE_URL,
        providerPayload,
        statusCode: error.statusCode || 500,
        message: error.message || 'Failed to create salary account consent',
        errorPayload: error.payload || null
      })
      logAaEvent('AA_CONSENT_ERROR', {
        route: req.originalUrl || req.url,
        userId,
        loanId,
        mobile,
        provider: isFinduitProviderActive() ? 'finduit' : 'moneyone',
        statusCode: error.statusCode || 500,
        message: error.message || 'Failed to create salary account consent'
      })
      await insertMoneyoneConsentLog(req, {
        userId,
        mobileNumber: mobile,
        email,
        status: 'FAILED',
        requestPayload,
        responsePayload: error.payload || { error: error.message }
      })
      await upsertMoneyoneSession({
        loanId,
        userId,
        mobileNumber: mobile,
        email,
        status: 'FAILED',
        lastEventType: 'CONSENT_FAILED',
        lastEventStatus: 'FAILED',
        source: 'CONSENT',
        requestPayload,
        responsePayload: error.payload || { error: error.message }
      })
      const clientMessage = 'AA consent could not be started right now. Please try again.'
      return res.status(error.statusCode || 500).json({
        success: false,
        message: clientMessage,
        error: error.payload || null
      })
    }
  })

  app.post('/api/moneyone/fi-request', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {}
    try {
      if (isFinduitProviderActive()) {
        const sessionId = String(body.sessionId || body.consentHandle || '').trim() || null
        const consentId = String(body.consentId || '').trim() || null
        await upsertMoneyoneSession({
          loanId: body.loanId,
          userId: body.userId,
          mobileNumber: body.mobile,
          email: body.email,
          consentHandle: sessionId,
          consentId,
          sessionId,
          status: 'FI_REQUESTED',
          lastEventType: 'FI_REQUESTED',
          lastEventStatus: 'FI_REQUESTED',
          source: 'FI_REQUEST',
          requestPayload: body,
          responsePayload: { provider: 'finduit', skipped: true }
        })
        return res.json({
          success: true,
          message: 'Finduit fetch is triggered during FI data retrieval',
          data: {
            provider: 'finduit',
            sessionId,
            consentId
          }
        })
      }

      const payload = await callMoneyoneApi({
        endpointPath: MONEYONE_FI_REQUEST_PATH,
        method: 'POST',
        body
      })
      const normalized = normalizeMoneyoneEventPayload(payload?.data || body)
      await upsertMoneyoneSession({
        loanId: body.loanId,
        userId: body.userId,
        mobileNumber: body.mobile,
        email: body.email,
        consentHandle: normalized.consentHandle || body.consentHandle,
        consentId: normalized.consentId || body.consentId,
        sessionId: normalized.sessionId || body.sessionId,
        fiRequestId: String(payload?.data?.fiRequestId || body.fiRequestId || '').trim() || null,
        vua: normalized.vua,
        accountId: normalized.accountId,
        productId: normalized.productId,
        fetchType: normalized.fetchType,
        status: payload?.status || 'FI_REQUESTED',
        lastEventType: normalized.eventType || 'FI_REQUESTED',
        lastEventStatus: normalized.eventStatus || payload?.status || 'FI_REQUESTED',
        source: 'FI_REQUEST',
        requestPayload: body,
        responsePayload: payload
      })
      return res.json({ success: true, message: 'FI request triggered successfully', data: payload })
    } catch (error) {
      await upsertMoneyoneSession({
        loanId: body.loanId,
        userId: body.userId,
        mobileNumber: body.mobile,
        email: body.email,
        consentHandle: body.consentHandle,
        consentId: body.consentId,
        sessionId: body.sessionId,
        fiRequestId: body.fiRequestId,
        status: 'FAILED',
        lastEventType: 'FI_REQUEST_FAILED',
        lastEventStatus: 'FAILED',
        source: 'FI_REQUEST',
        requestPayload: body,
        responsePayload: error.payload || { error: error.message }
      })
      return res.status(error.statusCode || 500).json({
        success: false,
        message: error.message || 'Failed to trigger FI request',
        error: error.payload || null
      })
    }
  })

  app.post('/api/moneyone/fi-request-status', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {}
    try {
      if (isFinduitProviderActive()) {
        const lookupClauses = []
        const lookupParams = []
        const sessionId = String(body.sessionId || body.consentHandle || '').trim()
        const consentId = String(body.consentId || '').trim()

        if (sessionId) {
          lookupClauses.push('session_id = ?')
          lookupParams.push(sessionId)
        }
        if (consentId) {
          lookupClauses.push('consent_id = ?')
          lookupParams.push(consentId)
        }
        if (!lookupClauses.length) {
          return res.status(400).json({ success: false, message: 'sessionId or consentId is required' })
        }

        const rows = await db.query(
          `SELECT *
           FROM moneyone_sessions
           WHERE ${lookupClauses.join(' OR ')}
           ORDER BY updated_at DESC, id DESC
           LIMIT 1`,
          lookupParams
        )
        return res.json({
          success: true,
          message: 'Finduit session status fetched successfully',
          data: rows[0] || null
        })
      }

      const payload = await callMoneyoneApi({
        endpointPath: MONEYONE_FI_REQUEST_STATUS_PATH,
        method: 'POST',
        body
      })
      const normalized = normalizeMoneyoneEventPayload(payload?.data || body)
      await upsertMoneyoneSession({
        loanId: body.loanId,
        userId: body.userId,
        mobileNumber: body.mobile,
        email: body.email,
        consentHandle: normalized.consentHandle || body.consentHandle,
        consentId: normalized.consentId || body.consentId,
        sessionId: normalized.sessionId || body.sessionId,
        fiRequestId: String(payload?.data?.fiRequestId || body.fiRequestId || '').trim() || null,
        vua: normalized.vua,
        accountId: normalized.accountId,
        productId: normalized.productId,
        fetchType: normalized.fetchType,
        status: payload?.status || normalized.eventStatus || 'FI_STATUS_POLLED',
        lastEventType: normalized.eventType || 'FI_STATUS_POLLED',
        lastEventStatus: normalized.eventStatus || payload?.status || 'FI_STATUS_POLLED',
        source: 'FI_STATUS',
        requestPayload: body,
        responsePayload: payload
      })
      return res.json({ success: true, message: 'FI request status fetched successfully', data: payload })
    } catch (error) {
      return res.status(error.statusCode || 500).json({
        success: false,
        message: error.message || 'Failed to fetch FI request status',
        error: error.payload || null
      })
    }
  })

  app.post('/api/moneyone/fi-data', async (req, res) => {
    const userId = req.body?.userId ? Number(req.body.userId) : null
    const loanId = String(req.body?.loanId || '').trim() || null
    const mobile = String(req.body?.mobile || '').trim()
    const email = String(req.body?.email || '').trim().toLowerCase()
    const panNumber = String(req.body?.panNumber || '').trim().toUpperCase()
    const requestPayload = req.body && typeof req.body === 'object' ? { ...req.body } : {}

    try {
      let payload
      let analysis
      let normalized
      let responseData

      if (isFinduitProviderActive()) {
        let consentId = String(requestPayload.consentId || '').trim() || null
        let sessionId = String(requestPayload.sessionId || requestPayload.consentHandle || '').trim() || null

        if (!consentId || !sessionId) {
          const lookupClauses = []
          const lookupParams = []
          if (consentId) {
            lookupClauses.push('consent_id = ?')
            lookupParams.push(consentId)
          }
          if (sessionId) {
            lookupClauses.push('session_id = ?')
            lookupParams.push(sessionId)
          }
          if (userId) {
            lookupClauses.push('user_id = ?')
            lookupParams.push(userId)
          }
          if (mobile) {
            lookupClauses.push('mobile_number = ?')
            lookupParams.push(mobile)
          }
          if (lookupClauses.length) {
            const rows = await db.query(
              `SELECT consent_id, session_id, consent_handle
               FROM moneyone_sessions
               WHERE ${lookupClauses.join(' OR ')}
               ORDER BY updated_at DESC, id DESC
               LIMIT 1`,
              lookupParams
            )
            const latestSession = rows[0] || null
            consentId = consentId || String(latestSession?.consent_id || '').trim() || null
            sessionId = sessionId || String(latestSession?.session_id || latestSession?.consent_handle || '').trim() || null
          }
        }

        if (!consentId) {
          return res.status(400).json({
            success: false,
            message: 'Consent ID is required before fetching Finduit FI data'
          })
        }

        const token = await authenticateFinduit()
        const consentData = await callFinduitApi({
          endpointPath: FINDUIT_GET_CONSENT_DATA_PATH,
          method: 'POST',
          token,
          body: {
            consentId,
            fiuID: FINDUIT_FIU_ID
          }
        })

        let periodicData = null
        if (sessionId && requestPayload.skipPeriodicFetch !== true) {
          try {
            periodicData = await callFinduitApi({
              endpointPath: FINDUIT_FETCH_PERIODIC_DATA_PATH,
              method: 'POST',
              token,
              body: {
                sessionId,
                txnId: crypto.randomUUID(),
                consentId,
                fiuID: FINDUIT_FIU_ID
              }
            })
          } catch (periodicError) {
            // A stale session id must not throw away what GetConsentData already returned (or the
            // webhook store holds), nor flip a healthy consent to FAILED.  Any other provider
            // error still fails the request as before.
            if (!/invalid\s*session/i.test(String(periodicError?.message || ''))) throw periodicError
            console.warn('[MONEYONE_FI_DATA_STALE_SESSION] FetchPeriodicData rejected the session; using consent/stored data.', { userId, consentId, sessionId })
          }
        }

        const items = [
          ...extractFinduitFiItems(consentData),
          ...extractFinduitFiItems(periodicData)
        ]
        const storedItems = items.length
          ? []
          : await getStoredFinduitFiItems({
              mobileNumber: mobile,
              panNumber,
              consentId,
              sessionId,
              queryWebhookDb,
              parseJsonObject,
              buildCamsProcessedDataModel,
              buildCamsSalaryProfile
            })
        const resolvedItems = items.length ? items : storedItems

        responseData = {
          data: resolvedItems,
          raw: {
            consentData,
            periodicData,
            source: items.length ? 'finduit-api' : (storedItems.length ? 'webhook-store' : 'finduit-api')
          }
        }
        if (!resolvedItems.length) {
          console.warn('[MONEYONE_FI_DATA_EMPTY] No accounts were returned for this consent.', {
            userId,
            mobile,
            consentId,
            sessionId,
            source: responseData.raw.source
          })
        }
        payload = {
          provider: 'finduit',
          status: resolvedItems.length ? 'SUCCESS' : extractFinduitStatus(periodicData || consentData) || 'SUCCESS',
          data: responseData
        }
        analysis = analyzeMoneyoneFiData(responseData)
        normalized = {
          consentHandle: sessionId,
          consentId,
          sessionId,
          eventType: 'FI_DATA',
          eventStatus: payload.status
        }
      } else {
        payload = await callMoneyoneApi({
          endpointPath: MONEYONE_FI_DATA_PATH,
          method: 'POST',
          body: requestPayload
        })
        analysis = analyzeMoneyoneFiData(payload)
        normalized = normalizeMoneyoneEventPayload(payload?.data || requestPayload)
        responseData = payload
      }

      await insertMoneyoneFiDataLog(req, {
        userId,
        mobileNumber: mobile,
        email,
        consentHandle: normalized.consentHandle || requestPayload.consentHandle || null,
        consentId: normalized.consentId || requestPayload.consentId || null,
        sessionId: normalized.sessionId || requestPayload.sessionId || null,
        fiRequestId: String(payload?.data?.fiRequestId || requestPayload.fiRequestId || '').trim() || null,
        status: payload?.status || 'SUCCESS',
        requestPayload,
        responsePayload: payload,
        analysisPayload: analysis
      })
      await upsertMoneyoneSession({
        loanId,
        userId,
        mobileNumber: mobile,
        email,
        consentHandle: normalized.consentHandle || requestPayload.consentHandle || null,
        consentId: normalized.consentId || requestPayload.consentId || null,
        sessionId: normalized.sessionId || requestPayload.sessionId || null,
        fiRequestId: String(payload?.data?.fiRequestId || requestPayload.fiRequestId || '').trim() || null,
        status: payload?.status || 'FI_DATA_READY',
        lastEventType: normalized.eventType || 'FI_DATA_READY',
        lastEventStatus: normalized.eventStatus || payload?.status || 'FI_DATA_READY',
        source: 'FI_DATA',
        requestPayload,
        responsePayload: payload,
        analysisPayload: analysis
      })

      return res.json({
        success: true,
        message: 'Financial data fetched successfully',
        analysis,
        data: responseData
      })
    } catch (error) {
      await insertMoneyoneFiDataLog(req, {
        userId,
        mobileNumber: mobile,
        email,
        consentHandle: String(requestPayload.consentHandle || '').trim() || null,
        consentId: String(requestPayload.consentId || '').trim() || null,
        sessionId: String(requestPayload.sessionId || '').trim() || null,
        fiRequestId: String(requestPayload.fiRequestId || '').trim() || null,
        status: 'FAILED',
        requestPayload,
        responsePayload: error.payload || { error: error.message }
      })
      await upsertMoneyoneSession({
        loanId,
        userId,
        mobileNumber: mobile,
        email,
        consentHandle: String(requestPayload.consentHandle || '').trim() || null,
        consentId: String(requestPayload.consentId || '').trim() || null,
        sessionId: String(requestPayload.sessionId || '').trim() || null,
        fiRequestId: String(requestPayload.fiRequestId || '').trim() || null,
        status: 'FAILED',
        lastEventType: 'FI_DATA_FAILED',
        lastEventStatus: 'FAILED',
        source: 'FI_DATA',
        requestPayload,
        responsePayload: error.payload || { error: error.message }
      })
      return res.status(error.statusCode || 500).json({
        success: false,
        message: error.message || 'Failed to fetch financial data',
        error: error.payload || null
      })
    }
  })

  app.delete('/api/moneyone/fi-data', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {}
    try {
      const payload = await callMoneyoneApi({
        endpointPath: MONEYONE_FI_DATA_PATH,
        method: 'DELETE',
        body
      })
      return res.json({ success: true, message: 'Financial data deleted successfully', data: payload })
    } catch (error) {
      return res.status(error.statusCode || 500).json({
        success: false,
        message: error.message || 'Failed to delete financial data',
        error: error.payload || null
      })
    }
  })

  app.get('/api/moneyone/session-status', async (req, res) => {
    const loanId = String(req.query?.loanId || '').trim()
    const consentHandle = String(req.query?.consentHandle || '').trim()
    const consentId = String(req.query?.consentId || '').trim()
    const sessionId = String(req.query?.sessionId || '').trim()
    const fiRequestId = String(req.query?.fiRequestId || '').trim()
    const mobile = String(req.query?.mobile || '').trim()
    const userId = req.query?.userId ? Number(req.query.userId) : null

    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
    res.set('Pragma', 'no-cache')
    res.set('Expires', '0')
    res.set('Surrogate-Control', 'no-store')

    const conditions = []
    const params = []
    if (loanId) {
      conditions.push('loan_id = ?')
      params.push(loanId)
    }
    if (consentHandle) {
      // Some providers/frontends send the same token as consentHandle while
      // we persist it under session_id. Match both for resilient polling.
      conditions.push('(consent_handle = ? OR session_id = ?)')
      params.push(consentHandle, consentHandle)
    }
    if (consentId) {
      conditions.push('consent_id = ?')
      params.push(consentId)
    }
    if (sessionId) {
      conditions.push('session_id = ?')
      params.push(sessionId)
    }
    if (fiRequestId) {
      conditions.push('fi_request_id = ?')
      params.push(fiRequestId)
    }
    if (Number.isFinite(userId)) {
      conditions.push('user_id = ?')
      params.push(userId)
    }
    if (mobile) {
      conditions.push('mobile_number = ?')
      params.push(mobile)
    }

    if (!conditions.length) {
      return res.status(400).json({ success: false, message: 'At least one lookup parameter is required' })
    }

    try {
      const rows = await db.query(
        `SELECT *
         FROM moneyone_sessions
         WHERE ${conditions.join(' OR ')}
         ORDER BY updated_at DESC, id DESC
         LIMIT 1`,
        params
      )
      if (!rows.length) {
        return res.status(404).json({ success: false, message: 'Consent session not found' })
      }
      return res.json({ success: true, session: rows[0] })
    } catch (error) {
      return res.status(500).json({ success: false, message: 'Failed to fetch consent session status', error: error.message })
    }
  })
}

module.exports = {
  registerMoneyoneRoutes
}
