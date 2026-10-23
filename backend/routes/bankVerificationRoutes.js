/**
 * Bank verification routes.
 *
 * Purpose:
 * - verify beneficiary account ownership before disbursal
 * - run penny-drop validation with the same audit trail used today
 * - keep request and response contracts unchanged while removing route bulk from `server.js`
 */

function registerBankVerificationRoutes(app, deps) {
  const {
    db,
    fetchImpl,
    SIGNZY_BANK_VERIFICATION_URL,
    SIGNZY_PENNY_DROP_URL,
    SIGNZY_BANK_VERIFICATION_AUTH_TOKEN,
    SIGNZY_PENNY_DROP_AUTH_TOKEN,
    logBankVerificationEvent,
    logBankVerificationDetails,
    insertBankVerificationLog,
    insertPennyDropLog,
    getUserByMobile,
    validateAccountAgainstCamsProfile,
    getLast4Digits,
    queryWebhookDb,
    parseJsonObject,
    buildCamsProcessedDataModel,
    buildCamsSalaryProfile,
    isPanNameMatchingAccountHolder
  } = deps

  const PLACEHOLDER_NAMES = new Set([
    'NEW USER',
    'DEMO USER',
    'CUSTOMER',
    'UNKNOWN',
    'NA',
    'N/A'
  ])

  const PENNY_DROP_COOLDOWN_DAYS = 15

  function buildPennyDropResponseFields(result = {}) {
    const bankTransfer = result?.bankTransfer || {}
    const auditTrail = result?.auditTrail || {}
    const ifscCodeData = result?.ifscCodeData || {}
    return {
      providerReferenceId: result?.signzyReferenceId || null,
      providerActive: result?.active || null,
      providerReason: result?.reason || null,
      providerNameMatch: result?.nameMatch || null,
      providerMobileMatch: result?.mobileMatch || null,
      providerNameMatchScore: result?.nameMatchScore ?? null,
      providerBankResponse: bankTransfer?.response || null,
      providerBankRrn: bankTransfer?.bankRRN || auditTrail?.value || null,
      providerBeneName: bankTransfer?.beneName || null,
      providerBeneMobile: bankTransfer?.beneMobile || null,
      providerBeneIfsc: bankTransfer?.beneIFSC || null,
      providerIfscStatus: ifscCodeData?.status || null,
      providerIfscBankName: ifscCodeData?.bankName || null,
      providerAuditNature: auditTrail?.nature || null,
      providerAuditValue: auditTrail?.value || null,
      providerAuditTimestamp: auditTrail?.timestamp || null
    }
  }

  // The provider returns the authenticated account-holder name inside
  // bankTransfer, but the exact key differs across response versions. Do not
  // fall back to a client-supplied name: that would weaken the KYC control.
  function getProviderAccountHolderName(result = {}) {
    const bankTransfer = result?.bankTransfer || {}
    return String(
      bankTransfer.beneName
      || bankTransfer.accountHolderName
      || bankTransfer.accountName
      || ''
    ).trim()
  }

  async function findRecentSuccessfulPennyDrop({ userId = null, mobileNumber = '', panNumber = '' } = {}) {
    const conditions = [`penny_drop_status IN ('VALID', 'SUCCESS')`, `created_at >= DATE_SUB(NOW(), INTERVAL ${PENNY_DROP_COOLDOWN_DAYS} DAY)`]
    const params = []

    const clientClauses = []
    if (Number.isFinite(userId)) {
      clientClauses.push('user_id = ?')
      params.push(userId)
    }
    if (mobileNumber) {
      clientClauses.push('mobile_number = ?')
      params.push(mobileNumber)
    }
    if (panNumber) {
      clientClauses.push('pan_number = ?')
      params.push(panNumber)
    }

    if (!clientClauses.length) return null

    conditions.push(`(${clientClauses.join(' OR ')})`)

    const rows = await db.query(
      `SELECT id, user_id, mobile_number, pan_number, account_number, ifsc_code, beneficiary_name, created_at
       FROM penny_drop_logs
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      params
    )

    return rows[0] || null
  }

  function isMeaningfulKycName(value) {
    const normalized = String(value || '')
      .trim()
      .replace(/\s+/g, ' ')
      .toUpperCase()
    return Boolean(normalized) && !PLACEHOLDER_NAMES.has(normalized)
  }

  function isPlaceholderIdentityValue(value) {
    const normalized = String(value || '').trim().toLowerCase()
    return !normalized || ['--', 'user', 'customer', 'unknown', 'na', 'n/a'].includes(normalized)
  }

  function isMeaningfulMobileNumber(value) {
    return /^\d{10}$/.test(String(value || '').trim())
  }

  function isMeaningfulPanNumber(value) {
    return /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(String(value || '').trim().toUpperCase())
  }

  async function resolveKycPanHolderName({ beneficiaryMobile, panNumber }) {
    const normalizedMobile = String(beneficiaryMobile || '').trim()
    const normalizedPan = String(panNumber || '').trim().toUpperCase()

    const queries = []
    if (normalizedPan) {
      queries.push({
        sql: `SELECT fullname, first_name, middle_name, last_name
              FROM pan_details
              WHERE pan = ?
              ORDER BY id DESC
              LIMIT 1`,
        params: [normalizedPan]
      })
      queries.push({
        sql: `SELECT applicant_name
              FROM credit_bureau_checks
              WHERE pan_number = ?
              ORDER BY created_at DESC, id DESC
              LIMIT 1`,
        params: [normalizedPan]
      })
      queries.push({
        sql: `SELECT full_name
              FROM users
              WHERE pan_number = ?
              ORDER BY id DESC
              LIMIT 1`,
        params: [normalizedPan]
      })
    }
    if (normalizedMobile) {
      queries.push({
        sql: `SELECT fullname, first_name, middle_name, last_name
              FROM pan_details
              WHERE mobile_number = ?
              ORDER BY id DESC
              LIMIT 1`,
        params: [normalizedMobile]
      })
      queries.push({
        sql: `SELECT applicant_name
              FROM credit_bureau_checks
              WHERE mobile_number = ?
              ORDER BY created_at DESC, id DESC
              LIMIT 1`,
        params: [normalizedMobile]
      })
      queries.push({
        sql: `SELECT full_name
              FROM users
              WHERE mobile_number = ?
              ORDER BY id DESC
              LIMIT 1`,
        params: [normalizedMobile]
      })
    }

    for (const query of queries) {
      try {
        const rows = await db.query(query.sql, query.params)
        const row = rows[0] || {}
        const candidateName = String(row.fullname || row.full_name || row.applicant_name || '').trim()
        const resolvedName = candidateName
          || [row.full_name, row.first_name, row.middle_name, row.last_name]
            .map((part) => String(part || '').trim())
            .filter(Boolean)
            .join(' ')
            .trim()
        if (isMeaningfulKycName(resolvedName)) {
          return resolvedName
        }
      } catch (error) {
        console.error('[BANK_VERIFICATION] KYC name lookup failed:', error.message)
      }
    }

    return ''
  }

  app.post('/api/verify-bank-account', async (req, res) => {
    const beneficiaryAccount = String(req.body?.beneficiaryAccount || '').replace(/\D/g, '')
    const beneficiaryIFSC = String(req.body?.beneficiaryIFSC || '').trim().toUpperCase()
    // Identity comes from the bearer token and the stored user, never the request body: otherwise a
    // caller could pick a PAN/mobile whose holder name happens to match a mule account.
    const beneficiaryMobile = String(req.userAccessToken?.mobile || '').trim()
    const beneficiaryName = String(req.body?.beneficiaryName || '').trim()
    const email = String(req.body?.email || '').trim().toLowerCase()
    const tokenUser = beneficiaryMobile ? await getUserByMobile(beneficiaryMobile) : null
    const panNumber = String(tokenUser?.pan_number || '').trim().toUpperCase()
    const kycPanHolderName = await resolveKycPanHolderName({ beneficiaryMobile, panNumber })
    const resolvedBeneficiaryName = kycPanHolderName
    if (!beneficiaryMobile || !kycPanHolderName) {
      return res.status(400).json({
        success: false,
        code: 'IDENTITY_REQUIRED',
        message: 'Please complete PAN verification before verifying your bank account.'
      })
    }
    const requestPayload = {
      beneficiaryAccount,
      beneficiaryIFSC,
      beneficiaryMobile,
      beneficiaryName: resolvedBeneficiaryName,
      email,
      nameFuzzy: 'true',
      nameMatchScore: '0.9'
    }

    if (
      !isMeaningfulMobileNumber(beneficiaryMobile)
      || isPlaceholderIdentityValue(resolvedBeneficiaryName)
      || !isMeaningfulPanNumber(panNumber)
    ) {
      await insertBankVerificationLog(req, {
        mobileNumber: beneficiaryMobile || null,
        beneficiaryName: resolvedBeneficiaryName || null,
        accountLast4: beneficiaryAccount.slice(-4) || null,
        ifscCode: beneficiaryIFSC || null,
        requestPayload,
        responsePayload: {},
        verificationStatus: 'REJECTED',
        reason: 'verified_identity_required'
      })
      return res.status(400).json({
        success: false,
        message: 'Verified mobile number, PAN, and name are required for bank verification.'
      })
    }

    logBankVerificationEvent('triggered', {
      mobile: beneficiaryMobile,
      accountNumber: beneficiaryAccount,
      ifscCode: beneficiaryIFSC
    })
    logBankVerificationDetails('hybrid_verification_request', {
      endpoint: SIGNZY_BANK_VERIFICATION_URL,
      beneficiaryAccount,
      beneficiaryIFSC,
      beneficiaryMobile,
      beneficiaryName: resolvedBeneficiaryName,
      kycPanHolderName: kycPanHolderName || null,
      email,
      requestPayload
    })

    if (beneficiaryAccount.length < 10) {
      logBankVerificationEvent('rejected', {
        mobile: beneficiaryMobile,
        accountNumber: beneficiaryAccount,
        ifscCode: beneficiaryIFSC,
        reason: 'invalid_account'
      })
      await insertBankVerificationLog(req, {
        mobileNumber: beneficiaryMobile,
        beneficiaryName: resolvedBeneficiaryName,
        accountLast4: beneficiaryAccount.slice(-4) || null,
        ifscCode: beneficiaryIFSC || null,
        requestPayload,
        responsePayload: {},
        verificationStatus: 'REJECTED',
        reason: 'invalid_account'
      })
      return res.status(400).json({ success: false, message: 'Valid beneficiary account number is required' })
    }
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(beneficiaryIFSC)) {
      logBankVerificationEvent('rejected', {
        mobile: beneficiaryMobile,
        accountNumber: beneficiaryAccount,
        ifscCode: beneficiaryIFSC,
        reason: 'invalid_ifsc'
      })
      await insertBankVerificationLog(req, {
        mobileNumber: beneficiaryMobile,
        beneficiaryName: resolvedBeneficiaryName,
        accountLast4: beneficiaryAccount.slice(-4) || null,
        ifscCode: beneficiaryIFSC || null,
        requestPayload,
        responsePayload: {},
        verificationStatus: 'REJECTED',
        reason: 'invalid_ifsc'
      })
      return res.status(400).json({ success: false, message: 'Valid 11-character IFSC code is required' })
    }

    let existingApproval = null
    try {
      const approvalRows = await db.query(
        `SELECT id, match_status, pan_holder_name, account_holder_name, reviewed_by, review_reason
         FROM bank_account_approvals
         WHERE (mobile_number = ? OR user_id = ?)
           AND account_number = ?
         ORDER BY id DESC LIMIT 1`,
        [beneficiaryMobile, tokenUser?.id || null, beneficiaryAccount]
      )
      existingApproval = approvalRows[0] || null
    } catch (approvalQueryError) {
      console.error('[BANK_VERIFICATION] Existing approval query error:', approvalQueryError.message)
    }

    if (existingApproval?.match_status === 'APPROVED') {
      const approvedMessage = 'Bank account verified and approved by admin in CRM.'
      logBankVerificationEvent('verified_by_admin', {
        mobile: beneficiaryMobile,
        accountNumber: beneficiaryAccount,
        ifscCode: beneficiaryIFSC,
        reason: approvedMessage
      })
      await insertBankVerificationLog(req, {
        mobileNumber: beneficiaryMobile,
        beneficiaryName: resolvedBeneficiaryName,
        accountLast4: beneficiaryAccount.slice(-4) || null,
        ifscCode: beneficiaryIFSC || null,
        requestPayload,
        responsePayload: { approvedByAdmin: true, existingApproval },
        verificationStatus: 'SUCCESS',
        reason: approvedMessage,
        providerReferenceId: null
      })
      return res.json({
        success: true,
        message: approvedMessage,
        approvedByAdmin: true,
        verification: { active: 'yes', reason: 'Admin Approved', approvedBy: existingApproval.reviewed_by }
      })
    }

    if (existingApproval?.match_status === 'PENDING') {
      return res.status(200).json({
        success: false,
        requiresCrmApproval: true,
        reviewStatus: 'PENDING',
        message: 'Your bank account verification is currently under review by our admin team.',
        panHolderName: existingApproval.pan_holder_name || resolvedBeneficiaryName,
        accountHolderName: existingApproval.account_holder_name || ''
      })
    }

    if (existingApproval?.match_status === 'REJECTED') {
      return res.status(400).json({
        success: false,
        message: 'Bank account verification was rejected by admin in CRM. Please use another salaried account.'
      })
    }

    const camsAccountValidation = await validateAccountAgainstCamsProfile({
      accountNumber: beneficiaryAccount,
      ifscCode: beneficiaryIFSC,
      mobileNumber: beneficiaryMobile,
      panNumber,
      getLast4Digits,
      queryWebhookDb,
      parseJsonObject,
      buildCamsProcessedDataModel,
      buildCamsSalaryProfile
    })
    if (!camsAccountValidation.valid) {
      logBankVerificationEvent('rejected', {
        mobile: beneficiaryMobile,
        accountNumber: beneficiaryAccount,
        ifscCode: beneficiaryIFSC,
        reason: 'cams_account_last4_mismatch'
      })
      await insertBankVerificationLog(req, {
        mobileNumber: beneficiaryMobile,
        beneficiaryName: resolvedBeneficiaryName,
        accountLast4: beneficiaryAccount.slice(-4) || null,
        ifscCode: beneficiaryIFSC || null,
        requestPayload,
        responsePayload: {
          expectedAccountLast4: camsAccountValidation.profile?.account_last4 || null,
          camsProfileId: camsAccountValidation.profile?.id || null
        },
        verificationStatus: 'REJECTED',
        reason: 'cams_account_last4_mismatch'
      })
      return res.status(400).json({
        success: false,
        code: 'ACCOUNT_MISMATCH',
        message: camsAccountValidation.reason
      })
    }

    if (!SIGNZY_BANK_VERIFICATION_AUTH_TOKEN) {
      logBankVerificationEvent('failed', {
        mobile: beneficiaryMobile,
        accountNumber: beneficiaryAccount,
        ifscCode: beneficiaryIFSC,
        reason: 'missing_signzy_token'
      })
      await insertBankVerificationLog(req, {
        mobileNumber: beneficiaryMobile,
        beneficiaryName,
        accountLast4: beneficiaryAccount.slice(-4) || null,
        ifscCode: beneficiaryIFSC || null,
        requestPayload,
        responsePayload: {},
        verificationStatus: 'FAILED',
        reason: 'missing_signzy_token'
      })
      return res.status(500).json({ success: false, message: 'Signzy bank verification token is not configured' })
    }

    try {
      const payload = {
        beneficiaryAccount,
        beneficiaryIFSC,
        nameFuzzy: 'true',
        nameMatchScore: '0.9'
      }

      if (beneficiaryMobile) payload.beneficiaryMobile = beneficiaryMobile
      if (resolvedBeneficiaryName) payload.beneficiaryName = resolvedBeneficiaryName

      const response = await fetchImpl(SIGNZY_BANK_VERIFICATION_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: SIGNZY_BANK_VERIFICATION_AUTH_TOKEN
        },
        body: JSON.stringify(payload)
      })

      const raw = await response.text()
      let data = {}
      try {
        data = raw ? JSON.parse(raw) : {}
      } catch (_error) {
        data = { raw }
      }

      if (!response.ok) {
        const message = data?.message || data?.error || data?.result?.reason || `Bank verification failed with HTTP ${response.status}`
        logBankVerificationEvent('failed', {
          mobile: beneficiaryMobile,
          accountNumber: beneficiaryAccount,
          ifscCode: beneficiaryIFSC,
          httpStatus: response.status,
          reason: message
        })
        logBankVerificationDetails('hybrid_verification_failure', {
          endpoint: SIGNZY_BANK_VERIFICATION_URL,
          statusCode: response.status,
          requestPayload,
          responsePayload: data
        })
        await insertBankVerificationLog(req, {
          mobileNumber: beneficiaryMobile,
          beneficiaryName,
          accountLast4: beneficiaryAccount.slice(-4) || null,
          ifscCode: beneficiaryIFSC || null,
          requestPayload,
          responsePayload: data,
          verificationStatus: 'FAILED',
          reason: message,
          providerReferenceId: data?.result?.signzyReferenceId || null
        })
        return res.status(response.status).json({ success: false, message, details: data })
      }

      const result = data?.result || {}
      const isActive = String(result.active || '').toLowerCase() === 'yes'
      const reason = result.reason || 'Verification completed'
      const accountHolderName = getProviderAccountHolderName(result)
      logBankVerificationDetails('hybrid_verification_response', {
        endpoint: SIGNZY_BANK_VERIFICATION_URL,
        statusCode: response.status,
        requestPayload,
        responseSummary: {
          active: result.active,
          reason,
          signzyReferenceId: result.signzyReferenceId,
          nameMatch: result.nameMatch,
          nameMatchScore: result.nameMatchScore,
          accountHolderName,
          bankRRN: result?.bankTransfer?.bankRRN || result?.auditTrail?.value || null,
          beneIFSC: result?.bankTransfer?.beneIFSC || null
        },
        responsePayload: data
      })

      if (!isActive) {
        const inactiveMessage = 'The account no is not active.'
        logBankVerificationEvent('failed', {
          mobile: beneficiaryMobile,
          accountNumber: beneficiaryAccount,
          ifscCode: beneficiaryIFSC,
          httpStatus: response.status,
          reason: inactiveMessage
        })
        await insertBankVerificationLog(req, {
          mobileNumber: beneficiaryMobile,
          beneficiaryName,
          accountLast4: beneficiaryAccount.slice(-4) || null,
          ifscCode: beneficiaryIFSC || null,
          requestPayload,
          responsePayload: data,
          verificationStatus: 'FAILED',
          reason: inactiveMessage,
          providerReferenceId: result.signzyReferenceId || null
        })
        return res.status(400).json({
          success: false,
          message: inactiveMessage,
          verification: result
        })
      }

      if (!isPanNameMatchingAccountHolder(resolvedBeneficiaryName, accountHolderName)) {
        try {
          await db.execute(
            `INSERT INTO bank_account_approvals
             (user_id, mobile_number, pan_number, account_number, account_last4, ifsc_code, pan_holder_name, account_holder_name, match_status, review_reason, notes)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 'NAME_MISMATCH', ?)
             ON DUPLICATE KEY UPDATE
               user_id = COALESCE(VALUES(user_id), user_id),
               pan_number = COALESCE(VALUES(pan_number), pan_number),
               ifsc_code = VALUES(ifsc_code),
               pan_holder_name = VALUES(pan_holder_name),
               account_holder_name = VALUES(account_holder_name),
               match_status = 'PENDING',
               review_reason = 'NAME_MISMATCH',
               notes = VALUES(notes),
               updated_at = CURRENT_TIMESTAMP`,
            [
              tokenUser?.id || null,
              beneficiaryMobile,
              panNumber || null,
              beneficiaryAccount,
              beneficiaryAccount.slice(-4),
              beneficiaryIFSC,
              resolvedBeneficiaryName,
              accountHolderName,
              `Penny drop active. Name on PAN: ${resolvedBeneficiaryName}, Name on Bank: ${accountHolderName}`
            ]
          )
        } catch (approvalInsertErr) {
          console.error('[BANK_VERIFICATION] Failed to insert bank_account_approvals:', approvalInsertErr.message)
        }

        const mismatchMessage = `PAN holder name (${resolvedBeneficiaryName}) does not match account holder name (${accountHolderName}). Bank verification has been held for CRM review.`
        logBankVerificationDetails('pan_name_match_failure', {
          panHolderName: resolvedBeneficiaryName,
          requestedName: beneficiaryName || null,
          kycPanHolderName: kycPanHolderName || null,
          accountHolderName,
          matchRule: 'held_for_crm_review'
        })
        logBankVerificationEvent('under_review', {
          mobile: beneficiaryMobile,
          accountNumber: beneficiaryAccount,
          ifscCode: beneficiaryIFSC,
          httpStatus: response.status,
          reason: mismatchMessage
        })
        await insertBankVerificationLog(req, {
          mobileNumber: beneficiaryMobile,
          beneficiaryName: resolvedBeneficiaryName,
          accountLast4: beneficiaryAccount.slice(-4) || null,
          ifscCode: beneficiaryIFSC || null,
          requestPayload,
          responsePayload: data,
          verificationStatus: 'UNDER_REVIEW',
          reason: mismatchMessage,
          providerReferenceId: result.signzyReferenceId || null
        })
        return res.status(200).json({
          success: false,
          requiresCrmApproval: true,
          reviewStatus: 'PENDING',
          message: mismatchMessage,
          panHolderName: resolvedBeneficiaryName,
          accountHolderName,
          verification: result
        })
      }

      try {
        await db.execute(
          `INSERT INTO bank_account_approvals
           (user_id, mobile_number, pan_number, account_number, account_last4, ifsc_code, pan_holder_name, account_holder_name, match_status, review_reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'APPROVED', 'AUTO_MATCH')
           ON DUPLICATE KEY UPDATE
             user_id = COALESCE(VALUES(user_id), user_id),
             pan_number = COALESCE(VALUES(pan_number), pan_number),
             ifsc_code = VALUES(ifsc_code),
             pan_holder_name = VALUES(pan_holder_name),
             account_holder_name = VALUES(account_holder_name),
             match_status = 'APPROVED',
             review_reason = 'AUTO_MATCH',
             updated_at = CURRENT_TIMESTAMP`,
          [
            tokenUser?.id || null,
            beneficiaryMobile,
            panNumber || null,
            beneficiaryAccount,
            beneficiaryAccount.slice(-4),
            beneficiaryIFSC,
            resolvedBeneficiaryName,
            accountHolderName
          ]
        )
      } catch (_e) {}

      const finalMessage = 'Bank account verified successfully.'

      logBankVerificationEvent('verified', {
        mobile: beneficiaryMobile,
        accountNumber: beneficiaryAccount,
        ifscCode: beneficiaryIFSC,
        httpStatus: response.status,
        reason: finalMessage
      })
      await insertBankVerificationLog(req, {
        mobileNumber: beneficiaryMobile,
        beneficiaryName: resolvedBeneficiaryName,
        accountLast4: beneficiaryAccount.slice(-4) || null,
        ifscCode: beneficiaryIFSC || null,
        requestPayload,
        responsePayload: data,
        verificationStatus: 'SUCCESS',
        reason: finalMessage,
        providerReferenceId: result.signzyReferenceId || null
      })

      return res.json({
        success: true,
        message: finalMessage,
        verification: result
      })
    } catch (error) {
      logBankVerificationEvent('failed', {
        mobile: beneficiaryMobile,
        accountNumber: beneficiaryAccount,
        ifscCode: beneficiaryIFSC,
        reason: error.message
      })
      await insertBankVerificationLog(req, {
        mobileNumber: beneficiaryMobile,
        beneficiaryName: resolvedBeneficiaryName,
        accountLast4: beneficiaryAccount.slice(-4) || null,
        ifscCode: beneficiaryIFSC || null,
        requestPayload,
        responsePayload: { error: error.message },
        verificationStatus: 'FAILED',
        reason: error.message
      })
      return res.status(500).json({ success: false, message: 'Bank verification request failed', error: error.message })
    }
  })

  app.post('/api/penny-drop', async (req, res) => {
    const beneficiaryAccount = String(req.body?.beneficiaryAccount || '').replace(/\D/g, '')
    const beneficiaryIFSC = String(req.body?.beneficiaryIFSC || '').trim().toUpperCase()
    // Identity comes from the bearer token and the stored user; the name sent to the bank and
    // compared against the account holder is the KYC (PAN) name, never a client-supplied one.
    const beneficiaryMobile = String(req.userAccessToken?.mobile || '').trim()
    const email = String(req.body?.email || '').trim().toLowerCase()
    const linkedUser = beneficiaryMobile ? await getUserByMobile(beneficiaryMobile) : null
    const panNumber = String(linkedUser?.pan_number || '').trim().toUpperCase() || null
    const beneficiaryName = await resolveKycPanHolderName({ beneficiaryMobile, panNumber })
    const userId = linkedUser?.id || null
    const userValidationStatus = linkedUser ? 'VALID_USER' : 'INVALID_USER'
    const nameMatchScore = '0.9'
    const requestPayload = {
      beneficiaryAccount,
      beneficiaryIFSC,
      beneficiaryMobile,
      beneficiaryName,
      email,
      nameFuzzy: 'true',
      nameMatchScore
    }

    if (
      !isMeaningfulMobileNumber(beneficiaryMobile)
      || isPlaceholderIdentityValue(beneficiaryName)
      || !isMeaningfulPanNumber(panNumber || '')
    ) {
      await insertPennyDropLog(req, {
        userId: null,
        mobileNumber: beneficiaryMobile || null,
        panNumber: panNumber || null,
        accountNumber: beneficiaryAccount || null,
        ifscCode: beneficiaryIFSC || null,
        beneficiaryName: beneficiaryName || null,
        email,
        userValidationStatus: 'INVALID_USER',
        pennyDropStatus: 'INVALID',
        failureStage: 'IDENTITY_VALIDATION',
        reason: 'Verified mobile number, PAN, and name are required for penny drop',
        requestPayload,
        responsePayload: {}
      })
      return res.status(400).json({
        success: false,
        code: 'IDENTITY_REQUIRED',
        message: 'Verified mobile number, PAN, and name are required for penny drop'
      })
    }

    try {
      const recentSuccessfulPennyDrop = await findRecentSuccessfulPennyDrop({
        userId,
        mobileNumber: beneficiaryMobile,
        panNumber
      })

      // Only skip the provider call when this exact account was already verified; a different
      // account must go through the full penny drop and name check.
      const isSameVerifiedAccount = recentSuccessfulPennyDrop
        && String(recentSuccessfulPennyDrop.account_number || '').replace(/\D/g, '') === beneficiaryAccount
        && String(recentSuccessfulPennyDrop.ifsc_code || '').trim().toUpperCase() === beneficiaryIFSC
      if (recentSuccessfulPennyDrop && isSameVerifiedAccount) {
        const recentCreatedAt = new Date(recentSuccessfulPennyDrop.created_at)
        const recentCreatedAtMs = Number.isNaN(recentCreatedAt.getTime()) ? null : recentCreatedAt.getTime()
        const elapsedDays = recentCreatedAtMs
          ? Math.max(0, Math.floor((Date.now() - recentCreatedAtMs) / (24 * 60 * 60 * 1000)))
          : 0
        const safeDaysLeft = Math.max(0, PENNY_DROP_COOLDOWN_DAYS - elapsedDays)
        const cooldownMessage = safeDaysLeft > 0
          ? `Penny drop is already done for this client. Proceeding without a new penny drop call.`
          : 'Penny drop is already done for this client. Proceeding without a new penny drop call.'

        logBankVerificationEvent('penny_drop_skipped_recent_success', {
          mobile: beneficiaryMobile,
          accountNumber: beneficiaryAccount,
          ifscCode: beneficiaryIFSC,
          reason: cooldownMessage
        })
        logBankVerificationDetails('penny_drop_recent_success_skip', {
          userId,
          mobileNumber: beneficiaryMobile,
          panNumber,
          recentSuccessfulPennyDrop
        })

        await insertPennyDropLog(req, {
          userId,
          mobileNumber: beneficiaryMobile,
          panNumber,
          accountNumber: beneficiaryAccount || null,
          ifscCode: beneficiaryIFSC || null,
          beneficiaryName,
          email,
          userValidationStatus,
          pennyDropStatus: 'VALID',
          failureStage: null,
          reason: cooldownMessage,
          providerReferenceId: null,
          requestPayload,
          responsePayload: {
            recentSuccessfulPennyDrop,
            skippedProviderCall: true
          }
        })

        return res.json({
          success: true,
          pennyDropStatus: 'VALID',
          alreadyCompleted: true,
          skippedProviderCall: true,
          message: cooldownMessage,
          cooldownDays: PENNY_DROP_COOLDOWN_DAYS,
          cooldownRemainingDays: safeDaysLeft,
          lastSuccessfulPennyDropAt: recentSuccessfulPennyDrop.created_at || null
        })
      }
    } catch (error) {
      console.error('[BANK_VERIFICATION] penny-drop cooldown lookup failed:', error.message)
    }

    logBankVerificationEvent('penny_drop_triggered', {
      mobile: beneficiaryMobile,
      accountNumber: beneficiaryAccount,
      ifscCode: beneficiaryIFSC
    })
    logBankVerificationDetails('penny_drop_request', {
      endpoint: SIGNZY_PENNY_DROP_URL,
      beneficiaryAccount,
      beneficiaryIFSC,
      beneficiaryMobile,
      beneficiaryName,
      email,
      requestPayload
    })

    if (!beneficiaryAccount || !beneficiaryIFSC) {
      await insertPennyDropLog(req, {
        userId,
        mobileNumber: beneficiaryMobile,
        panNumber,
        accountNumber: beneficiaryAccount || null,
        ifscCode: beneficiaryIFSC || null,
        beneficiaryName,
        email,
        userValidationStatus,
        pennyDropStatus: 'INVALID',
        failureStage: 'INPUT_VALIDATION',
        reason: 'Account number and IFSC are required for penny drop',
        requestPayload,
        responsePayload: {}
      })
      return res.status(400).json({ success: false, message: 'Account number and IFSC are required for penny drop' })
    }

    const camsAccountValidation = await validateAccountAgainstCamsProfile({
      accountNumber: beneficiaryAccount,
      ifscCode: beneficiaryIFSC,
      mobileNumber: beneficiaryMobile,
      panNumber,
      getLast4Digits,
      queryWebhookDb,
      parseJsonObject,
      buildCamsProcessedDataModel,
      buildCamsSalaryProfile
    })
    if (!camsAccountValidation.valid) {
      await insertPennyDropLog(req, {
        userId,
        mobileNumber: beneficiaryMobile,
        panNumber,
        accountNumber: beneficiaryAccount || null,
        ifscCode: beneficiaryIFSC || null,
        beneficiaryName,
        email,
        userValidationStatus,
        pennyDropStatus: 'INVALID',
        failureStage: 'ACCOUNT_MATCH',
        reason: camsAccountValidation.reason,
        requestPayload,
        responsePayload: {
          expectedAccountLast4: camsAccountValidation.profile?.account_last4 || null,
          camsProfileId: camsAccountValidation.profile?.id || null
        }
      })
      return res.status(400).json({
        success: false,
        code: 'ACCOUNT_MISMATCH',
        message: camsAccountValidation.reason
      })
    }

    if (!SIGNZY_PENNY_DROP_AUTH_TOKEN) {
      await insertPennyDropLog(req, {
        userId,
        mobileNumber: beneficiaryMobile,
        panNumber,
        accountNumber: beneficiaryAccount || null,
        ifscCode: beneficiaryIFSC || null,
        beneficiaryName,
        email,
        userValidationStatus,
        pennyDropStatus: 'INVALID',
        failureStage: 'CONFIGURATION',
        reason: 'Signzy penny drop token is not configured',
        requestPayload,
        responsePayload: {}
      })
      return res.status(500).json({ success: false, message: 'Signzy penny drop token is not configured' })
    }

    try {
      const pennyDropPayload = {
        beneficiaryAccount,
        beneficiaryIFSC,
        beneficiaryName,
        nameFuzzy: 'true',
        nameMatchScore
      }

      if (beneficiaryMobile) pennyDropPayload.beneficiaryMobile = beneficiaryMobile
      if (email) pennyDropPayload.email = email

      const pennyDropResponse = await fetchImpl(SIGNZY_PENNY_DROP_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: SIGNZY_PENNY_DROP_AUTH_TOKEN
        },
        body: JSON.stringify(pennyDropPayload)
      })
      const pennyDropRaw = await pennyDropResponse.text()
      let pennyDropData = {}
      try {
        pennyDropData = pennyDropRaw ? JSON.parse(pennyDropRaw) : {}
      } catch (_error) {
        pennyDropData = { raw: pennyDropRaw }
      }

      if (!pennyDropResponse.ok) {
        const pennyDropMessage = pennyDropData?.message || pennyDropData?.error || pennyDropData?.result?.reason || `Penny drop failed with HTTP ${pennyDropResponse.status}`
        logBankVerificationEvent('penny_drop_failed', {
          mobile: beneficiaryMobile,
          accountNumber: beneficiaryAccount,
          ifscCode: beneficiaryIFSC,
          httpStatus: pennyDropResponse.status,
          reason: pennyDropMessage
        })
        logBankVerificationDetails('penny_drop_failure', {
          endpoint: SIGNZY_PENNY_DROP_URL,
          statusCode: pennyDropResponse.status,
          requestPayload,
          responsePayload: pennyDropData
        })
        await insertBankVerificationLog(req, {
          mobileNumber: beneficiaryMobile,
          beneficiaryName,
          accountLast4: beneficiaryAccount.slice(-4) || null,
          ifscCode: beneficiaryIFSC || null,
          requestPayload,
          responsePayload: { pennyDrop: pennyDropData },
          verificationStatus: 'FAILED',
          reason: pennyDropMessage,
          providerReferenceId: pennyDropData?.result?.signzyReferenceId || null
        })
        await insertPennyDropLog(req, {
          userId,
          mobileNumber: beneficiaryMobile,
          panNumber,
          accountNumber: beneficiaryAccount,
          ifscCode: beneficiaryIFSC,
          beneficiaryName,
          email,
          userValidationStatus,
          pennyDropStatus: 'INVALID',
          failureStage: 'PROVIDER_HTTP',
          reason: pennyDropMessage,
          ...buildPennyDropResponseFields(pennyDropData?.result || {}),
          requestPayload,
          responsePayload: pennyDropData
        })
        return res.status(pennyDropResponse.status).json({ success: false, message: pennyDropMessage, pennyDrop: pennyDropData?.result || null })
      }

      const pennyDropResult = pennyDropData?.result || {}
      const pennyDropResponseFields = buildPennyDropResponseFields(pennyDropResult)
      const pennyDropAccountActive = String(pennyDropResult.active || '').toLowerCase() === 'yes'
      const pennyDropHolderName = getProviderAccountHolderName(pennyDropResult)
      let isBankAccountApprovedByAdmin = false
      try {
        const approvalCheck = await db.query(
          `SELECT match_status FROM bank_account_approvals
           WHERE (mobile_number = ? OR user_id = ?) AND account_number = ?
           ORDER BY id DESC LIMIT 1`,
          [beneficiaryMobile, userId || null, beneficiaryAccount]
        )
        isBankAccountApprovedByAdmin = approvalCheck[0]?.match_status === 'APPROVED'
      } catch (_e) {}
      const pennyDropNameMatched = Boolean(pennyDropHolderName) && (
        isPanNameMatchingAccountHolder(beneficiaryName, pennyDropHolderName) || isBankAccountApprovedByAdmin
      )
      const pennyDropActive = pennyDropAccountActive && pennyDropNameMatched
      const finalMessage = pennyDropActive
        ? 'Penny drop completed successfully.'
        : pennyDropAccountActive
          ? "PAN holder's name is not matching with the account holder name."
          : (pennyDropResult.reason || 'Penny drop failed')
      if (pennyDropAccountActive && !pennyDropNameMatched) {
        logBankVerificationDetails('penny_drop_name_match_failure', {
          panHolderName: beneficiaryName,
          accountHolderName: pennyDropHolderName || null,
          matchRule: 'all_words_min_two'
        })
      }
      logBankVerificationDetails('penny_drop_response', {
        endpoint: SIGNZY_PENNY_DROP_URL,
        statusCode: pennyDropResponse.status,
        requestPayload,
        responseSummary: {
          active: pennyDropResult.active,
          reason: pennyDropResult.reason,
          signzyReferenceId: pennyDropResult.signzyReferenceId,
          bankRRN: pennyDropResult?.bankTransfer?.bankRRN || pennyDropResult?.auditTrail?.value || null,
          beneficiaryName: pennyDropResult?.bankTransfer?.beneName || null,
          beneficiaryIFSC: pennyDropResult?.bankTransfer?.beneIFSC || null,
          bankResponse: pennyDropResult?.bankTransfer?.response || null
        },
        responsePayload: pennyDropData
      })

      logBankVerificationEvent(pennyDropActive ? 'penny_drop_verified' : 'penny_drop_failed', {
        mobile: beneficiaryMobile,
        accountNumber: beneficiaryAccount,
        ifscCode: beneficiaryIFSC,
        httpStatus: pennyDropResponse.status,
        reason: finalMessage
      })
      await insertBankVerificationLog(req, {
        mobileNumber: beneficiaryMobile,
        beneficiaryName,
        accountLast4: beneficiaryAccount.slice(-4) || null,
        ifscCode: beneficiaryIFSC || null,
        requestPayload,
        responsePayload: { pennyDrop: pennyDropData },
        verificationStatus: pennyDropActive ? 'SUCCESS' : 'FAILED',
        reason: finalMessage,
        providerReferenceId: pennyDropResult.signzyReferenceId || null
      })
      await insertPennyDropLog(req, {
        userId,
        mobileNumber: beneficiaryMobile,
        panNumber,
        accountNumber: beneficiaryAccount,
        ifscCode: beneficiaryIFSC,
        beneficiaryName,
        email,
        userValidationStatus,
        pennyDropStatus: pennyDropActive ? 'VALID' : 'INVALID',
        failureStage: pennyDropActive ? null : (pennyDropAccountActive ? 'NAME_MATCH' : 'PROVIDER_RESPONSE'),
        reason: finalMessage,
        ...pennyDropResponseFields,
        requestPayload,
        responsePayload: pennyDropData
      })

      if (!pennyDropActive) {
        return res.status(400).json({ success: false, message: finalMessage, pennyDrop: pennyDropResult })
      }

      return res.json({ success: true, message: finalMessage, pennyDrop: pennyDropResult })
    } catch (error) {
      logBankVerificationEvent('penny_drop_failed', {
        mobile: beneficiaryMobile,
        accountNumber: beneficiaryAccount,
        ifscCode: beneficiaryIFSC,
        reason: error.message
      })
      await insertBankVerificationLog(req, {
        mobileNumber: beneficiaryMobile,
        beneficiaryName,
        accountLast4: beneficiaryAccount.slice(-4) || null,
        ifscCode: beneficiaryIFSC || null,
        requestPayload,
        responsePayload: { error: error.message },
        verificationStatus: 'FAILED',
        reason: error.message
      })
      await insertPennyDropLog(req, {
        userId,
        mobileNumber: beneficiaryMobile,
        panNumber,
        accountNumber: beneficiaryAccount || null,
        ifscCode: beneficiaryIFSC || null,
        beneficiaryName,
        email,
        userValidationStatus,
        pennyDropStatus: 'INVALID',
        failureStage: 'SERVER_EXCEPTION',
        reason: error.message,
        requestPayload,
        responsePayload: { error: error.message }
      })
      return res.status(500).json({ success: false, message: 'Penny drop request failed', error: error.message })
    }
  })
}

module.exports = {
  registerBankVerificationRoutes
}
