/**
 * Eligibility routes.
 *
 * Purpose:
 * - serve stored bureau reports to admins/frontends
 * - execute the full `/api/check-eligibility` decision flow
 *
 * Notes:
 * - routes are registered against the existing Express app
 * - all helpers are injected from `server.js` to keep this file focused on flow
 * - response contracts are preserved exactly
 */

function registerEligibilityRoutes(app, deps) {
  const {
    db,
    fetchImpl,
    normalizePan,
    verifyPanWithDigitap,
    savePanVerificationToDb,
    fetchAndStoreCrifCreditReportService,
    CRIF_API_URL,
    CRIF_CUSTOMER_ID,
    CRIF_PRODUCT_TYPE,
    CRIF_PRODUCT_VER,
    CRIF_PASSWORD,
    CRIF_USER_ID,
    CRIF_CACHE_HOURS,
    buildCrifRequestPayload,
    sanitizeCrifResponsePayloadForStorage,
    detectAndDecodeEmbeddedReport,
    findFirstNumericByKey,
    normalizeMobileForComparison,
    parseNumberLike,
    getBreRuleConfigFromDb,
    getLatestCamsSalaryProfile,
    queryWebhookDb,
    parseJsonObject,
    buildCamsProcessedDataModel,
    buildCamsSalaryProfile,
    ACTIVE_BRE_ENGINE_VERSION,
    getRecentCamsSalarySignal,
    getUserSalaryHint,
    deriveCrifUnderwritingSignals,
    buildFinncubeUnderwritingSnapshot,
    findActiveBrePass,
    applyBrePassToUnderwritingSnapshot,
    applyBrePassToDecision,
    normalizeFinalOfferDecision,
    noteBrePassUsage,
    evaluateEligibilityDecision,
    insertOfferDecisionAuditLog
  } = deps
  const { getPanBlacklistStatus } = require('../services/panBlacklistService')

  const PAN_BLACKLIST_REJECTION_MESSAGE = 'Thank you. We are unable to continue with this application at the moment.'

  function buildAaPendingCurrentOfferDecision({ sourceContext = 'unknown' } = {}) {
    const processingMessage = 'Your bank data is being verified. This usually takes a few seconds.'
    return {
      approved: false,
      isEligible: false,
      amount: 0,
      offeredAmount: 0,
      decisionStatus: 'PENDING',
      ruleCode: 'AA_PENDING',
      reason: 'Waiting for AA data before final offer',
      displayReason: processingMessage,
      decisionExplanationTitle: 'Verifying bank data',
      decisionExplanation: processingMessage,
      decisionMethod: 'PENDING_AA',
      decisionSignalSummary: `AA salary verification is still pending for ${sourceContext}.`,
      segmentCode: null,
      productCode: null,
      pricing: null,
      maxTenureDays: null,
      salaryAmount: null,
      salarySource: null,
      salaryDetectionMode: null
    }
  }

  function normalizeOfferDecisionSafely(decision = {}, context = {}) {
    const normalizedDecision = decision && typeof decision === 'object' ? decision : {}
    try {
      if (typeof normalizeFinalOfferDecision === 'function') {
        return normalizeFinalOfferDecision(normalizedDecision, context)
      }
      const rawAmount = Number(normalizedDecision?.amount ?? normalizedDecision?.offeredAmount ?? 0)
      const amount = Number.isFinite(rawAmount) && rawAmount > 0 ? rawAmount : 0
      const approved = Boolean(normalizedDecision?.approved) && amount > 0
      return {
        ...normalizedDecision,
        approved,
        isEligible: approved,
        amount,
        offeredAmount: amount,
        decisionStatus: approved
          ? 'APPROVED'
          : (String(normalizedDecision?.decisionStatus || '').trim().toUpperCase() || 'DECLINED'),
        decisionExplanationTitle: normalizedDecision.decisionExplanationTitle || null,
        decisionExplanation: normalizedDecision.decisionExplanation
          || normalizedDecision.reason
          || 'Could not evaluate current offer right now',
        decisionMethod: normalizedDecision.decisionMethod || 'RULE_EVALUATION',
        decisionSignalSummary: normalizedDecision.decisionSignalSummary || null,
        manualSalaryAccountMessage: String(context?.underwritingSnapshot?.manualSalaryAccountMessage || '').trim() || null,
        fallbackFromAaToCrif: Boolean(context?.underwritingSnapshot?.fallbackFromAaToCrif),
        maxAllowedLoanAmount: normalizedDecision.maxAllowedLoanAmount || null
      }
    } catch (error) {
      console.error('Current offer normalization error:', error.message)
      const rawAmount = Number(normalizedDecision?.amount ?? normalizedDecision?.offeredAmount ?? 0)
      const amount = Number.isFinite(rawAmount) && rawAmount > 0 ? rawAmount : 0
      const approved = Boolean(normalizedDecision?.approved) && amount > 0
      return {
        ...normalizedDecision,
        approved,
        isEligible: approved,
        amount,
        offeredAmount: amount,
        decisionStatus: approved
          ? 'APPROVED'
          : (String(normalizedDecision?.decisionStatus || '').trim().toUpperCase() || 'DECLINED')
      }
    }
  }

  async function rejectIfPanBlacklisted(panNumber, res) {
    const status = await getPanBlacklistStatus(db, panNumber)
    if (status.exists && status.isBlacklisted) {
      res.status(403).json({
        success: false,
        message: PAN_BLACKLIST_REJECTION_MESSAGE
      })
      return true
    }
    return false
  }

  app.get('/api/credit-bureau-report/:id', async (req, res) => {
    const checkId = Number(req.params.id)
    if (!Number.isFinite(checkId) || checkId <= 0) {
      return res.status(400).json({ success: false, message: 'Valid credit bureau check id is required' })
    }

    try {
      const htmlRows = await db.query(
        `SELECT report_content
         FROM credit_bureau_reports
         WHERE credit_bureau_check_id = ?
           AND report_type = 'html'
         ORDER BY id DESC
         LIMIT 1`,
        [checkId]
      )

      if (htmlRows.length && htmlRows[0].report_content) {
        const rows = await db.query(
          `SELECT id, inquiry_ref_no
           FROM credit_bureau_checks
           WHERE id = ?
           LIMIT 1`,
          [checkId]
        )
        if (!rows.length) {
          return res.status(404).json({ success: false, message: 'Credit bureau report not found' })
        }
        const row = rows[0]
        const download = String(req.query.download || '').trim() === '1'
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="crif-report-${row.inquiry_ref_no || row.id}.html"`)
        return res.send(htmlRows[0].report_content)
      }

      const rows = await db.query(
        `SELECT id, pan_number, inquiry_ref_no, decoded_report_type, decoded_report_content
         FROM credit_bureau_checks
         WHERE id = ?
         LIMIT 1`,
        [checkId]
      )
      if (!rows.length) {
        return res.status(404).json({ success: false, message: 'Credit bureau report not found' })
      }

      const row = rows[0]
      const download = String(req.query.download || '').trim() === '1'

      if (row.decoded_report_type === 'pdf' && row.decoded_report_content) {
        res.setHeader('Content-Type', 'application/pdf')
        res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="crif-report-${row.inquiry_ref_no || row.id}.pdf"`)
        return res.send(row.decoded_report_content)
      }

      return res.status(404).json({ success: false, message: 'Decoded report content not available for this bureau check' })
    } catch (error) {
      return res.status(500).json({ success: false, message: 'Unable to load credit bureau report', error: error.message })
    }
  })

  app.post('/api/check-eligibility', async (req, res) => {
    const { userId, aadhaar, pan, mobile } = req.body
    try {
      const panNumber = normalizePan(pan || '')
      if (!panNumber) {
        return res.status(400).json({ success: false, message: 'PAN is required' })
      }
      if (await rejectIfPanBlacklisted(panNumber, res)) {
        return undefined
      }

      const panRows = await db.query(
        `SELECT *
         FROM pan_details
         WHERE user_id = ? OR pan = ?
         ORDER BY verified_at DESC, id DESC
         LIMIT 1`,
        [userId || null, panNumber]
      )
      let panData = panRows[0] || {}
      if (!panRows.length) {
        const panVerification = await verifyPanWithDigitap(panNumber, mobile)
        if (!panVerification.isValid) {
          return res.status(400).json({
            success: false,
            message: 'PAN verification failed before CRIF check',
            panCheck: panVerification.responseJson || null
          })
        }
        panData = panVerification.responseJson.result || {}
        await savePanVerificationToDb({
          userId: Number.isFinite(userId) ? userId : null,
          mobile,
          panNumber,
          panVerification,
          sourceMobile: mobile
        })
      }

      const creditReport = await fetchAndStoreCrifCreditReportService({
        userId: userId || null,
        mobile: String(mobile || panData.mobile_number || panData.mobile || '').trim(),
        panNumber,
        panData,
        aadhaar,
        db,
        fetchImpl,
        crifConfig: {
          apiUrl: CRIF_API_URL,
          customerId: CRIF_CUSTOMER_ID,
          productType: CRIF_PRODUCT_TYPE,
          productVer: CRIF_PRODUCT_VER,
          password: CRIF_PASSWORD,
          userId: CRIF_USER_ID,
          cacheHours: CRIF_CACHE_HOURS
        },
        buildCrifRequestPayload,
        sanitizeCrifResponsePayloadForStorage,
        detectAndDecodeEmbeddedReport,
        findFirstNumericByKey,
        normalizeMobileForComparison,
        parseNumberLike
      })

      const breInput = {
        ...(creditReport || {}),
        dateOfBirth: panData?.dob || null
      }
      const breConfig = await getBreRuleConfigFromDb()
      const latestCamsProfile = await getLatestCamsSalaryProfile({
        mobileNumber: String(mobile || panData.mobile_number || panData.mobile || '').trim(),
        panNumber,
        queryWebhookDb,
        parseJsonObject,
        buildCamsProcessedDataModel,
        buildCamsSalaryProfile
      })
      const salaryMobile = String(mobile || panData.mobile_number || panData.mobile || '').trim()
      const salaryHint = typeof getUserSalaryHint === 'function' ? await getUserSalaryHint(salaryMobile) : {}
      const aaSignals = await getRecentCamsSalarySignal({
        mobileNumber: salaryMobile,
        panNumber,
        latestCamsProfile,
        queryWebhookDb,
        getLatestCamsSalaryProfile,
        parseJsonObject,
        buildCamsProcessedDataModel,
        buildCamsSalaryProfile,
        waitForMs: 45000,
        pollIntervalMs: 1500,
        hint: {
          ...(salaryHint || {}),
          customerName: String(panData?.fullname || panData?.full_name || panData?.name || '').trim() || null
        }
      })
      const crifSignals = deriveCrifUnderwritingSignals(breInput)
      const underwritingSnapshot = buildFinncubeUnderwritingSnapshot({
        creditReport: breInput,
        reqBody: req.body,
        extra: {
          ...crifSignals,
          ...aaSignals,
          hasProvidedAaAccount: Boolean(latestCamsProfile)
        }
      })
      const brePassRow = await findActiveBrePass({
        userId: userId || null,
        mobileNumber: String(mobile || panData.mobile_number || panData.mobile || '').trim(),
        panNumber,
        sourceContext: 'check_eligibility',
        engineVersion: ACTIVE_BRE_ENGINE_VERSION
      })
      const {
        underwritingSnapshot: effectiveUnderwritingSnapshot,
        appliedOverrides: brePassFeatureOverrides
      } = applyBrePassToUnderwritingSnapshot(underwritingSnapshot, brePassRow)
      const hasAaSalary = Number(aaSignals?.monthlySalary || aaSignals?.totalSalary || 0) > 0
      const shouldWaitForAa = !hasAaSalary
      let rawOfferDecision
      let shadowDecision = null
      let activeEngineVersion = ACTIVE_BRE_ENGINE_VERSION
      let offerDecision

      if (shouldWaitForAa) {
        rawOfferDecision = buildAaPendingCurrentOfferDecision({ sourceContext: 'check_eligibility' })
        offerDecision = normalizeOfferDecisionSafely(applyBrePassToDecision(rawOfferDecision, brePassRow), {
          underwritingSnapshot: effectiveUnderwritingSnapshot,
          creditScore: creditReport?.creditScore ?? null,
          salaryAmount: null,
          salarySource: null,
          salaryDetectionMode: null
        })
      } else {
        ({ decision: rawOfferDecision, shadowDecision, activeEngineVersion } = evaluateEligibilityDecision({
          creditReport: breInput,
          legacyConfig: breConfig,
          underwritingSnapshot: effectiveUnderwritingSnapshot,
          fallbackToLegacyOnInsufficientData: false
        }))
        offerDecision = normalizeOfferDecisionSafely(applyBrePassToDecision(rawOfferDecision, brePassRow), {
          underwritingSnapshot: effectiveUnderwritingSnapshot,
          creditScore: creditReport?.creditScore ?? null,
          salaryAmount: aaSignals?.monthlySalary ?? effectiveUnderwritingSnapshot?.monthlySalary ?? effectiveUnderwritingSnapshot?.totalSalary ?? null,
          salarySource: aaSignals?.salarySource || effectiveUnderwritingSnapshot?.salarySource || null,
          salaryDetectionMode: aaSignals?.salaryDetectionMode || effectiveUnderwritingSnapshot?.salaryDetectionMode || null
        })
      }
      if (brePassRow) {
        await noteBrePassUsage(brePassRow)
      }
      await insertOfferDecisionAuditLog({
        userId: null,
        mobileNumber: String(mobile || panData.mobile_number || panData.mobile || '').trim() || null,
        panNumber,
        sourceContext: 'check_eligibility',
        engineVersion: offerDecision?.engineVersion || null,
        approved: Boolean(offerDecision?.approved),
        offeredAmount: Number(offerDecision?.offeredAmount || offerDecision?.amount || 0),
        decisionStatus: offerDecision?.decisionStatus || null,
        ruleCode: offerDecision?.ruleCode || null,
        reason: offerDecision?.reason || null,
        segmentCode: offerDecision?.segment || offerDecision?.segmentCode || null,
        productCode: offerDecision?.product || offerDecision?.productCode || null,
        creditScore: creditReport?.creditScore ?? null,
        salaryAmount: aaSignals?.monthlySalary ?? effectiveUnderwritingSnapshot?.salaryAmount ?? null,
        salarySource: aaSignals?.salarySource || effectiveUnderwritingSnapshot?.salarySource || null,
        salaryDetectionMode: aaSignals?.salaryDetectionMode || null,
        underwritingSnapshot: effectiveUnderwritingSnapshot,
        decisionPayload: offerDecision,
        shadowDecisionPayload: shadowDecision || null,
        metadata: {
          route: '/api/check-eligibility',
          inquiryRefNo: creditReport?.inquiryRefNo || null,
          bureauStatus: creditReport?.bureauStatus || null,
          activeEngineVersion,
          manualSalaryAccountMessage: effectiveUnderwritingSnapshot?.manualSalaryAccountMessage || null,
          brePassApplied: Boolean(brePassRow),
          brePassId: brePassRow?.id || null,
          brePassMode: brePassRow?.pass_mode || null,
          brePassFeatureOverridesApplied: Object.keys(brePassFeatureOverrides || {}).length > 0,
          brePassFeatureOverrideFields: Object.keys(brePassFeatureOverrides || {})
        }
      })
      if (offerDecision.ruleCode === 'AGE_ABOVE_LIMIT') {
        return res.status(400).json({
          success: false,
          message: 'Your age is above the limit',
          offerRule: offerDecision
        })
      }

      const cibilScore = creditReport?.creditScore ?? null
      const offeredAmount = Number(offerDecision?.offeredAmount || offerDecision?.amount || 0)

      return res.json({
        success: true,
        message: creditReport?.fromCache ? 'Eligibility loaded from recent bureau report' : 'Eligibility checked via CRIF',
        cibil: cibilScore,
        isEligible: Boolean(offerDecision.approved),
        offeredAmount,
        offerRule: offerDecision,
        productCode: offerDecision?.product || offerDecision?.productCode || null,
        shadowOfferRule: shadowDecision || undefined,
        underwritingSignals: {
          ...effectiveUnderwritingSnapshot,
          salaryDetectionMode: aaSignals?.salaryDetectionMode || null,
          salaryCreditCountLast3Months: aaSignals?.salaryCreditCountLast3Months || 0,
          matchedMonthCount: aaSignals?.matchedMonthCount || 0,
          inferredEmployerName: aaSignals?.inferredEmployerName || null,
          salaryConfidence: aaSignals?.confidence || 'LOW',
          hasHomeLoan: Boolean(crifSignals?.hasHomeLoan),
          hasCarLoan: Boolean(crifSignals?.hasCarLoan),
          hasOtherLoan: Boolean(crifSignals?.hasOtherLoan),
          detectedLoanTypes: Array.isArray(crifSignals?.detectedLoanTypes) ? crifSignals.detectedLoanTypes : [],
          hasBureauLoanSignal: Boolean(crifSignals?.hasBureauLoanSignal)
        },
        manualSalaryAccountMessage: underwritingSnapshot.manualSalaryAccountMessage || null,
        inquiryRefNo: creditReport?.inquiryRefNo || null,
        bureauStatus: creditReport?.bureauStatus || null,
        applicantName: creditReport?.applicantName || null,
        creditReport
      })
    } catch (error) {
      return res.status(500).json({ success: false, error: error.message })
    }
  })
}

module.exports = {
  registerEligibilityRoutes
}
