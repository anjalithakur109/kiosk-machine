/**
 * Loan and payment routes.
 *
 * Purpose:
 * - serve repayment summaries
 * - create payment requests and handle PayU callbacks
 * - accept the older apply-loan flow used by some clients
 *
 * Route contracts are kept unchanged while logic moves out of `server.js`.
 */

const crypto = require('crypto')
const { namesMatch } = require('../services/identityNameMatch')
const { checkAadhaarIdentity, panAadhaarMatches } = require('../services/aadhaarIdentityGuard')
const { createLoanLedgerService, computeReducingBalanceOutstanding } = require('../services/loanLedgerService')
const { createBankTransferService } = require('../services/bankTransferService')

function registerLoanRoutes(app, deps) {
  const {
    db,
    faceMatchService = null,
    promoteSelfieToPermanentStorage,
    formatPayuAmount,
    buildPayuHash,
    verifyPayuResponseHash,
    upsertPaymentTransaction,
    PAYU_KEY,
    PAYU_SALT,
    PAYU_PAYMENT_URL,
    PAYU_CALLBACK_BASE_URL,
    PAYU_SUCCESS_REDIRECT_URL,
    PAYU_FAILURE_REDIRECT_URL,
    resolveKioskId,
    EMAIL_REGEX,
    normalizePan,
    createLoanReferenceId,
    fetchEAadhaarFromSignzy,
    parseEAadhaarResult,
    upsertEAadhaarVerification,
    buildLoanFinancials,
    buildSanctionLetterContent,
    DEFAULT_PENAL_INTEREST_RATE,
    attemptSanctionEmailForLoan,
    scheduleSanctionEmailRetry,
    createAadhaarEsignUrlViaSignzy,
    fetchAadhaarEsignDataViaSignzy,
    getVoucherOrderByLoanId,
    normalizeVoucherOrderStatus,
    fetchHubbleProductById,
    placeHubbleVoucherOrder,
    HUBBLE_VOUCHER_ENABLED,
    createSanctionLetterPdf,
    buildSanctionLetterDownloadUrl,
    buildSanctionLetterViewUrl,
    upsertSanctionLetterLinks,
    verifySanctionLetterDownloadToken,
    buildSanctionLetterSmsMessage,
    buildSmsProviderConfig,
    dispatchSms,
    isSmsSuccess,
    getConfiguredPublicBaseUrl,
    cleanupTemporaryFiles,
    insertGeneralWebhookLog,
    insertPayuWebhookEvent,
    insertEsignLog,
    SIGNZY_ONBOARDING_CALLBACK_SECRET,
    appendLoanLedgerEntry,
    normalizeMobileForComparison
  } = deps
  const { getPanBlacklistStatus, normalizePan: normalizeBlacklistPan } = require('../services/panBlacklistService')
  const loanLedgerService = createLoanLedgerService({
    db,
    defaultPenalInterestRate: DEFAULT_PENAL_INTEREST_RATE,
    appendLoanLedgerEntry
  })
  const bankTransferService = createBankTransferService({
    env: process.env,
    logger: console
  })
  const hasUsefulEAadhaarData = (parsed = {}) => Boolean(
    parsed.name ||
    parsed.maskedUid ||
    parsed.aadhaarLast4 ||
    parsed.dob ||
    parsed.gender ||
    parsed.address ||
    parsed.district ||
    parsed.city ||
    parsed.state ||
    parsed.pincode ||
    parsed.country ||
    parsed.photoUrl ||
    parsed.aadhaarPdfUrl ||
    parsed.aadhaarJpegUrl ||
    parsed.x509SubjectName ||
    parsed.validAadhaarDsc
  )

  const escapeHtml = (value) => String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

  // Normalises the DOB formats PAN and e-Aadhaar providers return (DD-MM-YYYY, DD/MM/YYYY,
  // YYYY-MM-DD, ISO timestamps, or a bare year on older Aadhaar records).
  const normalizeIdentityDob = (value) => {
    const text = String(value || '').trim()
    if (!text) return null
    let match = text.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/)
    if (match) return { full: `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`, year: match[1] }
    // A trailing time ("01/01/1998 00:00:00") used to make this unparseable, which held the loan for
    // review as if the DOB were missing.
    match = text.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(?!\d)/)
    if (match) return { full: `${match[3]}-${match[2].padStart(2, '0')}-${match[1].padStart(2, '0')}`, year: match[3] }
    const monthIndex = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 }
    match = text.match(/^(\d{1,2})[-/. ]([A-Za-z]{3,9})[-/., ]+(\d{4})(?!\d)/)
    if (match && monthIndex[match[2].slice(0, 3).toLowerCase()]) {
      const month = String(monthIndex[match[2].slice(0, 3).toLowerCase()]).padStart(2, '0')
      return { full: `${match[3]}-${month}-${match[1].padStart(2, '0')}`, year: match[3] }
    }
    match = text.match(/^(\d{4})$/)
    if (match) return { full: null, year: match[1] }
    // A masked date such as "XX/XX/1998" still carries the birth year to compare.
    match = text.match(/(?:^|\D)((?:19|20)\d{2})(?!\d)/)
    if (match) return { full: null, year: match[1] }
    return null
  }

  const toPositiveNumber = (value) => {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
  }

  const toNullableText = (value) => {
    const text = String(value ?? '').trim()
    if (!text || ['null', 'undefined', 'nan'].includes(text.toLowerCase())) return null
    return text
  }

  const toDdMmYyyy = (value) => {
    const date = value instanceof Date ? value : new Date(value)
    if (Number.isNaN(date.getTime())) return null
    const dd = String(date.getDate()).padStart(2, '0')
    const mm = String(date.getMonth() + 1).padStart(2, '0')
    const yyyy = String(date.getFullYear())
    return `${dd}-${mm}-${yyyy}`
  }
  const toCleanText = (value, { maxLength = 255, upper = false, digitsOnly = false } = {}) => {
    let text = ''
    if (Buffer.isBuffer(value)) {
      text = value.toString('utf8')
    } else if (value == null) {
      text = ''
    } else {
      text = String(value)
    }
    text = text
      .replace(/\u0000/g, '')
      .replace(/[^\x20-\x7E]/g, '')
      .trim()
    if (digitsOnly) text = text.replace(/\D/g, '')
    if (upper) text = text.toUpperCase()
    if (Number.isFinite(Number(maxLength)) && Number(maxLength) > 0) {
      text = text.slice(0, Number(maxLength))
    }
    return text || null
  }
  const normalizeEmail = (value) => {
    const text = toCleanText(value, { maxLength: 255 })
    if (!text) return null
    const lower = text.toLowerCase()
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lower) ? lower : null
  }
  const normalizePanNumber = (value) => {
    const text = toCleanText(value, { maxLength: 10, upper: true })
    if (!text) return null
    return /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(text) ? text : null
  }
  const normalizeAadhaarLast4 = (value) => {
    const text = toCleanText(value, { digitsOnly: true, maxLength: 16 })
    if (!text || text.length < 4) return null
    return text.slice(-4)
  }
  const normalizeMobileNumber = (value) => {
    const text = toCleanText(value, { digitsOnly: true, maxLength: 15 })
    if (!text || text.length < 10) return null
    return text
  }

  const MIN_EARLY_REPAYMENT_INTEREST_DAYS = 7
  const DEFAULT_DAILY_INTEREST_RATE = 0.01
  // Sub-rupee UPI collections are unreliable/confusing on the PayU QR checkout, so any
  // non-zero due amount under this floor is shown and charged as this amount instead.
  const MIN_PAYABLE_AMOUNT = 1
  const applyMinimumPayableFloor = (value) => (value > 0 && value < MIN_PAYABLE_AMOUNT ? MIN_PAYABLE_AMOUNT : value)

  const upsertLoanJourneyFromCollectionCase = async (loanId) => {
    const normalizedLoanId = String(loanId || '').trim()
    if (!normalizedLoanId) return null

    const existingRows = await db.query(
      `SELECT loan_id, user_id, mobile_number, email, stage
       FROM loan_journeys
       WHERE loan_id = ?
       LIMIT 1`,
      [normalizedLoanId]
    )
    if (existingRows[0]) return existingRows[0]

    const collectionRows = await db.query(
      `SELECT loan_id, user_id, mobile_number, customer_name, pan_number, aadhaar_last4,
              sanctioned_amount, disbursed_amount, interest_amount, total_outstanding,
              collection_tenure_days, disbursed_at, due_date, status, updated_at
       FROM collection_cases
       WHERE loan_id = ?
       LIMIT 1`,
      [normalizedLoanId]
    )
    const collectionCase = collectionRows[0]
    if (!collectionCase) return null
    const sanctionRows = await db.query(
      `SELECT generated_at
       FROM sanction_letter_documents
       WHERE loan_id = ?
       ORDER BY id DESC
       LIMIT 1`,
      [normalizedLoanId]
    )
    const sanctionDate = sanctionRows[0]?.generated_at || collectionCase.updated_at || new Date()

    const candidateUserId = Number(collectionCase.user_id)
    const userRows = Number.isFinite(candidateUserId)
      ? await db.query(
        `SELECT id, email, pan_number, full_name
         FROM users
         WHERE id = ?
         LIMIT 1`,
        [candidateUserId]
      )
      : []
    const user = userRows[0] || null
    const resolvedUserId = Number.isFinite(Number(user?.id)) ? Number(user.id) : null

    const sanctionedAmount = Math.max(0, Number(collectionCase.sanctioned_amount || 0))
    const finalDisbursement = Math.max(0, Number(collectionCase.disbursed_amount || 0))
    const inferredAdminFeeTotal = Math.max(0, sanctionedAmount - finalDisbursement)
    const inferredProcessingFee = inferredAdminFeeTotal > 0 ? Math.round(inferredAdminFeeTotal / 1.18) : 0
    const inferredGst = Math.max(0, inferredAdminFeeTotal - inferredProcessingFee)
    const tenureDays = Math.max(1, Number(collectionCase.collection_tenure_days || 0) || 1)
    const interestAmount = Math.max(
      0,
      Number(collectionCase.interest_amount || 0),
      Number(collectionCase.total_outstanding || 0) > sanctionedAmount
        ? Number(collectionCase.total_outstanding || 0) - sanctionedAmount
        : 0
    )
    const totalRepaymentAmount = Math.max(
      sanctionedAmount + interestAmount,
      Number(collectionCase.total_outstanding || 0)
    )
    const repaymentDate = toDdMmYyyy(collectionCase.due_date) || null
    const disbursedAt = null
    const stage = 'DISBURSEMENT_READY'
    const paymentStatus = 'PENDING'
    const customerName = toCleanText(collectionCase.customer_name || user?.full_name, { maxLength: 255 })
    const mobileNumber = normalizeMobileNumber(collectionCase.mobile_number)
    const email = normalizeEmail(user?.email)
    const panNumber = normalizePanNumber(collectionCase.pan_number || user?.pan_number)
    const aadhaarLast4 = normalizeAadhaarLast4(collectionCase.aadhaar_last4)

    await db.execute(
      `INSERT INTO loan_journeys
       (loan_id, user_id, mobile_number, email, pan_number, aadhaar_last4, stage,
        sanctioned_amount, processing_fee, gst_amount, final_disbursement,
        customer_name, tenure_days, selected_tenure_days, total_interest_charge, total_repayment_amount,
        repayment_date, disbursed_at, payment_status, sanction_letter_sent_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())
       ON DUPLICATE KEY UPDATE
         user_id = VALUES(user_id),
         mobile_number = VALUES(mobile_number),
         email = COALESCE(VALUES(email), email),
         pan_number = COALESCE(VALUES(pan_number), pan_number),
         aadhaar_last4 = COALESCE(VALUES(aadhaar_last4), aadhaar_last4),
         stage = VALUES(stage),
         sanctioned_amount = VALUES(sanctioned_amount),
         processing_fee = VALUES(processing_fee),
         gst_amount = VALUES(gst_amount),
         final_disbursement = VALUES(final_disbursement),
         customer_name = COALESCE(VALUES(customer_name), customer_name),
         tenure_days = VALUES(tenure_days),
         selected_tenure_days = VALUES(selected_tenure_days),
         total_interest_charge = VALUES(total_interest_charge),
         total_repayment_amount = VALUES(total_repayment_amount),
         repayment_date = VALUES(repayment_date),
         disbursed_at = COALESCE(VALUES(disbursed_at), disbursed_at),
         payment_status = VALUES(payment_status),
         sanction_letter_sent_at = COALESCE(VALUES(sanction_letter_sent_at), sanction_letter_sent_at),
         updated_at = NOW()`,
      [
        normalizedLoanId,
        resolvedUserId,
        mobileNumber,
        email,
        panNumber,
        aadhaarLast4,
        stage,
        sanctionedAmount,
        inferredProcessingFee,
        inferredGst,
        finalDisbursement,
        customerName,
        tenureDays,
        tenureDays,
        interestAmount,
        totalRepaymentAmount,
        repaymentDate,
        disbursedAt,
        paymentStatus,
        sanctionDate
      ]
    )
    await refreshLoanOperationalState(normalizedLoanId)

    const refreshedRows = await db.query(
      `SELECT loan_id, user_id, mobile_number, email, stage
       FROM loan_journeys
       WHERE loan_id = ?
       LIMIT 1`,
      [normalizedLoanId]
    )
    return refreshedRows[0] || null
  }

  const backfillMissingDisbursedJourneysForActor = async ({ userId = null, mobile = '' } = {}) => {
    const filters = []
    const params = []
    if (Number.isFinite(Number(userId))) {
      filters.push('cc.user_id = ?')
      params.push(Number(userId))
    }
    const normalizedMobile = String(mobile || '').trim()
    if (normalizedMobile) {
      filters.push('cc.mobile_number = ?')
      params.push(normalizedMobile)
    }
    if (!filters.length) return 0

    const missingRows = await db.query(
      `SELECT cc.loan_id
       FROM collection_cases cc
       LEFT JOIN loan_journeys lj ON lj.loan_id = cc.loan_id
       WHERE lj.loan_id IS NULL
         AND UPPER(COALESCE(cc.status, '')) IN ('DISBURSED', 'OPEN')
         AND (${filters.join(' OR ')})
       ORDER BY cc.updated_at DESC, cc.id DESC
       LIMIT 20`,
      params
    )

    let repairedCount = 0
    for (const row of missingRows) {
      const loanId = String(row?.loan_id || '').trim()
      if (!loanId) continue
      const repaired = await upsertLoanJourneyFromCollectionCase(loanId)
      if (repaired) repairedCount += 1
    }
    return repairedCount
  }

  const ensureLoanJourneyByLoanId = async (loanId) => {
    const normalizedLoanId = String(loanId || '').trim()
    if (!normalizedLoanId) return null
    const rows = await db.query(
      `SELECT loan_id, user_id, mobile_number, email, customer_name, stage, disbursed_at
       FROM loan_journeys
       WHERE loan_id = ?
       LIMIT 1`,
      [normalizedLoanId]
    )
    if (rows[0]) return rows[0]
    return upsertLoanJourneyFromCollectionCase(normalizedLoanId)
  }

  const parseLoanDate = (value) => {
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : new Date(value)
    }

    const text = String(value || '').trim()
    if (!text) return null

    const isoMatch = text.match(/^(\d{4})[-/](\d{2})[-/](\d{2})$/)
    if (isoMatch) {
      const [, year, month, day] = isoMatch
      const parsed = new Date(Number(year), Number(month) - 1, Number(day))
      const isExactDate = parsed.getFullYear() === Number(year)
        && parsed.getMonth() === Number(month) - 1
        && parsed.getDate() === Number(day)
      return Number.isNaN(parsed.getTime()) || !isExactDate ? null : parsed
    }

    const dmyMatch = text.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/)
    if (dmyMatch) {
      const [, day, month, year] = dmyMatch
      const parsed = new Date(Number(year), Number(month) - 1, Number(day))
      const isExactDate = parsed.getFullYear() === Number(year)
        && parsed.getMonth() === Number(month) - 1
        && parsed.getDate() === Number(day)
      return Number.isNaN(parsed.getTime()) || !isExactDate ? null : parsed
    }

    const direct = new Date(text)
    return Number.isNaN(direct.getTime()) ? null : direct
  }

  const getCalendarDayDiff = (startValue, endValue = new Date()) => {
    const startDate = parseLoanDate(startValue)
    const endDate = parseLoanDate(endValue) || new Date()
    if (!startDate) return null

    const startDay = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate())
    const endDay = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate())
    return Math.max(0, Math.floor((endDay.getTime() - startDay.getTime()) / (24 * 60 * 60 * 1000)))
  }

  const inferTenureDaysFromDates = (disbursedAt, repaymentDate) => {
    const disbursedDate = parseLoanDate(disbursedAt)
    const dueDate = parseLoanDate(repaymentDate)
    if (!disbursedDate || !dueDate) return null
    const disbursedDay = new Date(disbursedDate.getFullYear(), disbursedDate.getMonth(), disbursedDate.getDate())
    const dueDay = new Date(dueDate.getFullYear(), dueDate.getMonth(), dueDate.getDate())
    // Inclusive tenure: count disbursal day and due/payment day.
    const inferred = Math.floor((dueDay.getTime() - disbursedDay.getTime()) / (24 * 60 * 60 * 1000)) + 1
    return Number.isFinite(inferred) && inferred > 0 ? inferred : null
  }

  const resolveRepaymentAmountBreakdown = (loan = {}, ledgerSnapshot = null, { asOf = new Date() } = {}) => {
    const sanctionedAmount = Math.max(0, Number(loan.sanctioned_amount || loan.sanctionedAmount || 0))
    const storedTotalRepayment = Math.max(0, Number(loan.total_repayment_amount || loan.totalRepaymentAmount || 0))
    const rawStoredInterest = Number(loan.total_interest_charge || loan.totalInterestCharge || 0)
    const hasLockedRepaymentTerms = sanctionedAmount > 0 && storedTotalRepayment > 0
    const explicitTenureDays = Number(loan.selected_tenure_days || loan.selectedTenureDays || loan.tenure_days || loan.tenureDays || 0)
    const inferredTenureDays = inferTenureDaysFromDates(
      loan.disbursed_at
      || loan.disbursedAt
      || loan.collection_disbursed_at
      || ledgerSnapshot?.latestDisbursal?.createdAt
      || null,
      loan.repayment_date
      || loan.repaymentDate
      || loan.collection_due_date
      || loan.due_date
      || null
    )
    // Tolerate up to 2-day difference (rounding / inclusive-vs-exclusive counting)
    const TENURE_MISMATCH_TOLERANCE_DAYS = 2
    const hasTenureMismatch = Number.isFinite(explicitTenureDays)
      && explicitTenureDays > 0
      && Number.isFinite(inferredTenureDays)
      && inferredTenureDays > 0
      && Math.abs(Math.max(1, explicitTenureDays) - Math.max(1, inferredTenureDays)) > TENURE_MISMATCH_TOLERANCE_DAYS
    const tenureDays = hasTenureMismatch
      ? Math.max(1, inferredTenureDays)
      : (Number.isFinite(explicitTenureDays) && explicitTenureDays > 0
        ? Math.max(1, explicitTenureDays)
        : inferredTenureDays)
    if (!tenureDays) {
      throw new Error('Loan tenure is missing and cannot be inferred from dates')
    }
    // Always prefer stored interest when available — only fall back to computed
    // rate when no interest data exists at all. Previously a tenure mismatch of
    // even 1 day would zero the stored interest and recalculate at 1%/day,
    // producing catastrophically wrong amounts for real loans.
    const resolvedStoredInterest = Math.max(0, rawStoredInterest, storedTotalRepayment > sanctionedAmount ? storedTotalRepayment - sanctionedAmount : 0)
    const storedInterestAmount = resolvedStoredInterest > 0
      ? resolvedStoredInterest
      : Math.round(sanctionedAmount * DEFAULT_DAILY_INTEREST_RATE * tenureDays)
    const dailyInterestAmount = tenureDays > 0 ? storedInterestAmount / tenureDays : 0
    const disbursedAt = toNullableText(loan.disbursed_at) || toNullableText(loan.disbursedAt) || ledgerSnapshot?.latestDisbursal?.createdAt || null
    const elapsedDays = getCalendarDayDiff(disbursedAt, asOf)
    const regularInterestCapDays = Math.max(tenureDays, MIN_EARLY_REPAYMENT_INTEREST_DAYS)
    const billableInterestDays = dailyInterestAmount > 0
      ? Math.min(regularInterestCapDays, Math.max(MIN_EARLY_REPAYMENT_INTEREST_DAYS, elapsedDays ?? tenureDays))
      : 0
    const computedInterestAmount = Math.round(dailyInterestAmount * billableInterestDays)
    const interestAmount = hasLockedRepaymentTerms
      ? Math.max(0, rawStoredInterest > 0 ? rawStoredInterest : (storedTotalRepayment - sanctionedAmount))
      : computedInterestAmount
    const totalRepaymentAmount = hasLockedRepaymentTerms
      ? Math.round(storedTotalRepayment)
      : Math.round(sanctionedAmount + interestAmount)
    const totalPaid = ledgerSnapshot ? Math.max(0, Number(ledgerSnapshot.totalPaid || 0)) : 0
    const baseRepaymentDue = Math.max(0, totalRepaymentAmount - totalPaid)
    const collectionOutstanding = resolveRepaymentCollectionOutstanding(loan, ledgerSnapshot) || null
    const resolvedAsOfDate = parseLoanDate(asOf) || new Date()
    const resolvedRepaymentDate = parseLoanDate(loan.repayment_date || loan.repaymentDate || null)
    const asOfDay = new Date(resolvedAsOfDate.getFullYear(), resolvedAsOfDate.getMonth(), resolvedAsOfDate.getDate())
    const repaymentDay = resolvedRepaymentDate
      ? new Date(resolvedRepaymentDate.getFullYear(), resolvedRepaymentDate.getMonth(), resolvedRepaymentDate.getDate())
      : null
    const isOverdueByDate = Boolean(repaymentDay && asOfDay.getTime() > repaymentDay.getTime())
    const isOverdueBySnapshot = Number(loan.days_past_due || loan.daysPastDue || 0) > 0
    const allowCollectionPenalty = isOverdueByDate || isOverdueBySnapshot
    const calculatedDueAmount = collectionOutstanding == null
      ? baseRepaymentDue
      : (allowCollectionPenalty
        ? Math.max(baseRepaymentDue, collectionOutstanding)
        : baseRepaymentDue)
    // A loan the backend has already closed owes nothing. Early payoff settles under
    // reducing-balance interest, but totalRepaymentAmount here is the nominal full-tenure
    // figure — without this guard a same-day/early payoff resurfaces a phantom residual
    // (e.g. 11.20 nominal − 10.00 paid = 1.20 "due") on an account that is actually paid.
    // Closure (payment_status, closed_at, or stage) is authoritative: due = 0.
    if (ledgerSnapshot?.paymentEvents) {
      const reducingBalance = computeReducingBalanceOutstanding({
        principal: sanctionedAmount,
        ratePercent: Number(loan.interest_rate || 0) || ((interestAmount > 0 && sanctionedAmount > 0 && tenureDays > 0) ? ((interestAmount / (sanctionedAmount * tenureDays)) * 100) : 0),
        tenureDays,
        disbursedAt,
        dueAt: repaymentDay,
        penaltyRatePerDay: DEFAULT_PENAL_INTEREST_RATE,
        paymentEvents: ledgerSnapshot.paymentEvents,
        asOfAt: asOfDay
      })

      const totalInterestCharge = reducingBalance.totalInterest > 0
        ? reducingBalance.totalInterest
        : Math.max(0, Number(loan.total_interest_charge || 0))
      
      const principalDue = Math.max(0, sanctionedAmount - reducingBalance.principalReceived)
      const interestDue = Math.max(0, reducingBalance.interestAccrued - reducingBalance.interestReceived)
      const penaltyDue = Math.max(0, reducingBalance.penaltyAccrued - reducingBalance.penaltyReceived)
      const expectedRepaymentAmount = sanctionedAmount + totalInterestCharge
      
      const newDueAmount = Number((principalDue + interestDue + penaltyDue).toFixed(2))
      const newOverpaidAmount = Math.max(0, totalPaid - (expectedRepaymentAmount + reducingBalance.penaltyAccrued))
      
      const isLoanClosedNow = ['PAID', 'OVERPAID', 'CLOSED'].includes(
        String(loan.payment_status || loan.paymentStatus || '').trim().toUpperCase()
      ) || Boolean(toNullableText(loan.closed_at) || toNullableText(loan.closedAt)) || String(loan.stage || '').trim().toUpperCase() === 'CLOSED'

      return {
        sanctionedAmount,
        tenureDays,
        disbursedAt,
        elapsedDays: elapsedDays ?? null,
        minimumInterestDays: MIN_EARLY_REPAYMENT_INTEREST_DAYS,
        billableInterestDays,
        dailyInterestAmount,
        interestAmount: totalInterestCharge,
        accruedInterest: isLoanClosedNow ? 0 : interestDue,
        totalRepaymentAmount: expectedRepaymentAmount,
        totalPaid: reducingBalance.interestReceived + reducingBalance.principalReceived + reducingBalance.penaltyReceived,
        baseRepaymentDue: Math.max(0, expectedRepaymentAmount - totalPaid),
        collectionOutstanding,
        collectionDueAmount: collectionOutstanding == null ? 0 : collectionOutstanding,
        penaltyLateInterest: isLoanClosedNow ? 0 : penaltyDue,
        dueAmount: isLoanClosedNow ? 0 : applyMinimumPayableFloor(newOverpaidAmount > 0 ? 0 : newDueAmount),
        // Closing a loan zeroes what is still owed, not what was overpaid. The excess
        // stays reportable so a settled loan can be shown as closed AND overpaid.
        overpaidAmount: newOverpaidAmount,
        paymentState: newOverpaidAmount > 0 ? 'OVERPAID' : newDueAmount > 0 ? 'PENDING' : 'PAID'
      }
    }

    const isLoanClosed =
      ['PAID', 'OVERPAID', 'CLOSED'].includes(
        String(loan.payment_status || loan.paymentStatus || '').trim().toUpperCase()
      )
      || Boolean(toNullableText(loan.closed_at) || toNullableText(loan.closedAt))
      || String(loan.stage || '').trim().toUpperCase() === 'CLOSED'

    const penaltyLateInterest = isLoanClosed ? 0 : Math.max(0, calculatedDueAmount - baseRepaymentDue)
    // Closing a loan zeroes what is still owed, not what was overpaid. The excess stays
    // reportable so a settled loan can be shown as closed AND overpaid.
    const overpaidAmount = Math.max(0, totalPaid - totalRepaymentAmount)
    const dueAmount = isLoanClosed
      ? 0
      : applyMinimumPayableFloor(overpaidAmount > 0 ? 0 : calculatedDueAmount)

    const accruedInterestDays = isLoanClosed
      ? 0
      : Math.max(0, Math.min(elapsedDays ?? tenureDays, tenureDays))
    const accruedInterest = isLoanClosed
      ? 0
      : Math.max(0, Math.min(interestAmount, Math.round(dailyInterestAmount * accruedInterestDays)))

    return {
      sanctionedAmount,
      tenureDays,
      disbursedAt,
      elapsedDays: elapsedDays ?? null,
      minimumInterestDays: MIN_EARLY_REPAYMENT_INTEREST_DAYS,
      billableInterestDays,
      dailyInterestAmount,
      interestAmount,
      accruedInterest,
      totalRepaymentAmount,
      totalPaid,
      baseRepaymentDue,
      collectionOutstanding,
      collectionDueAmount: collectionOutstanding == null ? 0 : collectionOutstanding,
      penaltyLateInterest,
      dueAmount,
      overpaidAmount,
      paymentState: overpaidAmount > 0 ? 'OVERPAID' : dueAmount > 0 ? 'PENDING' : 'PAID'
    }
  }

  // /api/create-payment and /api/loan-journey/payu-checkout both feed the result into
  // resolveRepaymentAmountBreakdown, which reads interest_rate (from loan_applications),
  // payment_status, stage, and closed_at. A duplicated, narrower SELECT in either route
  // previously omitted these, so the amount actually charged on PayU could silently drift
  // from the dueAmount /api/repayments showed the customer — always fetch through here.
  const loadLoanForPayment = async ({ loanId, userId, mobile }) => {
    const conditions = ['lj.loan_id = ?']
    const params = [loanId]
    if (Number.isFinite(userId)) {
      conditions.push('lj.user_id = ?')
      params.push(userId)
    } else if (mobile) {
      conditions.push('lj.mobile_number = ?')
      params.push(mobile)
    }

    const selectSql = `SELECT lj.loan_id, lj.user_id, lj.mobile_number, lj.email, lj.customer_name,
              lj.total_repayment_amount, lj.sanctioned_amount, lj.final_disbursement,
              lj.total_interest_charge, lj.tenure_days, lj.selected_tenure_days, lj.repayment_date, lj.disbursed_at,
              lj.payment_status, lj.stage, lj.closed_at, la.interest_rate
       FROM loan_journeys lj
       LEFT JOIN loan_applications la ON la.loan_id = lj.loan_id
       WHERE ${conditions.join(' AND ')}
       LIMIT 1`

    let loans = await db.query(selectSql, params)
    if (!loans.length) {
      await ensureLoanJourneyByLoanId(loanId)
      loans = await db.query(selectSql, params)
    }
    return loans[0] || null
  }

  const resolveRepaymentCollectionOutstanding = (loan = {}, ledgerSnapshot = null) => {
    const snapshotAmount = ledgerSnapshot?.latestCollection?.amount != null
      ? toPositiveNumber(ledgerSnapshot.latestCollection.amount)
      : 0
    if (snapshotAmount > 0) return snapshotAmount

    const loanAmount = toPositiveNumber(loan.collection_total_outstanding)
    if (loanAmount > 0) return loanAmount

    const metadata = ledgerSnapshot?.latestCollection?.metadata || {}
    const metadataAmount = toPositiveNumber(
      metadata.dueAmount
      || metadata.due_amount
      || metadata.totalOutstanding
      || metadata.total_outstanding
      || metadata.principalOutstanding
    )
    return metadataAmount > 0 ? metadataAmount : 0
  }

  const PAN_BLACKLIST_REJECTION_MESSAGE = 'Thank you. We are unable to continue with this application at the moment.'
  const normalizeUserIdForForeignKey = (value) => {
    const parsed = Number(value)
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null
  }
  const normalizeMobileDigits = (value) => String(value || '').replace(/\D/g, '')
  const normalizeMobileLast10 = (value) => {
    const digits = normalizeMobileDigits(value)
    return digits.length >= 10 ? digits.slice(-10) : ''
  }

  const persistSanctionLetterLinks = async ({ loanId, userId = null, generatedSource = 'JOURNEY_HTML' }) => {
    if (typeof upsertSanctionLetterLinks !== 'function') return null
    try {
      return await upsertSanctionLetterLinks({ loanId, userId, generatedSource })
    } catch (error) {
      console.warn('[SANCTION_LINKS] Failed to persist sanction letter links', {
        loanId: String(loanId || '').trim() || null,
        error: error?.message || String(error)
      })
      return null
    }
  }

  const findSanctionLetterLinkByShortCode = async (shortCode) => {
    const normalizedShortCode = String(shortCode || '').trim()
    if (!normalizedShortCode) return null
    const rows = await db.query(
      `SELECT loan_id, short_code, view_url, download_url, short_view_url, short_download_url, token_expires_at
       FROM sanction_letter_links
       WHERE short_code = ?
       LIMIT 1`,
      [normalizedShortCode]
    )
    return rows[0] || null
  }

  const redirectSanctionLink = async (res, shortCode, kind) => {
    const link = await findSanctionLetterLinkByShortCode(shortCode)
    if (!link) {
      return res.status(404).json({ success: false, message: 'Short sanction letter link not found' })
    }

    const expiresAt = new Date(link.token_expires_at)
    if (Number.isFinite(expiresAt.getTime()) && Date.now() > expiresAt.getTime()) {
      return res.status(410).json({ success: false, message: 'Short sanction letter link expired' })
    }

    const target = String(
      kind === 'download'
        ? (link.short_download_url || link.download_url || '')
        : (link.short_view_url || link.view_url || '')
    ).trim()
    if (!target) {
      return res.status(500).json({ success: false, message: `Short sanction letter ${kind} target is missing` })
    }

    return res.redirect(302, target)
  }

  const buildPayuCheckoutHtml = (params) => {
    const safeValue = (value) => String(value ?? '').replace(/"/g, '&quot;')
    const hiddenInputs = [
      ['key', params.key],
      ['txnid', params.txnid],
      ['amount', params.amount],
      ['productinfo', params.productinfo],
      ['firstname', params.firstname],
      ['email', params.email],
      ['phone', params.phone],
      ['surl', params.surl],
      ['furl', params.furl],
      ['udf1', params.udf1],
      ['udf2', params.udf2],
      ['udf3', params.udf3],
      ['udf4', params.udf4],
      ['udf5', params.udf5],
      ['hash', params.hash]
    ].map(([name, value]) => `<input type="hidden" name="${name}" value="${safeValue(value)}" />`).join('\n    ')

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>PayU Checkout</title>
  <style>
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      font-family: Arial, sans-serif;
      background: #f8fafc;
      color: #0f172a;
    }
    .card {
      width: min(760px, calc(100vw - 32px));
      background: #fff;
      border: 1px solid #e2e8f0;
      border-radius: 16px;
      padding: 24px;
      box-shadow: 0 10px 30px rgba(15, 23, 42, 0.08);
    }
    h1 {
      margin: 0 0 8px;
      font-size: 24px;
    }
    p {
      margin: 8px 0;
      line-height: 1.5;
      color: #334155;
    }
    code {
      display: block;
      white-space: pre-wrap;
      background: #f1f5f9;
      border-radius: 12px;
      padding: 16px;
      overflow: auto;
      color: #0f172a;
    }
    button {
      appearance: none;
      border: 0;
      border-radius: 10px;
      padding: 10px 14px;
      font-size: 14px;
      cursor: pointer;
      background: #0f766e;
      color: #fff;
      margin-top: 16px;
      position: relative;
      z-index: 2;
      pointer-events: auto;
      touch-action: manipulation;
    }
    .note {
      margin-top: 16px;
      font-size: 14px;
      color: #475569;
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>PayU Checkout</h1>
    <p>This page will auto-submit the hosted PayU form for the loan repayment.</p>
    <p>If the page does not redirect automatically, click the button below.</p>
    <code>${JSON.stringify(params, null, 2)}</code>
    <button type="submit" form="payuForm" id="submitNow">Open PayU checkout</button>
    <a href="https://secure.payu.in/_payment" target="_blank" rel="noreferrer" style="display:inline-block;margin-top:16px;margin-left:12px;background:#e2e8f0;color:#0f172a;border-radius:10px;padding:10px 14px;text-decoration:none;">Open PayU page</a>
    <p class="note">Loan ID: ${safeValue(params.udf1)}</p>
  </div>
  <form id="payuForm" method="post" action="${safeValue(params.action || PAYU_PAYMENT_URL)}">
    ${hiddenInputs}
  </form>
  <script>
    const form = document.getElementById('payuForm')
    const submit = () => form.requestSubmit()
    window.addEventListener('load', () => {
      setTimeout(submit, 800)
    })
  </script>
</body>
</html>`
  }

  const normalizeAadhaarEsignStatus = (value) => {
    const status = String(value || '').trim().toUpperCase()
    if (['INITIATED', 'PENDING', 'COMPLETED', 'FAILED', 'EXPIRED', 'CANCELLED'].includes(status)) {
      return status
    }
    return 'PENDING'
  }

  const buildAadhaarEsignRedirectUrl = (loanId) => {
    const baseUrl = getConfiguredPublicBaseUrl()
    if (!baseUrl) return ''
    const url = new URL('/apply-loan', baseUrl)
    url.searchParams.set('aadhaarEsignLoanId', loanId)
    return url.toString()
  }

  const buildAadhaarEsignCallbackUrl = (loanId) => {
    const baseUrl = getConfiguredPublicBaseUrl()
    if (!baseUrl) return ''
    const url = new URL('/api/loan-journey/aadhaar-esign/callback', baseUrl)
    url.searchParams.set('loanId', loanId)
    return url.toString()
  }

  const buildSanctionLetterHtmlDocument = (html, loanId) => {
    const body = String(html || '').trim()
    const safeLoanId = String(loanId || '').trim() || 'sanction-letter'
    const previewBody = stripLargeSanctionLetterEmbeddedAssets(body)
    if (/^<!doctype/i.test(body) || /^<html[\s>]/i.test(body)) {
      return previewBody || body
    }
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sanction Letter ${safeLoanId}</title>
  <style>
    html, body {
      margin: 0;
      padding: 0;
      background: #f8fafc;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    body {
      min-height: 100vh;
    }
    @page {
      size: A4;
      margin: 0;
    }
  </style>
</head>
<body>${previewBody || body}</body>
</html>`
  }

  const buildSanctionLetterPreviewHtmlDocument = (html, loanId, row = {}) => {
    const body = String(html || '').trim()
    const safeLoanId = String(loanId || '').trim() || 'sanction-letter'
    const previewText = extractSanctionLetterPreviewText(body)
    const customerName = String(row.customer_name || '').trim() || 'Customer'
    const sanctionedAmount = Number(row.sanctioned_amount || row.final_disbursement || 0)
    const repaymentDate = String(row.repayment_date || '').trim() || 'N/A'
    const disbursedAt = String(row.disbursed_at || '').trim() || 'N/A'
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sanction Letter ${escapeHtml(safeLoanId)}</title>
  <style>
    html, body {
      margin: 0;
      padding: 0;
      background: #f8fafc;
      color: #0f172a;
      font-family: Georgia, "Times New Roman", serif;
    }
    body {
      padding: 24px;
    }
    .shell {
      max-width: 960px;
      margin: 0 auto;
      background: #fff;
      border: 1px solid #e2e8f0;
      border-radius: 18px;
      box-shadow: 0 8px 30px rgba(15, 23, 42, 0.08);
      overflow: hidden;
    }
    .hero {
      padding: 24px 28px;
      background: linear-gradient(135deg, #7c2d12 0%, #ea580c 100%);
      color: #fff;
    }
    .hero h1 {
      margin: 0;
      font-size: 30px;
      letter-spacing: 0.06em;
    }
    .hero p {
      margin: 8px 0 0;
      opacity: 0.9;
      line-height: 1.6;
    }
    .meta {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 12px;
      padding: 20px 28px 0;
      color: #334155;
      font-family: Arial, sans-serif;
      font-size: 14px;
    }
    .meta div {
      padding: 12px 14px;
      border: 1px solid #e2e8f0;
      border-radius: 12px;
      background: #f8fafc;
    }
    .preview {
      margin: 24px 28px 28px;
      padding: 22px;
      border: 1px solid #cbd5e1;
      border-radius: 14px;
      background: #fff;
      font-family: Georgia, "Times New Roman", serif;
      font-size: 15px;
      line-height: 1.8;
      white-space: pre-wrap;
      word-break: break-word;
      min-height: 240px;
    }
    .footer {
      padding: 0 28px 28px;
      color: #64748b;
      font-family: Arial, sans-serif;
      font-size: 13px;
      line-height: 1.7;
    }
  </style>
</head>
<body>
  <div class="shell">
    <div class="hero">
      <h1>SANCTION LETTER</h1>
      <p>Loan ID: ${escapeHtml(safeLoanId)} | Borrower: ${escapeHtml(customerName)}</p>
    </div>
    <div class="meta">
      <div><strong>Sanctioned Amount</strong><br/>INR ${Number.isFinite(sanctionedAmount) ? sanctionedAmount.toLocaleString('en-IN') : '0'}</div>
      <div><strong>Disbursed At</strong><br/>${escapeHtml(disbursedAt)}</div>
      <div><strong>Repayment Date</strong><br/>${escapeHtml(repaymentDate)}</div>
      <div><strong>Status</strong><br/>Preview</div>
    </div>
    <div class="preview">${escapeHtml(previewText || 'Sanction letter text is available, but preview text could not be extracted.')}</div>
    <div class="footer">
      This is a compact browser-safe preview of the sanction letter. Use the PDF download option for the full formatted document.
    </div>
  </div>
</body>
</html>`
  }

  const extractSanctionLetterPreviewText = (html = '') => {
    const body = String(html || '').trim()
    if (!body) return ''

    const extractedBody = /^<!doctype/i.test(body) || /^<html[\s>]/i.test(body)
      ? (body.match(/<body[^>]*>([\s\S]*?)<\/body>/i)?.[1] || body)
      : body

    return extractedBody
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<img\b[^>]*>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/\s+\n/g, '\n')
      .replace(/\n\s+/g, '\n')
      .replace(/[ \t]{2,}/g, ' ')
      .trim()
  }

  const stripLargeSanctionLetterEmbeddedAssets = (html = '') => {
    const body = String(html || '').trim()
    if (!body) return ''

    return body
      .replace(/url\(\s*(['"]?)data:image\/[^'")]+\1\s*\)/gi, 'none')
      .replace(/<img\b[^>]*src=(["'])data:image\/[^"']+\1[^>]*>/gi, '')
      .replace(/<img\b[^>]*data:image\/[^>]*>/gi, '')
      .replace(/\s+src=(["'])data:image\/[^"']+\1/gi, '')
  }

  const hasMeaningfulSanctionLetterHtml = (html) => {
    const body = String(html || '').trim()
    if (!body) return false

    const extractedBody = /^<!doctype/i.test(body) || /^<html[\s>]/i.test(body)
      ? (body.match(/<body[^>]*>([\s\S]*?)<\/body>/i)?.[1] || '')
      : body

    const textOnly = extractedBody
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim()

    return textOnly.length > 0
  }

  const hasBorrowerSignatureEmbeddedInSanctionHtml = (html, borrowerSignatureDataUri = '') => {
    const body = String(html || '').trim()
    if (!body) return false

    const normalizedSignatureDataUri = String(borrowerSignatureDataUri || '').trim()
    if (normalizedSignatureDataUri) {
      return body.includes(normalizedSignatureDataUri)
    }

    return /<img\b[^>]*alt=(["'])Borrower signature\1[^>]*>/i.test(body)
      || (/Borrower\s+Signature/i.test(body) && /data:image\//i.test(body))
  }

  const shouldRegenerateSanctionLetterHtml = ({ html, renderRow } = {}) => {
    if (!hasMeaningfulSanctionLetterHtml(html)) return true
    const htmlText = String(html || '')
    const normalizedMobile = String(renderRow?.mobile_number || '').replace(/\D/g, '')
    const normalizedPan = String(renderRow?.pan_number || '').trim().toUpperCase()
    const normalizedAddress = String(renderRow?.customer_address || '').trim()
    const normalizeAmountText = (value) => {
      const amount = Number(value || 0)
      if (!Number.isFinite(amount) || amount <= 0) return []
      const rounded = Math.round(amount)
      const fixed2 = amount.toFixed(2)
      return Array.from(new Set([
        String(rounded),
        rounded.toLocaleString('en-IN'),
        rounded.toLocaleString('en-US'),
        fixed2,
        Number(fixed2).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
        Number(fixed2).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      ])).filter(Boolean)
    }
    const escapeRegex = (value) => String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const hasLabeledAmountText = (labelRegex, amount) => {
      const variants = normalizeAmountText(amount)
      if (!variants.length) return false
      return variants.some((variant) => {
        const amountPattern = escapeRegex(variant)
        const regex = new RegExp(`${labelRegex.source}[\\s\\S]{0,220}?(?:INR|Rs\\.?|₹)?\\s*${amountPattern}(?![\\d,])`, 'i')
        return regex.test(htmlText)
      })
    }
    const hasAnyAmountText = (amount) => normalizeAmountText(amount).some((variant) => htmlText.includes(variant))
    const processingFee = Number(renderRow?.processing_fee || 0)
    const gstAmount = Number(renderRow?.gst_amount || 0)
    const finalDisbursement = Number(renderRow?.final_disbursement || 0)
    const totalRepaymentAmount = Number(renderRow?.total_repayment_amount || 0)

    // Keep HTML in sync with edited journey financials, even after signature acceptance.
    if (processingFee > 0 && !hasLabeledAmountText(/processing\s*fee/i, processingFee)) return true
    if (gstAmount > 0 && !hasLabeledAmountText(/\bgst\b/i, gstAmount)) return true
    if (finalDisbursement > 0 && !hasAnyAmountText(finalDisbursement)) return true
    if (totalRepaymentAmount > 0 && !hasAnyAmountText(totalRepaymentAmount)) return true
    if (normalizedMobile && /mobile\s*:\s*--/i.test(htmlText)) return true
    if (normalizedPan && /pan\s*(no\.?|number)?\s*:\s*--/i.test(htmlText)) return true
    if (normalizedAddress && /address\s*:\s*--/i.test(htmlText)) return true
    if (normalizedAddress && !new RegExp(normalizedAddress.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(htmlText)) return true

    const hasBorrowerAcceptedSignature = Boolean(
      String(renderRow?.borrower_signature_data || '').trim()
      && renderRow?.borrower_signature_signed_at
    )

    if (Number.isFinite(processingFee) && processingFee > 0) {
      const hasZeroProcessingFeeText = /processing\s+fee\s+of\s+inr\s*0(?:\.0+)?/i.test(htmlText)
        || /processing\s*fee[\s\S]{0,120}rs\.\s*0(?:\.0+)?/i.test(htmlText)
      if (hasZeroProcessingFeeText) return true
    }
    // Guard against stale hardcoded clause still seen in legacy generated HTML.
    if (/processing\s+fee\s+of\s+inr\s*0\.00\s*\(\s*10\s*%\s*exclusive\s+of\s+gst\s*\)/i.test(htmlText)) {
      return true
    }
    if (Number.isFinite(gstAmount) && gstAmount > 0) {
      const hasZeroGstText = /gst[\s\S]{0,120}rs\.\s*0(?:\.0+)?/i.test(htmlText)
      if (hasZeroGstText) return true
    }
    const expectedTotalFees = Math.max(0, Math.round(processingFee + gstAmount))
    if (expectedTotalFees > 0) {
      const hasZeroRepaymentScheduleFees = /fees\s*\(inr\)[\s\S]{0,260}?rs\.\s*0(?:\.0+)?/i.test(htmlText)
      if (hasZeroRepaymentScheduleFees) return true
    }
    const hasSignatoryImage = /<img\b[^>]*alt=(["'])Signatory signature\1[^>]*>/i.test(htmlText)
    if (!hasSignatoryImage) return true

    const borrowerSignatureDataUri = String(renderRow?.borrower_signature_data || '').trim()
    if (!borrowerSignatureDataUri) return false

    const hasBorrowerSignature = hasBorrowerSignatureEmbeddedInSanctionHtml(html, borrowerSignatureDataUri)
    if (!hasBorrowerSignature) return true

    // Once signed HTML has both signatures and key borrower fields, preserve accepted preview.
    if (hasBorrowerAcceptedSignature) return false

    return false
  }

  const loadSanctionLetterSource = async (loanId) => {
    const normalizedLoanId = String(loanId || '').trim()
    if (!normalizedLoanId) return null

    const journeyRows = await db.query(
      `SELECT loan_id, user_id, customer_name, customer_address, date_of_birth, email, mobile_number, pan_number, aadhaar_last4,
              sanctioned_amount, processing_fee, gst_amount, final_disbursement, tenure_days,
              total_interest_charge, total_repayment_amount, repayment_date, disbursed_at, bank_name, account_last4, ifsc_code,
              sanction_letter_html, borrower_signature_data, borrower_signature_signed_at
       FROM loan_journeys
       WHERE loan_id = ?
       LIMIT 1`,
      [normalizedLoanId]
    )
    if (journeyRows[0] && hasMeaningfulSanctionLetterHtml(journeyRows[0].sanction_letter_html)) {
      return {
        source: 'loan_journeys',
        row: journeyRows[0]
      }
    }

    const documentRows = await db.query(
      `SELECT loan_id, user_id, sanction_letter_html, generated_at AS sanction_letter_sent_at
       FROM sanction_letter_documents
       WHERE loan_id = ?
       ORDER BY updated_at DESC, id DESC
       LIMIT 1`,
      [normalizedLoanId]
    )
    if (documentRows[0] && hasMeaningfulSanctionLetterHtml(documentRows[0].sanction_letter_html)) {
      return {
        source: 'sanction_letter_documents',
        row: {
          ...(journeyRows[0] || {}),
          loan_id: documentRows[0].loan_id,
          user_id: documentRows[0].user_id ?? journeyRows[0]?.user_id ?? null,
          sanction_letter_html: documentRows[0].sanction_letter_html || journeyRows[0]?.sanction_letter_html || '',
          sanction_letter_sent_at: documentRows[0].sanction_letter_sent_at || null,
          borrower_signature_data: journeyRows[0]?.borrower_signature_data || null,
          borrower_signature_signed_at: journeyRows[0]?.borrower_signature_signed_at || null
        }
      }
    }

    if (journeyRows[0]) {
      return {
        source: 'loan_journeys',
        row: journeyRows[0]
      }
    }

    return null
  }

  const latestTermsRevision = async (loanId) => {
    try {
      const rows = await db.query('SELECT id FROM loan_terms_revisions WHERE loan_id = ? ORDER BY id DESC LIMIT 1', [loanId])
      return Number(rows[0]?.id || 0)
    } catch (error) {
      if (error.code === 'ER_NO_SUCH_TABLE') return 0
      throw error
    }
  }
  const checkTermsRevision = async (req, res, loanId) => {
    const revision = await latestTermsRevision(loanId)
    if (revision && Number(req.body?.termsRevision || 0) !== revision) {
      res.status(409).json({ success: false, code: 'TERMS_REVISED', message: 'Loan terms changed. Reload the application and review the updated sanction letter.' })
      return false
    }
    return true
  }

  const resolveSanctionLetterRenderRow = async (row = {}) => {
    const loanId = String(row.loan_id || '').trim()
    if (!loanId) return row
    if (await latestTermsRevision(loanId)) return row

    const toPositiveNumber = (value) => {
      const parsed = Number(value)
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
    }
    const readMetaNumber = (meta = {}, keys = []) => {
      if (!meta || typeof meta !== 'object') return 0
      for (const key of keys) {
        const value = meta[key]
        const parsed = toPositiveNumber(value)
        if (parsed > 0) return parsed
      }
      return 0
    }
    const readMetaText = (meta = {}, keys = []) => {
      if (!meta || typeof meta !== 'object') return ''
      for (const key of keys) {
        const value = meta[key]
        const text = String(value || '').trim()
        if (text) return text
      }
      return ''
    }

    const ledgerSnapshot = await loanLedgerService.loadLedgerSnapshot(loanId)
    const collectionMeta = ledgerSnapshot?.latestCollection?.metadata || {}
    const latestDisbursal = ledgerSnapshot?.latestDisbursal || null
    const collectionCaseRows = await db.query(
        `SELECT
          cc.id,
          cc.total_outstanding AS amount,
          cc.sanctioned_amount,
          cc.disbursed_amount,
          cc.interest_amount,
          cc.penalty_amount,
          cc.due_date,
          cc.disbursed_at,
          cc.customer_name,
          cc.mobile_number,
          cc.pan_number,
          cc.aadhaar_last4
       FROM collection_cases cc
       WHERE cc.loan_id = ?
       ORDER BY cc.updated_at DESC, cc.id DESC
       LIMIT 1`,
      [loanId]
    )
    const collectionCaseRow = collectionCaseRows[0] || null
    const collectionCaseMeta = {}
    const normalizedUserId = normalizeUserIdForForeignKey(row.user_id)
    const fallbackMobile = String(row.mobile_number || collectionCaseRow?.mobile_number || '').trim() || null
    const fallbackMobileLast10 = normalizeMobileLast10(fallbackMobile)
    let fallbackUserByMobile = null
    let fallbackPanByMobile = null

    if (!normalizedUserId && fallbackMobileLast10) {
      const userRowsByMobile = await db.query(
        `SELECT id, full_name
         FROM users
         WHERE RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(mobile_number), '+', ''), '-', ''), ' ', ''), '(', ''), 10) = ?
         ORDER BY id DESC
         LIMIT 1`,
        [fallbackMobileLast10]
      )
      fallbackUserByMobile = userRowsByMobile[0] || null
    }

    if (fallbackMobileLast10) {
      const panRowsByMobile = await db.query(
        `SELECT fullname
         FROM pan_details
         WHERE RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(mobile_number), '+', ''), '-', ''), ' ', ''), '(', ''), 10) = ?
         ORDER BY verified_at DESC, id DESC
         LIMIT 1`,
        [fallbackMobileLast10]
      )
      fallbackPanByMobile = panRowsByMobile[0] || null
    }
    const explicitTenureDays = Number.isFinite(Number(row.selected_tenure_days)) && Number(row.selected_tenure_days) > 0
      ? Number(row.selected_tenure_days)
      : (Number.isFinite(Number(row.tenure_days)) && Number(row.tenure_days) > 0
        ? Number(row.tenure_days)
        : null)
    const resolveTenureDays = () => {
      if (Number.isFinite(explicitTenureDays) && explicitTenureDays > 0) {
        return explicitTenureDays
      }
      return null
    }

    const fallbackSanctionedAmount = Number(
      collectionMeta.sanctionedAmount
      || readMetaNumber(collectionMeta, ['sanctioned_amount', 'sanctionedAmount', 'principalAmount'])
      || collectionMeta.disbursedAmount
      || readMetaNumber(collectionMeta, ['disbursed_amount', 'disbursedAmount'])
      || collectionCaseMeta.sanctionedAmount
      || readMetaNumber(collectionCaseMeta, ['sanctioned_amount', 'sanctionedAmount', 'principalAmount'])
      || collectionCaseMeta.disbursedAmount
      || readMetaNumber(collectionCaseMeta, ['disbursed_amount', 'disbursedAmount'])
      || collectionCaseRow?.sanctioned_amount
      || collectionCaseRow?.disbursed_amount
      || collectionCaseRow?.amount
      || latestDisbursal?.amount
      || row.sanctioned_amount
      || 0
    )
    const fallbackTenureDays = resolveTenureDays()
    if (!Number.isFinite(fallbackTenureDays) || fallbackTenureDays <= 0) {
      throw new Error('Loan tenure is missing or invalid for sanction letter render')
    }
    const fallbackProcessingFee = Number.isFinite(Number(row.processing_fee)) && Number(row.processing_fee) > 0
      ? Number(row.processing_fee)
      : (Number.isFinite(Number(collectionCaseMeta.processingFee)) && Number(collectionCaseMeta.processingFee) > 0
        ? Number(collectionCaseMeta.processingFee)
        : (readMetaNumber(collectionMeta, ['processing_fee', 'processingFee']) > 0
          ? readMetaNumber(collectionMeta, ['processing_fee', 'processingFee'])
          : (readMetaNumber(collectionCaseMeta, ['processing_fee', 'processingFee']) > 0
            ? readMetaNumber(collectionCaseMeta, ['processing_fee', 'processingFee'])
            : Math.round(fallbackSanctionedAmount * 0.10))))
    const fallbackGstAmount = Number.isFinite(Number(row.gst_amount)) && Number(row.gst_amount) > 0
      ? Number(row.gst_amount)
      : (Number.isFinite(Number(collectionCaseMeta.gstAmount)) && Number(collectionCaseMeta.gstAmount) > 0
        ? Number(collectionCaseMeta.gstAmount)
        : (readMetaNumber(collectionMeta, ['gst_amount', 'gstAmount']) > 0
          ? readMetaNumber(collectionMeta, ['gst_amount', 'gstAmount'])
          : (readMetaNumber(collectionCaseMeta, ['gst_amount', 'gstAmount']) > 0
            ? readMetaNumber(collectionCaseMeta, ['gst_amount', 'gstAmount'])
            : Math.round(fallbackProcessingFee * 0.18))))
    let fallbackTotalInterestCharge = 0
    if (explicitTenureDays === fallbackTenureDays && Number.isFinite(Number(row.total_interest_charge)) && Number(row.total_interest_charge) > 0) {
      fallbackTotalInterestCharge = Number(row.total_interest_charge)
    } else if (Number.isFinite(Number(collectionCaseMeta.totalInterestCharge)) && Number(collectionCaseMeta.totalInterestCharge) > 0) {
      fallbackTotalInterestCharge = Number(collectionCaseMeta.totalInterestCharge)
    } else if (readMetaNumber(collectionMeta, ['total_interest_charge', 'totalInterestCharge']) > 0) {
      fallbackTotalInterestCharge = readMetaNumber(collectionMeta, ['total_interest_charge', 'totalInterestCharge'])
    } else if (readMetaNumber(collectionCaseMeta, ['total_interest_charge', 'totalInterestCharge']) > 0) {
      fallbackTotalInterestCharge = readMetaNumber(collectionCaseMeta, ['total_interest_charge', 'totalInterestCharge'])
    } else {
      fallbackTotalInterestCharge = toPositiveNumber(collectionCaseRow?.interest_amount)
    }
    const fallbackFinalDisbursement = Number(
      row.final_disbursement
      || collectionMeta.disbursedAmount
      || readMetaNumber(collectionMeta, ['disbursed_amount', 'disbursedAmount'])
      || collectionCaseMeta.disbursedAmount
      || readMetaNumber(collectionCaseMeta, ['disbursed_amount', 'disbursedAmount'])
      || collectionCaseRow?.disbursed_amount
      || latestDisbursal?.amount
      || collectionCaseRow?.amount
      || (fallbackSanctionedAmount - fallbackProcessingFee - fallbackGstAmount)
      || 0
    )
    const shouldRecalculateFromInferredTenure = false

    const minimumDerivedRepaymentAmount = Math.round(fallbackSanctionedAmount + Math.max(0, fallbackTotalInterestCharge))
    const fallbackTotalRepaymentAmount = Number.isFinite(Number(row.total_repayment_amount)) && Number(row.total_repayment_amount) > 0
      ? Number(row.total_repayment_amount)
      : (Number.isFinite(Number(collectionCaseMeta.totalRepaymentAmount)) && Number(collectionCaseMeta.totalRepaymentAmount) > 0
        ? Number(collectionCaseMeta.totalRepaymentAmount)
        : (readMetaNumber(collectionMeta, ['total_repayment_amount', 'totalRepaymentAmount']) > 0
          ? readMetaNumber(collectionMeta, ['total_repayment_amount', 'totalRepaymentAmount'])
          : (readMetaNumber(collectionCaseMeta, ['total_repayment_amount', 'totalRepaymentAmount']) > 0
            ? readMetaNumber(collectionCaseMeta, ['total_repayment_amount', 'totalRepaymentAmount'])
            : Math.max(toPositiveNumber(collectionCaseRow?.amount), minimumDerivedRepaymentAmount))))
    const normalizedTotalRepaymentAmount = shouldRecalculateFromInferredTenure
      ? minimumDerivedRepaymentAmount
      : Math.max(fallbackTotalRepaymentAmount, minimumDerivedRepaymentAmount)
    const fallbackRepaymentDate = row.repayment_date
      || collectionMeta.dueDate
      || readMetaText(collectionMeta, ['due_date', 'dueDate'])
      || collectionCaseMeta.dueDate
      || readMetaText(collectionCaseMeta, ['due_date', 'dueDate'])
      || collectionCaseRow?.due_date
      || null
    const fallbackDisbursedAt = row.disbursed_at
      || latestDisbursal?.createdAt
      || collectionMeta.disbursedAt
      || readMetaText(collectionMeta, ['disbursed_at', 'disbursedAt'])
      || collectionCaseMeta.disbursedAt
      || readMetaText(collectionCaseMeta, ['disbursed_at', 'disbursedAt'])
      || collectionCaseRow?.disbursed_at
      || null

    let resolvedCustomerAddress = String(row.customer_address || '').trim()
    if (!resolvedCustomerAddress) {
      const aadhaarRequestId = String(row.aadhaar_request_id || '').trim()
      let addressRows = []
      if (aadhaarRequestId) {
        addressRows = await db.query(
          `SELECT address
           FROM e_aadhaar_verifications
           WHERE request_id = ?
             AND address IS NOT NULL
             AND TRIM(address) <> ''
           ORDER BY updated_at DESC, id DESC
           LIMIT 1`,
          [aadhaarRequestId]
        )
      } else if (fallbackMobileLast10) {
        addressRows = await db.query(
          `SELECT address
           FROM e_aadhaar_verifications
           WHERE RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(mobile_number), '+', ''), '-', ''), ' ', ''), '(', ''), 10) = ?
             AND address IS NOT NULL
             AND TRIM(address) <> ''
           ORDER BY updated_at DESC, id DESC
           LIMIT 1`,
          [fallbackMobileLast10]
        )
      }
      resolvedCustomerAddress = String(addressRows[0]?.address || '').trim()
    }

    const resolvedCustomerName = String(
      row.customer_name
      || collectionCaseRow?.customer_name
      || fallbackUserByMobile?.full_name
      || fallbackPanByMobile?.fullname
      || ''
    ).trim() || null

    return {
      ...row,
      user_id: normalizedUserId || normalizeUserIdForForeignKey(fallbackUserByMobile?.id),
      mobile_number: fallbackMobile,
      customer_name: resolvedCustomerName,
      customer_address: resolvedCustomerAddress || null,
      sanctioned_amount: fallbackSanctionedAmount,
      processing_fee: fallbackProcessingFee,
      gst_amount: fallbackGstAmount,
      final_disbursement: fallbackFinalDisbursement,
      tenure_days: fallbackTenureDays,
      total_interest_charge: fallbackTotalInterestCharge,
      total_repayment_amount: normalizedTotalRepaymentAmount,
      repayment_date: fallbackRepaymentDate,
      disbursed_at: fallbackDisbursedAt
    }
  }

  app.post('/api/loan-journey/borrower-signature', async (req, res) => {
    const loanId = String(req.body?.loanId || '').trim()
    const signatureDataUrl = String(req.body?.signatureDataUrl || '').trim()

    if (!loanId) {
      return res.status(400).json({ success: false, message: 'loanId is required' })
    }
    if (!signatureDataUrl || !signatureDataUrl.startsWith('data:image/')) {
      return res.status(400).json({ success: false, message: 'signatureDataUrl is required' })
    }
    if (signatureDataUrl.length > 2_000_000) {
      return res.status(413).json({ success: false, message: 'Signature image is too large' })
    }

    try {
      if (!await checkTermsRevision(req, res, loanId)) return
      const signingRevision = await latestTermsRevision(loanId)
      let html = null
      const rows = await db.query(
        `SELECT loan_id, user_id, customer_name, customer_address, date_of_birth, email, mobile_number,
                pan_number, aadhaar_last4, sanctioned_amount, processing_fee, gst_amount, final_disbursement,
                tenure_days, total_interest_charge, total_repayment_amount, repayment_date, disbursed_at,
                bank_name, account_last4, ifsc_code, borrower_signature_data, borrower_signature_signed_at
         FROM loan_journeys
         WHERE loan_id = ?
         LIMIT 1`,
        [loanId]
      )
      const row = rows[0]
      if (!row) {
        return res.status(404).json({ success: false, message: 'Loan not found' })
      }

      const signedAt = new Date()
      await db.execute(
        `UPDATE loan_journeys
         SET borrower_signature_data = ?,
             borrower_signature_signed_at = ?,
             updated_at = NOW()
         WHERE loan_id = ?`,
        [
          signatureDataUrl,
          signedAt,
          loanId
        ]
      )

      try {
        await db.execute(
          `UPDATE loan_journeys
           SET borrower_signature_ip_address = ?,
               borrower_signature_user_agent = ?,
               stage = CASE
                 WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN stage
                 WHEN last_error_code = 'TERMS_REVISED' THEN stage
                 ELSE 'SUMMARY_CONFIRMED'
               END,
               sanction_letter_sent_at = COALESCE(sanction_letter_sent_at, NOW()),
               updated_at = NOW()
           WHERE loan_id = ?`,
          [
            req.ip || null,
            String(req.headers?.['user-agent'] || '').trim() || null,
            loanId
          ]
        )
      } catch (_metadataError) {
        // Best-effort metadata update. Signature save should not fail here.
      }

      try {
        const renderRow = await resolveSanctionLetterRenderRow({
          ...row,
          borrower_signature_data: signatureDataUrl,
          borrower_signature_signed_at: signedAt
        })

        const sanctionLetter = buildSanctionLetterContent({
          loanId: renderRow.loan_id,
          customerName: renderRow.customer_name,
          customerAddress: renderRow.customer_address,
          dateOfBirth: renderRow.date_of_birth,
          disbursedAt: renderRow.disbursed_at,
          borrowerSignatureDataUri: signatureDataUrl,
          borrowerSignatureSignedAt: signedAt,
          email: renderRow.email,
          mobile: renderRow.mobile_number,
          panNumber: renderRow.pan_number,
          aadhaarLast4: renderRow.aadhaar_last4,
          sanctionedAmount: renderRow.sanctioned_amount,
          processingFee: renderRow.processing_fee,
          gstAmount: renderRow.gst_amount,
          finalDisbursement: renderRow.final_disbursement,
          tenureDays: renderRow.tenure_days,
          totalInterestCharge: renderRow.total_interest_charge,
          totalRepaymentAmount: renderRow.total_repayment_amount,
          repaymentDate: renderRow.repayment_date,
          bankName: renderRow.bank_name,
          accountLast4: renderRow.account_last4,
          ifscCode: renderRow.ifsc_code
        })

        html = String(sanctionLetter?.html || '').trim()
        if (signingRevision && !html) throw new Error('Updated sanction document could not be generated')
        if (String(req.body?.html || '').trim()) {
          console.warn('[SANCTION_SIGNATURE] Ignoring client-provided sanction letter HTML; persisting server-rendered HTML', { loanId })
        }
        if (html) {
          await db.execute(
            `UPDATE loan_journeys
             SET sanction_letter_html = ?, updated_at = NOW()
             WHERE loan_id = ?`,
            [html, loanId]
          )

          await db.execute(
            `INSERT INTO sanction_letter_documents
             (loan_id, user_id, document_status, sanction_letter_html, generated_source, generated_at, updated_at)
             VALUES (?, ?, 'AVAILABLE', ?, 'BORROWER_SIGNATURE', NOW(), NOW())
             ON DUPLICATE KEY UPDATE
               user_id = VALUES(user_id),
               document_status = 'AVAILABLE',
               sanction_letter_html = VALUES(sanction_letter_html),
               generated_source = VALUES(generated_source),
               generated_at = NOW(),
               updated_at = NOW()`,
            [loanId, normalizeUserIdForForeignKey(renderRow.user_id), html]
          )

          await persistSanctionLetterLinks({
            loanId,
            userId: normalizeUserIdForForeignKey(renderRow.user_id),
            generatedSource: 'BORROWER_SIGNATURE'
          })
        }
      } catch (_regenerationError) {
        if (signingRevision) throw _regenerationError
        // Preserve legacy behavior for unrevised loans.
      }

      if (signingRevision) {
        const currentRevision = await latestTermsRevision(loanId)
        if (currentRevision !== signingRevision) {
          return res.status(409).json({ success: false, code: 'TERMS_REVISED', message: 'Terms changed during signing. Reload and sign the latest offer.' })
        }
        await db.execute(`UPDATE loan_journeys SET stage = 'SUMMARY_CONFIRMED', last_error_code = NULL, last_error_message = NULL
          WHERE loan_id = ? AND last_error_code = 'TERMS_REVISED' AND borrower_signature_signed_at = ?`, [loanId, signedAt])
      }
      return res.json({
        success: true,
        loanId,
        signedAt,
        sanctionDate: signedAt.toISOString(),
        sanctionLetterHtml: html || null,
        acceptedAtText: signedAt.toLocaleString('en-IN', {
          weekday: 'short',
          day: '2-digit',
          month: 'short',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          timeZoneName: 'short'
        })
      })
    } catch (error) {
      console.error('[BORROWER_SIGNATURE] Failed', { loanId, error: error.message })
      return res.status(500).json({
        success: false,
        message: 'Failed to save borrower signature',
        error: error.message
      })
    }
  })

  async function persistAadhaarEsignState(loanId, updates = {}) {
    const fields = []
    const values = []
    const addField = (column, value) => {
      if (typeof value === 'undefined') return
      fields.push(`${column} = ?`)
      values.push(value)
    }

    addField('aadhaar_esign_request_id', updates.requestId ?? null)
    addField('aadhaar_esign_url', updates.esignUrl ?? null)
    addField('aadhaar_esign_status', updates.status ?? null)
    addField('aadhaar_esign_signed_pdf_url', updates.signedPdfUrl ?? null)
    addField('aadhaar_esign_completed_at', updates.completedAt ?? null)
    if (updates.callbackPayload !== undefined) {
      fields.push('aadhaar_esign_callback_payload = ?')
      values.push(JSON.stringify(updates.callbackPayload || {}))
    }

    if (!fields.length) return

    values.push(loanId)
    await db.execute(`UPDATE loan_journeys SET ${fields.join(', ')} WHERE loan_id = ?`, values)
  }

  const persistRenderedSanctionLetterHtml = async ({ row, html, generatedSource = 'REGENERATED_TEMPLATE' } = {}) => {
    const loanId = String(row?.loan_id || '').trim()
    const sanitizedHtml = String(html || '').trim()
    if (!loanId || !sanitizedHtml) return null

    const normalizedUserId = normalizeUserIdForForeignKey(row?.user_id)

    await db.execute(
      `UPDATE loan_journeys
       SET sanction_letter_html = ?, updated_at = NOW()
       WHERE loan_id = ?`,
      [sanitizedHtml, loanId]
    )

    await db.execute(
      `INSERT INTO sanction_letter_documents
       (loan_id, user_id, document_status, sanction_letter_html, generated_source, generated_at, updated_at)
       VALUES (?, ?, 'AVAILABLE', ?, ?, NOW(), NOW())
       ON DUPLICATE KEY UPDATE
         user_id = VALUES(user_id),
         document_status = 'AVAILABLE',
         sanction_letter_html = VALUES(sanction_letter_html),
         generated_source = VALUES(generated_source),
         generated_at = NOW(),
         updated_at = NOW()`,
      [
        loanId,
        normalizedUserId,
        sanitizedHtml,
        String(generatedSource || 'REGENERATED_TEMPLATE').trim() || 'REGENERATED_TEMPLATE'
      ]
    )

    return {
      loanId,
      userId: normalizedUserId,
      generatedSource: String(generatedSource || 'REGENERATED_TEMPLATE').trim() || 'REGENERATED_TEMPLATE'
    }
  }

  const logPayuWebhookEvent = async (req, payload = {}, status = 'RECEIVED') => {
    try {
      const hashValid = verifyPayuResponseHash(payload)
      let genericLogId = null
      if (typeof insertGeneralWebhookLog === 'function') {
        genericLogId = await insertGeneralWebhookLog(req, {
          source: 'payu',
          eventType: String(payload.status || payload.eventType || 'PAYU_WEBHOOK').trim() || 'PAYU_WEBHOOK',
          referenceId: String(payload.txnid || payload.mihpayid || payload.referenceId || '').trim() || null,
          signature: String(payload.hash || req.headers?.['x-webhook-signature'] || req.headers?.['x-signature'] || '').trim() || null,
          verified: hashValid,
          payload,
          headersJson: Object.fromEntries(
            Object.entries(req.headers || {}).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : String(value || '')])
          ),
          status
        })
      }
      if (typeof insertPayuWebhookEvent === 'function') {
        await insertPayuWebhookEvent(req, {
          loanId: String(payload.udf1 || '').trim() || null,
          userId: payload.udf2 ? Number(payload.udf2) : null,
          mobileNumber: String(payload.udf3 || '').trim() || null,
          email: String(payload.email || '').trim() || null,
          txnid: String(payload.txnid || '').trim() || null,
          mihpayid: String(payload.mihpayid || '').trim() || null,
          eventType: String(payload.status || payload.eventType || 'PAYU_WEBHOOK').trim() || 'PAYU_WEBHOOK',
          paymentStatus: String(payload.status || payload.eventType || status || '').trim().toUpperCase() || null,
          amount: payload.amount || null,
          hashValid,
          verified: hashValid,
          settlementStatus: status,
          signature: String(payload.hash || req.headers?.['x-webhook-signature'] || req.headers?.['x-signature'] || '').trim() || null,
          requestPayload: payload,
          responsePayload: payload,
          headersJson: Object.fromEntries(
            Object.entries(req.headers || {}).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : String(value || '')])
          ),
          ipAddress: req?.ip || null,
          userAgent: req?.headers?.['user-agent'] || null
        })
      }
      return genericLogId
    } catch (error) {
      console.error('PayU general webhook log failed:', error.message)
      return null
    }
  }

  const processPayuSuccess = async (req, res, payload, { respondWithRedirect = true } = {}) => {
    const loanId = String(payload.udf1 || '').trim()
    const txnid = String(payload.txnid || '').trim()
    const status = String(payload.status || '').trim().toUpperCase() || 'SUCCESS'

    try {
      await logPayuWebhookEvent(req, payload, 'SUCCESS')
      const isValid = verifyPayuResponseHash(payload)
      await upsertPaymentTransaction({
        loanId,
        userId: payload.udf2 ? Number(payload.udf2) : null,
        mobileNumber: String(payload.udf3 || '').trim() || null,
        email: String(payload.email || '').trim() || null,
        txnid,
        amount: payload.amount || 0,
        status: isValid ? status : 'HASH_MISMATCH',
        providerReferenceId: String(payload.mihpayid || '').trim() || null,
        responsePayload: payload,
        errorMessage: isValid ? null : 'Hash mismatch'
      })

      if (isValid && status === 'SUCCESS') {
        await upsertPaymentAllocationsForSuccess(txnid)
        await refreshLoanOperationalState(loanId)
        await logJourneyStepEvent({
          userId: payload.udf2 ? Number(payload.udf2) : null,
          mobileNumber: String(payload.udf3 || '').trim() || null,
          loanId,
          stepCode: 'PAYMENT_SUCCESS',
          stepNumber: 8,
          eventType: 'COMPLETED',
          eventStatus: 'SUCCESS',
          eventMessage: 'Payment completed successfully',
          responsePayload: {
            txnid,
            status,
            amount: payload.amount || 0
          }
        })
      }

      if (respondWithRedirect) {
        const target = new URL(PAYU_SUCCESS_REDIRECT_URL)
        target.searchParams.set('txnid', txnid)
        target.searchParams.set('loanId', loanId)
        target.searchParams.set('status', isValid ? status : 'HASH_MISMATCH')
        return res.redirect(target.toString())
      }

      return res.json({
        success: true,
        verified: isValid,
        status: isValid ? status : 'HASH_MISMATCH',
        txnid,
        loanId
      })
    } catch (error) {
      if (respondWithRedirect) {
        const target = new URL(PAYU_FAILURE_REDIRECT_URL)
        target.searchParams.set('txnid', txnid)
        target.searchParams.set('loanId', loanId)
        target.searchParams.set('reason', error.message || 'Payment handling failed')
        return res.redirect(target.toString())
      }

      return res.status(500).json({
        success: false,
        message: 'Payment handling failed',
        error: error.message || 'Unknown error'
      })
    }
  }

  const processPayuFailure = async (req, res, payload, { respondWithRedirect = true } = {}) => {
    const loanId = String(payload.udf1 || '').trim()
    const txnid = String(payload.txnid || '').trim()
    const reason = String(payload.error_Message || payload.error || payload.unmappedstatus || 'Payment failed').trim()

    await logPayuWebhookEvent(req, payload, 'FAILED')
    await upsertPaymentTransaction({
      loanId,
      userId: payload.udf2 ? Number(payload.udf2) : null,
      mobileNumber: String(payload.udf3 || '').trim() || null,
      email: String(payload.email || '').trim() || null,
      txnid,
      amount: payload.amount || 0,
      status: 'FAILED',
      providerReferenceId: String(payload.mihpayid || '').trim() || null,
      responsePayload: payload,
      errorMessage: reason
    })

    await logJourneyStepEvent({
      userId: payload.udf2 ? Number(payload.udf2) : null,
      mobileNumber: String(payload.udf3 || '').trim() || null,
      loanId,
      stepCode: 'PAYMENT_FAILURE',
      stepNumber: 8,
      eventType: 'FAILED',
      eventStatus: 'FAILED',
      eventMessage: reason || 'Payment failed',
      errorCode: 'PAYMENT_FAILED',
      responsePayload: payload
    })

    if (respondWithRedirect) {
      const target = new URL(PAYU_FAILURE_REDIRECT_URL)
      target.searchParams.set('txnid', txnid)
      target.searchParams.set('loanId', loanId)
      target.searchParams.set('reason', reason || 'Payment failed')
      return res.redirect(target.toString())
    }

    return res.json({
      success: true,
      status: 'FAILED',
      txnid,
      loanId,
      reason
    })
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

  const safeDateFromRepaymentDate = (value) => {
    const text = String(value || '').trim()
    if (!text) return null
    const [day, month, year] = text.split(/[/-]/).map((item) => Number(item))
    if (day && month && year) {
      const parsed = new Date(year, month - 1, day)
      return Number.isNaN(parsed.getTime()) ? null : parsed
    }
    const direct = new Date(text)
    if (!Number.isNaN(direct.getTime())) return direct
    return null
  }

  const formatDateForDb = (value) => {
    const date = safeDateFromRepaymentDate(value)
    return date ? date.toISOString().slice(0, 10) : null
  }

  const calculateDaysPastDue = (repaymentDate) => {
    const dueDate = safeDateFromRepaymentDate(repaymentDate)
    if (!dueDate) return 0
    const today = new Date()
    today.setHours(0, 0, 0, 0)
    dueDate.setHours(0, 0, 0, 0)
    return Math.max(0, Math.floor((today.getTime() - dueDate.getTime()) / (24 * 60 * 60 * 1000)))
  }

  const logJourneyStepEvent = async ({
    userId = null,
    mobileNumber = null,
    panNumber = null,
    loanId = null,
    stepCode = '',
    stepNumber = 1,
    eventType = 'SAVED',
    eventStatus = 'SUCCESS',
    errorCode = null,
    eventMessage = null,
    requestPayload = null,
    responsePayload = null
  } = {}) => {
    try {
      if (!stepCode) return
      await db.execute(
        `INSERT INTO journey_step_events
         (user_id, mobile_number, pan_number, loan_id, step_code, step_number, event_type, event_status, error_code, event_message, request_payload, response_payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          Number.isFinite(userId) ? userId : null,
          mobileNumber || null,
          panNumber || null,
          loanId || null,
          stepCode,
          Number.isFinite(Number(stepNumber)) ? Number(stepNumber) : 1,
          eventType,
          eventStatus,
          errorCode || null,
          eventMessage || null,
          requestPayload ? JSON.stringify(requestPayload) : null,
          responsePayload ? JSON.stringify(responsePayload) : null
        ]
      )
    } catch (error) {
      console.error('Journey step event log error:', error.message)
    }
  }

  const upsertPaymentAllocationsForSuccess = async (txnid) => loanLedgerService.rebuildPaymentAllocationsForTransaction(txnid)

  const refreshLoanOperationalState = async (loanId) => loanLedgerService.syncLoanOperationalState(loanId)
  const loadLoanLedgerSnapshot = async (loanId) => loanLedgerService.loadLedgerSnapshot(loanId)

  const markLoanAsDisbursed = async ({ loan, loanId, productId, amount, referenceId, context = 'manual', utrNumber = null, bankTransferStatus = null, bankTransferReference = null, bankTransferProvider = null }) => {
    let updateResult = await db.execute(
      `UPDATE loan_journeys
       SET stage = 'DISBURSED',
           disbursed_at = COALESCE(disbursed_at, NOW()),
           utr_number = COALESCE(utr_number, ?),
           bank_transfer_status = COALESCE(bank_transfer_status, ?),
           bank_transfer_reference = COALESCE(bank_transfer_reference, ?),
           bank_transfer_provider = COALESCE(bank_transfer_provider, ?)
       WHERE loan_id = ?`,
      [utrNumber || null, bankTransferStatus || null, bankTransferReference || null, bankTransferProvider || null, loanId]
    )
    if (!Number(updateResult?.affectedRows || 0)) {
      await upsertLoanJourneyFromCollectionCase(loanId)
      updateResult = await db.execute(
        `UPDATE loan_journeys
         SET stage = 'DISBURSED',
             disbursed_at = COALESCE(disbursed_at, NOW()),
             utr_number = COALESCE(utr_number, ?),
             bank_transfer_status = COALESCE(bank_transfer_status, ?),
             bank_transfer_reference = COALESCE(bank_transfer_reference, ?),
             bank_transfer_provider = COALESCE(bank_transfer_provider, ?)
         WHERE loan_id = ?`,
        [utrNumber || null, bankTransferStatus || null, bankTransferReference || null, bankTransferProvider || null, loanId]
      )
    }
    await refreshLoanOperationalState(loanId)
    if (typeof appendLoanLedgerEntry === 'function') {
      await appendLoanLedgerEntry({
        loanId,
        userId: Number.isFinite(Number(loan?.user_id)) ? Number(loan.user_id) : null,
        entryType: 'DISBURSAL',
        direction: 'DEBIT',
        amount: Number(amount || 0),
        referenceType: 'HUBBLE_VOUCHER',
        referenceId: referenceId || loanId,
        status: 'SUCCESS',
        sourceTable: 'loan_journeys',
        metadata: {
          productId: productId || null,
          context
        }
      })
    }
    await logJourneyStepEvent({
      userId: Number.isFinite(Number(loan?.user_id)) ? Number(loan.user_id) : null,
      mobileNumber: loan?.mobile_number || null,
      loanId,
      stepCode: 'DISBURSAL_COMPLETED',
      stepNumber: 7,
      eventType: 'COMPLETED',
      eventStatus: 'SUCCESS',
      eventMessage: context === 'manual'
        ? 'Loan marked as disbursed'
        : 'Loan marked as disbursed without Hubble voucher order',
      responsePayload: {
        productId: productId || null,
        amount: Number(amount || 0),
        referenceId: referenceId || null,
        hubbleVoucherEnabled: Boolean(HUBBLE_VOUCHER_ENABLED),
        context
      }
    })

    const normalizedLoanEmail = String(loan?.email || '').trim().toLowerCase()
    if (!normalizedLoanEmail) {
      console.warn('[SANCTION_EMAIL] Loan disbursed without email; skipping sanction email', { loanId })
      return
    }

    try {
      const emailResult = await attemptSanctionEmailForLoan(loanId, { preserveStage: true })
      if (!emailResult?.email_sent) {
        await scheduleSanctionEmailRetry(
          loanId,
          emailResult?.email_delivery_error || 'Sanction email send was not confirmed after disbursal',
          0
        )
      }
      console.log('[SANCTION_EMAIL] Disbursal-triggered sanction email processed', {
        loanId,
        email: emailResult?.sent_email || normalizedLoanEmail,
        emailSent: Boolean(emailResult?.email_sent),
        emailDeliveryStatus: emailResult?.email_delivery_status || null
      })
    } catch (error) {
      await scheduleSanctionEmailRetry(loanId, error.message, 0)
      console.error('[SANCTION_EMAIL] Disbursal-triggered sanction email failed; retry scheduled', {
        loanId,
        error: error.message
      })
    }
  }

  const refreshAllCollectionCases = async () => loanLedgerService.syncEligibleLoanStates()

  setTimeout(() => {
    refreshAllCollectionCases().catch(() => {})
  }, 3000)

  const collectionRefreshIntervalMs = 15 * 60 * 1000
  setInterval(() => {
    refreshAllCollectionCases().catch(() => {})
  }, collectionRefreshIntervalMs)

  const findActiveLoan = async ({ userId = null, mobile = '', panNumber = '' } = {}) => {
    const conditions = []
    const params = []

    if (Number.isFinite(userId) && Number(userId) > 0) {
      conditions.push('lj.user_id = ?')
      params.push(Number(userId))
    }
    const cleanMobile = String(mobile || '').replace(/\D/g, '')
    const mobile10 = cleanMobile.slice(-10)
    if (mobile10 && mobile10.length === 10) {
      conditions.push('(lj.mobile_number = ? OR RIGHT(REGEXP_REPLACE(lj.mobile_number, "[^0-9]", ""), 10) = ?)')
      params.push(mobile10, mobile10)
    } else if (mobile) {
      conditions.push('lj.mobile_number = ?')
      params.push(mobile)
    }

    const cleanPan = String(panNumber || '').trim().toUpperCase()
    if (cleanPan) {
      conditions.push('(lj.pan_number = ? OR UPPER(TRIM(lj.pan_number)) = ?)')
      params.push(cleanPan, cleanPan)
    }

    if (!conditions.length) return null

    const rows = await db.query(
      `SELECT lj.loan_id, lj.repayment_date,
              COALESCE(lj.total_repayment_amount, lj.sanctioned_amount, 0) AS stored_total_repayment_amount,
              COALESCE(lj.sanctioned_amount, 0) AS sanctioned_amount,
              COALESCE(lj.final_disbursement, lj.sanctioned_amount, 0) AS final_disbursement,
              COALESCE(lj.total_interest_charge, 0) AS total_interest_charge,
              COALESCE(lj.selected_tenure_days, lj.tenure_days) AS tenure_days,
              lj.selected_tenure_days,
              lj.disbursed_at,
              COALESCE(lj.payment_status, '') AS payment_status,
              lj.closed_at
       FROM loan_journeys lj
       WHERE (${conditions.join(' OR ')})
         AND lj.stage = 'DISBURSED'
         AND lj.closed_at IS NULL
         AND UPPER(COALESCE(lj.payment_status, '')) NOT IN ('PAID', 'OVERPAID', 'CLOSED')
       ORDER BY lj.created_at DESC, lj.id DESC
      LIMIT 1`,
      params
    )

    const loan = rows[0] || null
    if (!loan) return null

    const ledgerSnapshot = await loadLoanLedgerSnapshot(loan.loan_id)
    const repaymentBreakdown = resolveRepaymentAmountBreakdown(loan, ledgerSnapshot)

    return {
      ...loan,
      total_repayment_amount: repaymentBreakdown.totalRepaymentAmount,
      due_amount: repaymentBreakdown.dueAmount,
      base_repayment_due: repaymentBreakdown.baseRepaymentDue,
      collection_due_amount: repaymentBreakdown.collectionDueAmount,
      penalty_late_interest: repaymentBreakdown.penaltyLateInterest,
      early_repayment_interest_days: repaymentBreakdown.billableInterestDays,
      minimum_interest_days: repaymentBreakdown.minimumInterestDays,
      overpaid_amount: repaymentBreakdown.overpaidAmount,
      payment_state: repaymentBreakdown.paymentState
    }
  }

  // Same rule as findReusableLeadJourney: only the loan's own records say whether money went out.
  // A collection case is not evidence (see the note above that helper).
  const hasDisbursalEvidenceForLoan = async (loanId) => {
    const normalizedLoanId = String(loanId || '').trim()
    if (!normalizedLoanId) return false

    const rows = await db.query(
      `SELECT
         EXISTS(
           SELECT 1
           FROM loan_journeys lj
           WHERE lj.loan_id = ?
             AND (
               UPPER(COALESCE(lj.stage, '')) = 'DISBURSED'
               OR lj.disbursed_at IS NOT NULL
             )
         ) AS has_journey_disbursed,
         EXISTS(
           SELECT 1
           FROM loan_applications la
           WHERE la.loan_id = ?
             AND UPPER(COALESCE(la.application_status, '')) = 'DISBURSED'
         ) AS has_application_disbursed,
         EXISTS(
           SELECT 1
           FROM loan_ledger_entries lle
           WHERE lle.loan_id = ?
             AND UPPER(COALESCE(lle.entry_type, '')) = 'DISBURSAL'
             AND UPPER(COALESCE(lle.status, '')) = 'SUCCESS'
         ) AS has_ledger_disbursal`,
      [normalizedLoanId, normalizedLoanId, normalizedLoanId]
    )
    const evidence = rows[0] || {}
    return [
      Number(evidence.has_journey_disbursed || 0) > 0,
      Number(evidence.has_application_disbursed || 0) > 0,
      Number(evidence.has_ledger_disbursal || 0) > 0
    ].some(Boolean)
  }

  // A customer keeps one loan ID from the moment it is created until that loan is closed: the
  // pending journey is reused on every return visit, and a fresh ID is minted only once the previous
  // loan is disbursed and paid off (or rejected). Whether a loan went live is read from the loan's own
  // records (journey stage / disbursed_at, a successful DISBURSAL ledger entry, a DISBURSED
  // application). A collection_cases row is deliberately not treated as proof: cases get opened on
  // never-disbursed journeys (an older backend copy did that to 15 pending loans on 22 Oct 2026), and
  // every login then produced a new loan ID for the same customer.
  const findReusableLeadJourney = async ({ userId = null, mobile = '', panNumber = '', loanId = '' } = {}) => {
    const normalizedLoanId = String(loanId || '').trim()
    if (normalizedLoanId) {
      const specificRows = await db.query(
        `SELECT lj.loan_id, lj.stage, lj.payment_status, lj.closed_at,
                lj.customer_name, lj.customer_address, lj.date_of_birth, lj.email,
                lj.mobile_number, lj.pan_number, lj.aadhaar_request_id, lj.aadhaar_last4,
                lj.sanctioned_amount, lj.processing_fee, lj.gst_amount, lj.final_disbursement,
                lj.tenure_days, lj.total_interest_charge, lj.total_repayment_amount,
                lj.repayment_date, lj.bank_name, lj.account_last4, lj.ifsc_code, lj.sanction_letter_html
         FROM loan_journeys lj
         WHERE lj.loan_id = ?
           AND UPPER(COALESCE(lj.stage, '')) <> 'DISBURSED'
           AND lj.disbursed_at IS NULL
           AND lj.closed_at IS NULL
           AND COALESCE(lj.last_error_code, '') <> 'SUPERSEDED'
           AND UPPER(COALESCE(lj.payment_status, '')) NOT IN ('PAID', 'OVERPAID', 'CLOSED')
           AND NOT EXISTS (
             SELECT 1
             FROM loan_ledger_entries lle
             WHERE (lle.loan_id = lj.loan_id OR lle.reference_id = lj.loan_id)
               AND UPPER(COALESCE(lle.entry_type, '')) = 'DISBURSAL'
               AND UPPER(COALESCE(lle.status, '')) = 'SUCCESS'
           )
           AND NOT EXISTS (
             SELECT 1
             FROM loan_applications la
             WHERE la.loan_id = lj.loan_id
               AND UPPER(COALESCE(la.application_status, '')) = 'DISBURSED'
           )
         LIMIT 1`,
        [normalizedLoanId]
      )
      if (specificRows[0]?.loan_id) {
        return specificRows[0]
      }
    }

    const conditions = []
    const params = []

    if (Number.isFinite(userId) && Number(userId) > 0) {
      conditions.push('lj.user_id = ?')
      params.push(Number(userId))
    }
    const cleanMobile = String(mobile || '').replace(/\D/g, '')
    const mobile10 = cleanMobile.slice(-10)
    if (mobile10 && mobile10.length === 10) {
      conditions.push('(lj.mobile_number = ? OR RIGHT(REGEXP_REPLACE(lj.mobile_number, "[^0-9]", ""), 10) = ?)')
      params.push(mobile10, mobile10)
    } else if (mobile) {
      conditions.push('lj.mobile_number = ?')
      params.push(mobile)
    }

    const cleanPan = String(panNumber || '').trim().toUpperCase()
    if (cleanPan) {
      conditions.push('(lj.pan_number = ? OR UPPER(TRIM(lj.pan_number)) = ?)')
      params.push(cleanPan, cleanPan)
    }

    if (!conditions.length) return null

    const rows = await db.query(
      `SELECT lj.loan_id, lj.stage, lj.payment_status, lj.closed_at,
              lj.customer_name, lj.customer_address, lj.date_of_birth, lj.email,
              lj.mobile_number, lj.pan_number, lj.aadhaar_request_id, lj.aadhaar_last4,
              lj.sanctioned_amount, lj.processing_fee, lj.gst_amount, lj.final_disbursement,
              lj.tenure_days, lj.total_interest_charge, lj.total_repayment_amount,
              lj.repayment_date, lj.bank_name, lj.account_last4, lj.ifsc_code, lj.sanction_letter_html
       FROM loan_journeys lj
       WHERE (${conditions.join(' OR ')})
         AND UPPER(COALESCE(lj.stage, '')) <> 'DISBURSED'
         AND lj.disbursed_at IS NULL
         AND lj.closed_at IS NULL
         AND COALESCE(lj.last_error_code, '') <> 'SUPERSEDED'
         AND UPPER(COALESCE(lj.payment_status, '')) NOT IN ('PAID', 'OVERPAID', 'CLOSED')
         AND NOT EXISTS (
           SELECT 1
           FROM loan_ledger_entries lle
           WHERE (lle.loan_id = lj.loan_id OR lle.reference_id = lj.loan_id)
             AND UPPER(COALESCE(lle.entry_type, '')) = 'DISBURSAL'
             AND UPPER(COALESCE(lle.status, '')) = 'SUCCESS'
         )
         AND NOT EXISTS (
           SELECT 1
           FROM loan_applications la
           WHERE la.loan_id = lj.loan_id
             AND UPPER(COALESCE(la.application_status, '')) = 'DISBURSED'
         )
       -- The journey furthest along wins (signed, then later stage), the newest only breaks ties, so
       -- a customer returns to the loan they already signed instead of a fresher, emptier one.
       ORDER BY (lj.borrower_signature_signed_at IS NOT NULL) DESC,
                FIELD(lj.stage, 'EMAIL_AADHAAR_VERIFIED', 'APPLICATION_CLEARED', 'SUMMARY_CONFIRMED', 'DISBURSEMENT_READY') DESC,
                lj.created_at DESC, lj.id DESC
       LIMIT 1`,
      params
    )

    return rows[0] || null
  }

  app.get('/api/repayments', async (req, res) => {
    res.set({
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
      Pragma: 'no-cache',
      Expires: '0'
    })

    const userId = req.query?.userId ? Number(req.query.userId) : null
    const mobile = String(req.query?.mobile || '').trim()

    if (!Number.isFinite(userId) && !mobile) {
      return res.status(400).json({ success: false, message: 'userId or mobile is required' })
    }

    const loadRepaymentLoans = async ({ mobileOverride = null } = {}) => {
      const conditions = []
      const params = []
      if (Number.isFinite(userId)) {
        conditions.push('lj.user_id = ?')
        params.push(userId)
      }
      const resolvedMobile = String(mobileOverride || mobile || '').trim()
      if (resolvedMobile) {
        conditions.push('lj.mobile_number = ?')
        params.push(resolvedMobile)
      }

      const loans = await db.query(
        `SELECT
          lj.loan_id,
          lj.user_id,
          lj.mobile_number,
          lj.email,
          lj.customer_name,
          lj.pan_number,
          lj.aadhaar_last4,
          lj.sanctioned_amount,
          lj.total_repayment_amount,
          lj.repayment_date,
          lj.stage,
          lj.created_at,
          lj.final_disbursement,
          lj.total_interest_charge,
          lj.disbursed_at,
          lj.last_payment_at,
          lj.payment_status,
          lj.tenure_days,
          lj.selected_tenure_days,
          lj.processing_fee,
          lj.gst_amount,
          cc.id AS collection_case_id,
          cc.status AS collection_status,
          cc_case.disbursed_at AS collection_case_disbursed_at,
          cc_case.due_date AS collection_case_due_date,
          JSON_UNQUOTE(JSON_EXTRACT(cc.metadata_json, '$.bucketCode')) AS bucket_code,
          JSON_UNQUOTE(JSON_EXTRACT(cc.metadata_json, '$.daysPastDue')) AS days_past_due,
          COALESCE(
            cc.amount,
            JSON_UNQUOTE(JSON_EXTRACT(cc.metadata_json, '$.dueAmount')),
            JSON_UNQUOTE(JSON_EXTRACT(cc.metadata_json, '$.due_amount'))
          ) AS collection_total_outstanding,
          JSON_UNQUOTE(JSON_EXTRACT(cc.metadata_json, '$.principalOutstanding')) AS collection_principal_outstanding,
          JSON_UNQUOTE(JSON_EXTRACT(cc.metadata_json, '$.interestOutstanding')) AS collection_interest_outstanding,
          JSON_UNQUOTE(JSON_EXTRACT(cc.metadata_json, '$.chargesOutstanding')) AS collection_charges_outstanding,
          JSON_UNQUOTE(JSON_EXTRACT(cc.metadata_json, '$.customerName')) AS collection_customer_name,
          JSON_UNQUOTE(JSON_EXTRACT(cc.metadata_json, '$.mobileNumber')) AS collection_mobile_number,
          JSON_UNQUOTE(JSON_EXTRACT(cc.metadata_json, '$.panNumber')) AS collection_pan_number,
          JSON_UNQUOTE(JSON_EXTRACT(cc.metadata_json, '$.aadhaarLast4')) AS collection_aadhaar_last4,
          JSON_UNQUOTE(JSON_EXTRACT(cc.metadata_json, '$.disbursedAt')) AS collection_disbursed_at,
          JSON_UNQUOTE(JSON_EXTRACT(cc.metadata_json, '$.dueDate')) AS collection_due_date,
          JSON_UNQUOTE(JSON_EXTRACT(cc.metadata_json, '$.sanctionedAmount')) AS collection_sanctioned_amount,
          JSON_UNQUOTE(JSON_EXTRACT(cc.metadata_json, '$.disbursedAmount')) AS collection_disbursed_amount,
          JSON_UNQUOTE(JSON_EXTRACT(cc.metadata_json, '$.interestAmount')) AS collection_interest_amount,
          JSON_UNQUOTE(JSON_EXTRACT(cc.metadata_json, '$.penaltyAmount')) AS collection_penalty_amount,
          la.interest_rate
       FROM loan_journeys lj
         LEFT JOIN loan_applications la ON la.loan_id = lj.loan_id
         LEFT JOIN (
           SELECT l1.loan_id, l1.id, l1.status, l1.amount, l1.metadata_json, l1.created_at, l1.updated_at
           FROM loan_ledger_entries l1
           INNER JOIN (
             SELECT loan_id, MAX(id) AS latest_id
             FROM loan_ledger_entries
             WHERE entry_type = 'COLLECTION_SNAPSHOT'
             GROUP BY loan_id
           ) latest ON latest.loan_id = l1.loan_id AND latest.latest_id = l1.id
           WHERE l1.entry_type = 'COLLECTION_SNAPSHOT'
         ) cc ON cc.loan_id = lj.loan_id
         LEFT JOIN collection_cases cc_case ON cc_case.loan_id = lj.loan_id
         WHERE (${conditions.join(' OR ')})
           AND lj.stage = 'DISBURSED'
         ORDER BY lj.created_at DESC, lj.id DESC`,
        params
      )

      return loans
    }

    try {
      await backfillMissingDisbursedJourneysForActor({ userId, mobile })
      let loans = await loadRepaymentLoans()

      if (!loans.length && Number.isFinite(userId) && !mobile) {
        const fallbackMobile = String(Math.trunc(userId)).trim()
        if (/^\d{10,15}$/.test(fallbackMobile)) {
          loans = await loadRepaymentLoans({ mobileOverride: fallbackMobile })
        }
      }

      const snapshotEntries = await Promise.all(
        loans.map(async (loan) => {
          const snapshot = await loadLoanLedgerSnapshot(loan.loan_id)
          return [String(loan.loan_id || ''), snapshot]
        })
      )
      const snapshotMap = new Map(snapshotEntries)

      const rows = loans.map((loan) => {
        const ledgerSnapshot = snapshotMap.get(String(loan.loan_id || '')) || null
        const repaymentBreakdown = resolveRepaymentAmountBreakdown(loan, ledgerSnapshot)
        const collectionCustomerName = String(loan.collection_customer_name || '').trim()
        const collectionMobile = String(loan.collection_mobile_number || '').trim()

        return {
          loanId: loan.loan_id,
          userId: loan.user_id,
          mobile: loan.mobile_number || collectionMobile,
          email: loan.email,
          customerName: loan.customer_name || collectionCustomerName,
          panNumber: loan.pan_number || loan.collection_pan_number || null,
          aadhaarLast4: loan.aadhaar_last4 || loan.collection_aadhaar_last4 || null,
          sanctionedAmount: Number(loan.sanctioned_amount || loan.collection_sanctioned_amount || 0),
          disbursedAmount: Number(loan.final_disbursement || loan.collection_disbursed_amount || loan.sanctioned_amount || 0),
          totalRepaymentAmount: repaymentBreakdown.totalRepaymentAmount,
          baseRepaymentDue: repaymentBreakdown.baseRepaymentDue,
          collectionDueAmount: repaymentBreakdown.collectionDueAmount,
          penaltyLateInterest: repaymentBreakdown.penaltyLateInterest,
          totalPaid: repaymentBreakdown.totalPaid,
          lastPaymentAmount: ledgerSnapshot ? Math.max(0, Number(ledgerSnapshot.lastPaymentAmount || 0)) : 0,
          dueAmount: repaymentBreakdown.dueAmount,
          overpaidAmount: repaymentBreakdown.overpaidAmount,
          disbursedAt: toNullableText(loan.disbursed_at) || toNullableText(loan.collection_case_disbursed_at) || toNullableText(loan.collection_disbursed_at) || repaymentBreakdown.disbursedAt || null,
          repaymentDate: loan.repayment_date || loan.collection_case_due_date || loan.collection_due_date || null,
          dueDate: loan.repayment_date || loan.collection_case_due_date || loan.collection_due_date || null,
          stage: loan.stage || null,
          collectionStatus: loan.collection_status || null,
          collectionCaseId: loan.collection_case_id || null,
          bucketCode: loan.bucket_code || null,
          daysPastDue: Number(loan.days_past_due || 0),
          principalOutstanding: Number(loan.collection_principal_outstanding || 0),
          interestOutstanding: Number(loan.collection_interest_outstanding || 0),
          chargesOutstanding: Number(loan.collection_charges_outstanding || 0),
          interestRateValue: loan.interest_rate_value != null ? Number(loan.interest_rate_value) : null,
          interestRateUnit: loan.interest_rate_unit || null,
          interestAmount: repaymentBreakdown.interestAmount,
          accruedInterest: repaymentBreakdown.accruedInterest,
          elapsedDays: repaymentBreakdown.elapsedDays,
          tenureDays: repaymentBreakdown.tenureDays,
          earlyRepaymentInterestDays: repaymentBreakdown.billableInterestDays,
          minimumInterestDays: repaymentBreakdown.minimumInterestDays,
          penaltyRateValue: loan.penalty_rate_value != null ? Number(loan.penalty_rate_value) : null,
          penaltyRateUnit: loan.penalty_rate_unit || null,
          penaltyAmount: repaymentBreakdown.penaltyLateInterest,
          createdAt: loan.created_at || null,
          latestPaymentAt: ledgerSnapshot?.lastPaymentAt || loan.last_payment_at || null,
          paymentStatus: repaymentBreakdown.paymentState
        }
      })

      return res.json({ success: true, loans: rows })
    } catch (error) {
      return res.status(500).json({ success: false, message: 'Failed to fetch repayment data', error: error.message })
    }
  })

  app.post('/api/create-payment', async (req, res) => {
    const loanId = String(req.body?.loanId || '').trim()
    const userId = req.body?.userId ? Number(req.body.userId) : null
    const mobile = String(req.body?.mobile || '').trim()
    const requestedPaymentAmount = Number(
      req.body?.paymentAmount
      ?? req.body?.partialAmount
      ?? req.body?.amount
      ?? 0
    )

    if (!loanId) {
      return res.status(400).json({ success: false, message: 'loanId is required' })
    }
    if (!PAYU_KEY || !PAYU_SALT) {
      return res.status(500).json({ success: false, message: 'PayU is not configured' })
    }

    try {
      const loan = await loadLoanForPayment({ loanId, userId, mobile })

      if (!loan) {
        return res.status(404).json({ success: false, message: 'Loan not found for payment' })
      }

      const paymentSnapshot = await loadLoanLedgerSnapshot(loanId)
      const repaymentBreakdown = resolveRepaymentAmountBreakdown(loan, paymentSnapshot)
      const totalRepaymentAmount = repaymentBreakdown.totalRepaymentAmount
      const totalPaid = repaymentBreakdown.totalPaid
      const baseRepaymentDue = repaymentBreakdown.baseRepaymentDue
      const collectionDueAmount = repaymentBreakdown.collectionDueAmount
      const penaltyLateInterest = repaymentBreakdown.penaltyLateInterest
      const dueAmount = repaymentBreakdown.dueAmount

      if (!(dueAmount > 0)) {
        return res.status(409).json({ success: false, message: 'This loan is already fully paid', totalPaid, dueAmount: 0 })
      }

      const resolvedPaymentAmount = requestedPaymentAmount > 0
        ? Math.min(requestedPaymentAmount, dueAmount)
        : dueAmount
      const amount = formatPayuAmount(resolvedPaymentAmount)
      const txnid = `PAY${Date.now()}${Math.floor(Math.random() * 1000)}`
      const paramsForPayu = {
        key: PAYU_KEY,
        txnid,
        amount,
        productinfo: `Loan Repayment ${loan.loan_id}`,
        firstname: String(loan.customer_name || 'Customer').trim(),
        email: String(loan.email || 'support@example.com').trim(),
        phone: String(loan.mobile_number || '').trim(),
        surl: `${PAYU_CALLBACK_BASE_URL}/api/payment/success`,
        furl: `${PAYU_CALLBACK_BASE_URL}/api/payment/failure`,
        udf1: loan.loan_id,
        udf2: String(loan.user_id || ''),
        udf3: String(loan.mobile_number || ''),
        udf4: '',
        udf5: ''
      }

      const hash = buildPayuHash(paramsForPayu)

      await upsertPaymentTransaction({
        loanId: loan.loan_id,
        userId: loan.user_id,
        mobileNumber: loan.mobile_number,
        email: loan.email,
        txnid,
        amount,
        status: 'PENDING',
        requestPayload: paramsForPayu,
        responsePayload: { action: PAYU_PAYMENT_URL, hash }
      })

      return res.json({
        success: true,
        totalRepaymentAmount,
        baseRepaymentDue,
        collectionDueAmount,
        penaltyLateInterest,
        totalPaid,
        dueAmount,
        interestAmount: repaymentBreakdown.interestAmount,
        earlyRepaymentInterestDays: repaymentBreakdown.billableInterestDays,
        minimumInterestDays: repaymentBreakdown.minimumInterestDays,
        requestedPaymentAmount: requestedPaymentAmount > 0 ? requestedPaymentAmount : dueAmount,
        payableAmount: resolvedPaymentAmount,
        action: PAYU_PAYMENT_URL,
        ...paramsForPayu,
        hash
      })
    } catch (error) {
      return res.status(500).json({ success: false, message: 'Failed to create payment request', error: error.message })
    }
  })

  app.get('/api/loan-journey/payu-checkout/:loanId', async (req, res) => {
    const loanId = String(req.params?.loanId || '').trim()
    const mobile = String(req.query?.mobile || '').trim()
    const userId = req.query?.userId ? Number(req.query.userId) : null
    const requestedPaymentAmount = Number(
      req.query?.paymentAmount
      ?? req.query?.partialAmount
      ?? req.query?.amount
      ?? 0
    )

    if (!loanId) {
      return res.status(400).send('loanId is required')
    }
    if (!PAYU_KEY || !PAYU_SALT) {
      return res.status(500).send('PayU is not configured')
    }

    try {
      const loan = await loadLoanForPayment({ loanId, userId, mobile })

      if (!loan) {
        return res.status(404).send('Loan not found for payment')
      }

      const paymentSnapshot = await loadLoanLedgerSnapshot(loanId)
      const repaymentBreakdown = resolveRepaymentAmountBreakdown(loan, paymentSnapshot)
      const dueAmount = repaymentBreakdown.dueAmount

      if (!(dueAmount > 0)) {
        return res.status(409).send('This loan is already fully paid')
      }

      const resolvedPaymentAmount = requestedPaymentAmount > 0
        ? Math.min(requestedPaymentAmount, dueAmount)
        : dueAmount
      const amount = formatPayuAmount(resolvedPaymentAmount)
      const txnid = `PAY${Date.now()}${Math.floor(Math.random() * 1000)}`
      const paramsForPayu = {
        key: PAYU_KEY,
        txnid,
        amount,
        productinfo: `Loan Repayment ${loan.loan_id}`,
        firstname: String(loan.customer_name || 'Customer').trim(),
        email: String(loan.email || 'support@example.com').trim(),
        phone: String(loan.mobile_number || '').trim(),
        surl: `${PAYU_CALLBACK_BASE_URL}/api/payment/success`,
        furl: `${PAYU_CALLBACK_BASE_URL}/api/payment/failure`,
        udf1: loan.loan_id,
        udf2: String(loan.user_id || ''),
        udf3: String(loan.mobile_number || ''),
        udf4: '',
        udf5: ''
      }

      const hash = buildPayuHash(paramsForPayu)

      await upsertPaymentTransaction({
        loanId: loan.loan_id,
        userId: loan.user_id,
        mobileNumber: loan.mobile_number,
        email: loan.email,
        txnid,
        amount,
        status: 'PENDING',
        requestPayload: paramsForPayu,
        responsePayload: { action: PAYU_PAYMENT_URL, hash }
      })

      return res.type('html').send(buildPayuCheckoutHtml({
        action: PAYU_PAYMENT_URL,
        ...paramsForPayu,
        hash
      }))
    } catch (error) {
      console.error('[PAYU_CHECKOUT] Failed', { loanId, error: error.message })
      return res.status(500).send(`Failed to create PayU checkout: ${error.message}`)
    }
  })

  app.post('/api/payment/success', async (req, res) => {
    const payload = req.body && typeof req.body === 'object' ? req.body : {}
    return processPayuSuccess(req, res, payload)
  })

  app.post('/api/payment/failure', async (req, res) => {
    const payload = req.body && typeof req.body === 'object' ? req.body : {}
    return processPayuFailure(req, res, payload)
  })

  app.all('/api/webhooks/payu', async (req, res) => {
    const payload = req.body && typeof req.body === 'object' ? req.body : {}
    const status = String(payload.status || payload.eventType || '').trim().toUpperCase()

    if (status === 'SUCCESS' || status === 'CAPTURED') {
      return processPayuSuccess(req, res, payload, { respondWithRedirect: false })
    }

    if (status === 'FAILED' || status === 'FAILURE' || status === 'ERROR') {
      return processPayuFailure(req, res, payload, { respondWithRedirect: false })
    }

    await logPayuWebhookEvent(req, payload, 'RECEIVED')
    return res.json({ success: true, message: 'PayU webhook received' })
  })

  app.post('/api/apply-loan', async (req, res) => {
    const { userId, kioskId, amount, interest, tenure, bankName } = req.body
    try {
      const normalizedUserId = Number(userId)
      if (!Number.isFinite(normalizedUserId)) {
        return res.status(400).json({ success: false, message: 'Valid userId is required' })
      }

      const userRows = await db.query(
        `SELECT pan_number
         FROM users
         WHERE id = ?
         LIMIT 1`,
        [normalizedUserId]
      )
      const userPanNumber = normalizeBlacklistPan(userRows[0]?.pan_number || '')
      if (userPanNumber && await rejectIfPanBlacklisted(userPanNumber, res)) {
        return undefined
      }

      const activeLoan = await findActiveLoan({ userId: normalizedUserId })
      if (activeLoan) {
        return res.status(409).json({
          success: false,
          message: 'You already have a running loan. Please clear your current loan first before applying for a new one.',
          activeLoan: {
            loanId: activeLoan.loan_id,
            repaymentDate: activeLoan.repayment_date || null,
            pendingAmount: Math.max(
              0,
              Number(activeLoan.total_repayment_amount || 0) - Number(activeLoan.total_paid || 0)
            )
          }
        })
      }

      const resolvedKioskId = await resolveKioskId(kioskId)
      const existingApplicationRows = await db.query(
        `SELECT id, loan_id
         FROM loan_applications
         WHERE user_id = ? AND COALESCE(application_status, 'PENDING') <> 'DISBURSED'
         ORDER BY applied_at DESC, id DESC
         LIMIT 1`,
        [normalizedUserId]
      )
      const existingApplication = existingApplicationRows[0] || null
      if (existingApplication?.id) {
        const existingLoanId = String(existingApplication.loan_id || '').trim()
        if (existingLoanId && await hasDisbursalEvidenceForLoan(existingLoanId)) {
          return res.status(409).json({
            success: false,
            message: 'Disbursed loan cannot be re-initiated from apply-loan. Please start a fresh loan only after closure.',
            loanId: existingLoanId
          })
        }
        await db.execute(
          `UPDATE loan_applications
           SET initiated_at_kiosk_id = ?,
               loan_amount = ?,
               interest_rate = ?,
               tenure_months = ?,
               bank_name = ?,
               application_status = 'PENDING',
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
          [resolvedKioskId, amount, interest, tenure, bankName, existingApplication.id]
        )
        return res.status(200).json({
          success: true,
          message: 'Loan application updated',
          applicationId: existingApplication.id,
          reused: true
        })
      }

      const sql = `INSERT INTO loan_applications (user_id, initiated_at_kiosk_id, loan_amount, interest_rate, tenure_months, bank_name) VALUES (?, ?, ?, ?, ?, ?)`
      const result = await db.execute(sql, [normalizedUserId, resolvedKioskId, amount, interest, tenure, bankName])
      return res.status(201).json({ success: true, message: 'Loan application submitted', applicationId: result.insertId, reused: false })
    } catch (error) {
      return res.status(500).json({ success: false, error: error.message })
    }
  })

  app.post('/api/loan-journey/initiate', async (req, res) => {
    const userId = req.body?.userId ? Number(req.body.userId) : null
    const mobile = String(req.body?.mobile || '').trim()
    const requestEmail = String(req.body?.email || '').trim().toLowerCase()
    const requestedLoanId = String(req.body?.loanId || req.body?.loan_id || '').trim()
    const selfieUrl = String(req.body?.selfieUrl || '').trim()
    const panNumber = normalizePan(req.body?.panNumber || '')
    const initiatedAtKioskId = await resolveKioskId(req.body?.kioskId || null).catch(() => null)
    const aadhaarRequestId = String(req.body?.aadhaarRequestId || '').trim()
    const requestedAmount = Number(req.body?.requestedAmount || 0)
    const tenureInput = req.body?.selectedTenureDays ?? req.body?.tenureDays
    const selectedTenureDays = Number(tenureInput)
    if (!Number.isFinite(selectedTenureDays) || selectedTenureDays <= 0) {
      return res.status(400).json({ success: false, message: 'Valid selectedTenureDays is required' })
    }
    const tenureDays = selectedTenureDays
    const bankName = String(req.body?.bankName || 'Pawansut Holding Limited').trim()
    const rawInterestPerDay = req.body?.interestPerDay != null ? Number(req.body.interestPerDay) : null
    const interestPerDay = Number.isFinite(rawInterestPerDay) && rawInterestPerDay > 0 ? rawInterestPerDay : null
    const rawProcessingFeePercent = req.body?.processingFeePercent != null ? Number(req.body.processingFeePercent) : null
    const processingFeePercent = Number.isFinite(rawProcessingFeePercent) && rawProcessingFeePercent > 0 ? rawProcessingFeePercent : null
    const spinDiscountPercent = Number(req.body?.spinDiscountPercent) || 0
    const gstApplicable = req.body?.gstApplicable !== false
    const ifscCode = String(req.body?.ifscCode || '').trim().toUpperCase()
    const accountNumber = String(req.body?.accountNumber || '').replace(/\D/g, '')
    const productCode = String(req.body?.productCode || '').trim()
    const customerAddress = String(req.body?.customerAddress || '').trim()
    const dateOfBirth = String(req.body?.dateOfBirth || '').trim()
    const reference1Name = toCleanText(req.body?.reference1_name || req.body?.reference1?.name, { maxLength: 255 })
    const reference1Number = normalizeMobileNumber(req.body?.reference1_number || req.body?.reference1?.mobile || req.body?.reference1?.number)
    const reference1Relation = toCleanText(req.body?.reference1_relation || req.body?.reference1?.relation, { maxLength: 50 })
    const reference2Name = toCleanText(req.body?.reference2_name || req.body?.reference2?.name, { maxLength: 255 })
    const reference2Number = normalizeMobileNumber(req.body?.reference2_number || req.body?.reference2?.mobile || req.body?.reference2?.number)
    const reference2Relation = toCleanText(req.body?.reference2_relation || req.body?.reference2?.relation, { maxLength: 50 })
    const userLookupConditions = []
    const userLookupParams = []
    if (Number.isFinite(userId)) {
      userLookupConditions.push('id = ?')
      userLookupParams.push(userId)
    }
    if (mobile) {
      userLookupConditions.push('mobile_number = ?')
      userLookupParams.push(mobile)
    }

    if (!requestedAmount || requestedAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Valid requested amount is required' })
    }
    if (!Number.isFinite(userId) && !mobile) {
      return res.status(400).json({ success: false, message: 'userId or mobile is required' })
    }
    if (!aadhaarRequestId) {
      return res.status(400).json({ success: false, message: 'Verified Digilocker requestId is required' })
    }
    if (!accountNumber) {
      return res.status(400).json({ success: false, message: 'Verified bank account number is required' })
    }
    if (accountNumber.length < 10 || accountNumber.length > 20) {
      return res.status(400).json({ success: false, message: 'Valid bank account number is required' })
    }
    if (!ifscCode || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifscCode)) {
      return res.status(400).json({ success: false, message: 'Valid IFSC code is required' })
    }
    if (panNumber && await rejectIfPanBlacklisted(panNumber, res)) {
      return undefined
    }

    const accountLast4 = accountNumber.length >= 4 ? accountNumber.slice(-4) : ''

    try {
      const userIdentityRows = userLookupConditions.length
        ? await db.query(
            `SELECT id, full_name, mobile_number, pan_number, email
             FROM users
             WHERE ${userLookupConditions.join(' AND ')}
             LIMIT 1`,
            userLookupParams
          )
        : []
      const userIdentity = userIdentityRows[0] || null
      if ((Number.isFinite(userId) || mobile) && !userIdentity) {
        return res.status(404).json({
          success: false,
          message: 'User account not found'
        })
      }

      const verificationMobile = String(userIdentity?.mobile_number || mobile || '').trim()
      const verifiedBankRows = await db.query(
        `SELECT id
         FROM bank_verification_logs
         WHERE verification_status = 'SUCCESS'
           AND mobile_number = ?
           AND account_last4 = ?
           AND ifsc_code = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        [verificationMobile, accountLast4, ifscCode]
      )
      if (!verifiedBankRows.length) {
        return res.status(409).json({
          success: false,
          message: 'Bank account verification is required before continuing.'
        })
      }

      const effectiveUserId = Number.isFinite(userId) && Number(userId) > 0
        ? Number(userId)
        : (Number.isFinite(Number(userIdentity?.id)) ? Number(userIdentity.id) : null)
      const effectiveMobile = mobile || userIdentity?.mobile_number || ''
      const effectivePan = panNumber || userIdentity?.pan_number || ''

      const activeLoan = await findActiveLoan({
        userId: effectiveUserId,
        mobile: effectiveMobile,
        panNumber: effectivePan
      })
      if (activeLoan) {
        return res.status(409).json({
          success: false,
          message: 'You already have a running loan. Please clear your current loan first before creating a new loan journey.',
          activeLoan: {
            loanId: activeLoan.loan_id,
            repaymentDate: activeLoan.repayment_date || null,
            pendingAmount: Math.max(
              0,
              Number(activeLoan.total_repayment_amount || 0) - Number(activeLoan.total_paid || 0)
            )
          }
        })
      }

      const reusableJourney = await findReusableLeadJourney({
        userId: effectiveUserId,
        mobile: effectiveMobile,
        panNumber: effectivePan,
        loanId: requestedLoanId
      })
      const loanId = reusableJourney?.loan_id || createLoanReferenceId()

      let resolvedEmail = requestEmail

      if (!resolvedEmail && userIdentity) {
        const userEmail = String(userIdentity.email || '').trim().toLowerCase()
        resolvedEmail = EMAIL_REGEX.test(userEmail) ? userEmail : ''
      }

      if (resolvedEmail && !EMAIL_REGEX.test(resolvedEmail)) {
        return res.status(400).json({ success: false, message: 'Valid email is required' })
      }
      const persistedEmail = resolvedEmail || ''

      const findLatestCompleteEAadhaarRow = async () => {
        if (aadhaarRequestId) {
          const exactRows = await db.query(
            `SELECT request_id, mobile_number, name, masked_uid, aadhaar_last4, dob, gender, address, district, city, state, pincode, country,
                    photo_url, aadhaar_pdf_url, aadhaar_jpeg_url, x509_subject_name, valid_aadhaar_dsc, response_payload
             FROM e_aadhaar_verifications
             WHERE request_id = ?
               AND aadhaar_last4 IS NOT NULL
             LIMIT 1`,
            [aadhaarRequestId]
          )
          return exactRows[0] || null
        }

        const conditions = ['aadhaar_last4 IS NOT NULL']
        const params = []
        if (Number.isFinite(userId)) {
          conditions.push('user_id = ?')
          params.push(userId)
        }
        if (mobile) {
          conditions.push('mobile_number = ?')
          params.push(mobile)
        }
        if (persistedEmail) {
          conditions.push('email = ?')
          params.push(persistedEmail)
        }

        const rows = await db.query(
          `SELECT request_id, mobile_number, name, masked_uid, aadhaar_last4, dob, gender, address, district, city, state, pincode, country,
                  photo_url, aadhaar_pdf_url, aadhaar_jpeg_url, x509_subject_name, valid_aadhaar_dsc, response_payload
           FROM e_aadhaar_verifications
           WHERE ${conditions.join(' AND ')}
           ORDER BY updated_at DESC, id DESC
           LIMIT 1`,
          params
        )
        return rows[0] || null
      }

      const latestCompleteAadhaarRow = await findLatestCompleteEAadhaarRow()
      const initiatorTokenMobile = normalizeMobileForComparison(req.userAccessToken?.mobile)
      if (
        latestCompleteAadhaarRow
        && (!initiatorTokenMobile || normalizeMobileForComparison(latestCompleteAadhaarRow.mobile_number) !== initiatorTokenMobile)
      ) {
        console.warn('[LOAN_INITIATE] e-Aadhaar session belongs to a different mobile', { userId: userIdentity?.id, aadhaarRequestId })
        return res.status(403).json({
          success: false,
          message: 'This Aadhaar verification does not belong to the logged-in customer. Please complete e-Aadhaar verification again.'
        })
      }
      const resolvedAadhaarRequestId = String(
        latestCompleteAadhaarRow?.request_id || aadhaarRequestId || ''
      ).trim()
      const eAadhaarRow = latestCompleteAadhaarRow || {
        request_id: resolvedAadhaarRequestId || null,
        name: null,
        masked_uid: null,
        aadhaar_last4: null,
        dob: dateOfBirth || null,
        gender: null,
        address: customerAddress || null,
        district: null,
        city: null,
        state: null,
        pincode: null,
        country: null,
        photo_url: null,
        aadhaar_pdf_url: null,
        aadhaar_jpeg_url: null,
        x509_subject_name: null,
        valid_aadhaar_dsc: null
      }

      const aadhaarBorrowerName = String(eAadhaarRow.name || '').trim()
      if (!aadhaarBorrowerName) {
        return res.status(409).json({
          success: false,
          message: 'Verified Aadhaar name is missing. Please complete e-Aadhaar verification again.'
        })
      }

      const identityPan = normalizePan(userIdentity?.pan_number || panNumber || '')
      const panDetailsRows = identityPan
        ? await db.query(
            `SELECT fullname, aadhaar_number, dob
             FROM pan_details
             WHERE pan = ?
             ORDER BY verified_at DESC, id DESC
             LIMIT 1`,
            [identityPan]
          )
        : []
      const panDetails = panDetailsRows[0] || null
      const expectedBorrowerName = String(userIdentity?.full_name || panDetails?.fullname || '').trim()
      if (!expectedBorrowerName) {
        return res.status(409).json({
          success: false,
          message: 'PAN verification is required before continuing.'
        })
      }
      if (!namesMatch(aadhaarBorrowerName, expectedBorrowerName)) {
        let isIdentityApproved = false
        try {
          const targetMobile = userIdentity?.mobile_number || mobile
          const normalizedTargetMobile = normalizeMobileForComparison(targetMobile)
          const targetUserId = Number(userIdentity?.id ?? userId ?? 0)
          const approvalRows = await db.query(
            `SELECT match_status FROM identity_approvals
             WHERE ((user_id = ? AND ? > 0)
                OR mobile_number = ?
                OR (RIGHT(REGEXP_REPLACE(mobile_number, '[^0-9]', ''), 10) = ? AND ? != ''))
               AND match_status = 'APPROVED'
             ORDER BY id DESC LIMIT 1`,
            [targetUserId, targetUserId, targetMobile, normalizedTargetMobile, normalizedTargetMobile]
          )
          isIdentityApproved = approvalRows[0]?.match_status === 'APPROVED'
        } catch (approvalErr) {
          console.error('[LOAN_INITIATE] Error checking identity approval:', approvalErr.message)
        }

        if (!isIdentityApproved) {
          console.warn('[LOAN_INITIATE] Aadhaar/PAN name mismatch', { userId: userIdentity?.id, aadhaarBorrowerName, expectedBorrowerName })
          return res.status(409).json({
            success: false,
            message: 'Verified Aadhaar details do not match this account holder. Please use the correct Aadhaar for this account.'
          })
        }
        console.log('[LOAN_INITIATE] Aadhaar/PAN name mismatch permitted via CRM identity approval', { userId: userIdentity?.id, aadhaarBorrowerName, expectedBorrowerName })
      }
      const aadhaarIdentity = await checkAadhaarIdentity(db, {
        userId: userIdentity?.id ?? userId,
        mobile: userIdentity?.mobile_number || mobile,
        aadhaarLast4: eAadhaarRow.aadhaar_last4,
        aadhaarName: aadhaarBorrowerName,
        aadhaarDob: eAadhaarRow.dob
      })
      if (!aadhaarIdentity.ok) {
        console.warn('[AADHAAR_IDENTITY_GUARD] Blocked loan initiation', { mobile, code: aadhaarIdentity.code, ...aadhaarIdentity.detail })
        return res.status(409).json({ success: false, code: aadhaarIdentity.code, message: aadhaarIdentity.message })
      }

      // Same rule as the guard above, on the PAN row found by PAN number: only the last 2 real digits
      // of the masked Aadhaar are compared. Stripping the X's and keeping "the last 4" turned the
      // "12XXXXXXXX34" mask into "1234" and blocked genuine customers.
      const panMaskedAadhaar = String(panDetails?.aadhaar_number || '').trim()
      const eAadhaarLast4 = String(eAadhaarRow.aadhaar_last4 || '').replace(/\D/g, '')
      if (!panAadhaarMatches(panMaskedAadhaar, eAadhaarLast4)) {
        console.warn('[LOAN_INITIATE] PAN-linked Aadhaar last2 mismatch', { userId: userIdentity?.id, panMaskedAadhaar, eAadhaarLast4 })
        return res.status(409).json({
          success: false,
          message: 'The Aadhaar linked to your PAN does not match the verified Aadhaar. Please use the Aadhaar linked to your PAN.'
        })
      }
      if (!/\d{2}$/.test(panMaskedAadhaar)) {
        console.warn('[LOAN_INITIATE] PAN-linked Aadhaar unavailable; skipping last2 check', { userId: userIdentity?.id, pan: identityPan || null })
      }

      // Reasons this loan must be cleared by a reviewer before it can be disbursed.
      const kycReviewReasons = []

      const panDob = normalizeIdentityDob(panDetails?.dob)
      const aadhaarDob = normalizeIdentityDob(eAadhaarRow.dob)
      const dobsConflict = panDob && aadhaarDob && (
        (panDob.full && aadhaarDob.full) ? panDob.full !== aadhaarDob.full : panDob.year !== aadhaarDob.year
      )
      if (dobsConflict) {
        console.warn('[LOAN_INITIATE] PAN/Aadhaar DOB mismatch', { userId: userIdentity?.id, panDob: panDetails?.dob, aadhaarDob: eAadhaarRow.dob })
        return res.status(409).json({
          success: false,
          message: 'Date of birth on your PAN does not match your Aadhaar. Please use your own PAN and Aadhaar.'
        })
      }
      // Only a check that could not be made goes to a reviewer. A conflict between PAN and Aadhaar DOB
      // is rejected above; a birth-year-only document whose year agrees with the other one is a match,
      // not a reason to hold the loan.
      if (!panDob || !aadhaarDob) {
        kycReviewReasons.push('DOB_NOT_AVAILABLE')
      }

      // Face match is the server's job, not the client's. A confirmed match for this Aadhaar in the
      // last 24 hours (mobile compared on its last 10 digits) is reused; otherwise the comparison
      // runs here with the selfie on this request, so a client build that never calls the
      // face-match endpoint can no longer create a loan whose identity was never checked. Every
      // outcome lands in face_match_logs. MISMATCH holds the loan as FACE_MISMATCH; a comparison
      // that could not complete (no selfie, Aadhaar image missing, provider error) holds it as
      // FACE_MATCH_NOT_CONFIRMED and the retry job picks it up once the images exist.
      let faceMatchOutcome = null
      if (faceMatchService) {
        faceMatchOutcome = await faceMatchService.ensureFaceMatchForLoan({
          userId: userIdentity?.id ?? userId,
          mobile: normalizeMobileForComparison(req.userAccessToken?.mobile) || mobile,
          email: persistedEmail || '',
          aadhaarRequestId: String(eAadhaarRow.request_id || ''),
          selfieUrl,
          profilePicUrl: userIdentity?.profile_pic_url || ''
        })
        if (faceMatchOutcome.holdReason) kycReviewReasons.push(faceMatchOutcome.holdReason)
        else console.info('[LOAN_INITIATE] Face match confirmed', { mobile, reused: faceMatchOutcome.reused, similarity: faceMatchOutcome.similarity })
      } else {
        const faceMatchRows = await db.query(
          `SELECT match_status
           FROM face_match_logs
           WHERE aadhaar_request_id = ?
             AND RIGHT(REGEXP_REPLACE(COALESCE(mobile_number, ''), '[^0-9]', ''), 10) = RIGHT(?, 10)
             AND created_at >= (NOW() - INTERVAL 24 HOUR)
           ORDER BY id DESC
           LIMIT 20`,
          [String(eAadhaarRow.request_id || ''), normalizeMobileForComparison(req.userAccessToken?.mobile) || '']
        )
        const faceStatuses = faceMatchRows.map((row) => String(row.match_status || '').toUpperCase())
        if (!faceStatuses.includes('MATCHED')) {
          kycReviewReasons.push(faceStatuses.includes('MISMATCH') ? 'FACE_MISMATCH' : 'FACE_MATCH_NOT_CONFIRMED')
        }
      }

      const resolvedCustomerName = aadhaarBorrowerName
      const resolvedCustomerAddress = String(eAadhaarRow.address || customerAddress || '').trim()
      const resolvedDateOfBirth = String(eAadhaarRow.dob || dateOfBirth || '').trim()
      const aadhaarLast4 = String(eAadhaarRow.aadhaar_last4 || '').trim()
      const toDbNull = (value) => {
        if (value === undefined || value === null) return null
        const text = String(value).trim()
        return text ? text : null
      }
      const { sanctionedAmount, processingFee, gstAmount, finalDisbursement, processingFeeRate } = buildLoanFinancials(requestedAmount, {
        processingFeeRate: processingFeePercent,
        gstApplicable
      })
      const sanctionLetter = buildSanctionLetterContent({
        loanId,
        customerName: resolvedCustomerName,
        customerAddress: resolvedCustomerAddress,
        dateOfBirth: resolvedDateOfBirth,
        borrowerSignatureDataUri: null,
        borrowerSignatureSignedAt: null,
        mobile,
        email: persistedEmail,
        panNumber,
        aadhaarLast4,
        bankName,
        ifscCode,
        accountLast4,
        productCode,
        sanctionedAmount,
        processingFee,
        gstAmount,
        finalDisbursement,
        tenureDays,
        interestPerDay,
        processingFeeRate
      })
      const normalizedTenureDays = Number.isFinite(Number(sanctionLetter?.tenureDays))
        ? Number(sanctionLetter.tenureDays)
        : Math.max(1, Number(tenureDays))
      const normalizedInterestPerDay = Number.isFinite(Number(interestPerDay)) && Number(interestPerDay) > 0
        ? Number(interestPerDay)
        : 0.01
      const normalizedTotalInterestCharge = Number.isFinite(Number(sanctionLetter?.totalInterestCharge))
        ? Number(sanctionLetter.totalInterestCharge)
        : Math.round(Number(sanctionedAmount || 0) * normalizedInterestPerDay * normalizedTenureDays)
      const normalizedTotalRepaymentAmount = Number.isFinite(Number(sanctionLetter?.totalRepaymentAmount))
        ? Number(sanctionLetter.totalRepaymentAmount)
        : Math.round(Number(sanctionedAmount || 0) + normalizedTotalInterestCharge)

      const loanJourneyValues = [
        toDbNull(loanId),
        Number.isFinite(userId) ? userId : null,
        toDbNull(mobile),
        toDbNull(persistedEmail),
        toDbNull(resolvedCustomerName),
        toDbNull(resolvedCustomerAddress),
        toDbNull(resolvedDateOfBirth),
        toDbNull(panNumber),
        toDbNull(resolvedAadhaarRequestId),
        toDbNull(aadhaarLast4),
        Number.isFinite(sanctionedAmount) ? sanctionedAmount : null,
        Number.isFinite(processingFee) ? processingFee : null,
        Number.isFinite(gstAmount) ? gstAmount : null,
        Number.isFinite(finalDisbursement) ? finalDisbursement : null,
        normalizedTenureDays,
        normalizedTenureDays,
        normalizedTotalInterestCharge,
        normalizedTotalRepaymentAmount,
        toDbNull(sanctionLetter?.repaymentDate),
        toDbNull(bankName),
        toDbNull(accountLast4),
        toDbNull(ifscCode),
        toDbNull(productCode),
        toDbNull(sanctionLetter?.html),
        toDbNull(reference1Name),
        toDbNull(reference1Number),
        toDbNull(reference1Relation),
        toDbNull(reference2Name),
        toDbNull(reference2Number),
        toDbNull(reference2Relation)
      ]

      if (reusableJourney?.loan_id) {
        await db.execute(
         `UPDATE loan_journeys
         SET user_id = ?,
               mobile_number = COALESCE(?, mobile_number),
               email = COALESCE(?, email),
               customer_name = COALESCE(?, customer_name),
               customer_address = COALESCE(?, customer_address),
               date_of_birth = COALESCE(?, date_of_birth),
               pan_number = COALESCE(?, pan_number),
               aadhaar_request_id = COALESCE(?, aadhaar_request_id),
               aadhaar_last4 = COALESCE(?, aadhaar_last4),
               sanctioned_amount = CASE WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN sanctioned_amount ELSE COALESCE(?, sanctioned_amount) END,
               processing_fee = CASE WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN processing_fee ELSE COALESCE(?, processing_fee) END,
               gst_amount = CASE WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN gst_amount ELSE COALESCE(?, gst_amount) END,
               final_disbursement = CASE WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN final_disbursement ELSE COALESCE(?, final_disbursement) END,
               tenure_days = CASE WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN tenure_days ELSE COALESCE(?, tenure_days) END,
               selected_tenure_days = CASE WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN selected_tenure_days ELSE COALESCE(?, selected_tenure_days) END,
               total_interest_charge = CASE WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN total_interest_charge ELSE COALESCE(?, total_interest_charge) END,
               total_repayment_amount = CASE WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN total_repayment_amount ELSE COALESCE(?, total_repayment_amount) END,
               repayment_date = CASE WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN repayment_date ELSE COALESCE(?, repayment_date) END,
               bank_name = COALESCE(?, bank_name),
               account_last4 = COALESCE(?, account_last4),
               ifsc_code = COALESCE(?, ifsc_code),
               product_code = COALESCE(?, product_code),
               sanction_letter_html = COALESCE(?, sanction_letter_html),
               reference1_name = COALESCE(?, reference1_name),
               reference1_number = COALESCE(?, reference1_number),
               reference1_relation = COALESCE(?, reference1_relation),
               reference2_name = COALESCE(?, reference2_name),
               reference2_number = COALESCE(?, reference2_number),
               reference2_relation = COALESCE(?, reference2_relation),
               updated_at = CURRENT_TIMESTAMP
           WHERE loan_id = ?`,
          [
            Number.isFinite(userId) ? userId : null,
            toDbNull(mobile),
            toDbNull(persistedEmail),
            toDbNull(resolvedCustomerName),
            toDbNull(resolvedCustomerAddress),
            toDbNull(resolvedDateOfBirth),
            toDbNull(panNumber),
            toDbNull(resolvedAadhaarRequestId),
            toDbNull(aadhaarLast4),
            Number.isFinite(sanctionedAmount) ? sanctionedAmount : null,
            Number.isFinite(processingFee) ? processingFee : null,
            Number.isFinite(gstAmount) ? gstAmount : null,
            Number.isFinite(finalDisbursement) ? finalDisbursement : null,
            normalizedTenureDays,
            normalizedTenureDays,
            normalizedTotalInterestCharge,
            normalizedTotalRepaymentAmount,
            toDbNull(sanctionLetter?.repaymentDate),
            toDbNull(bankName),
            toDbNull(accountLast4),
            toDbNull(ifscCode),
            toDbNull(productCode),
            toDbNull(sanctionLetter?.html),
            toDbNull(reference1Name),
            toDbNull(reference1Number),
            toDbNull(reference1Relation),
            toDbNull(reference2Name),
            toDbNull(reference2Number),
            toDbNull(reference2Relation),
            loanId
          ]
        )
      } else {
        await db.execute(
          `INSERT INTO loan_journeys
           (loan_id, user_id, mobile_number, email, customer_name, customer_address, date_of_birth, pan_number, aadhaar_request_id, aadhaar_last4, stage, sanctioned_amount, processing_fee, gst_amount, final_disbursement, tenure_days, selected_tenure_days, total_interest_charge, total_repayment_amount, repayment_date, bank_name, account_last4, ifsc_code, product_code, sanction_letter_html, reference1_name, reference1_number, reference1_relation, reference2_name, reference2_number, reference2_relation, initiated_at_kiosk_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'EMAIL_AADHAAR_VERIFIED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [...loanJourneyValues, initiatedAtKioskId]
        )
      }

      if (reference1Name || reference1Number || reference2Name || reference2Number) {
        db.execute(
          `INSERT INTO user_reference_hints (
             user_id, mobile_number, ref1_name, ref1_mobile, ref1_relation, ref2_name, ref2_mobile, ref2_relation
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             user_id = VALUES(user_id),
             ref1_name = COALESCE(VALUES(ref1_name), ref1_name),
             ref1_mobile = COALESCE(VALUES(ref1_mobile), ref1_mobile),
             ref1_relation = COALESCE(VALUES(ref1_relation), ref1_relation),
             ref2_name = COALESCE(VALUES(ref2_name), ref2_name),
             ref2_mobile = COALESCE(VALUES(ref2_mobile), ref2_mobile),
             ref2_relation = COALESCE(VALUES(ref2_relation), ref2_relation),
             updated_at = CURRENT_TIMESTAMP`,
          [Number.isFinite(userId) ? userId : null, mobile, reference1Name || null, reference1Number || null, reference1Relation, reference2Name || null, reference2Number || null, reference2Relation]
        ).catch(() => {})
      }

      await refreshLoanOperationalState(loanId)
      // A reviewer's decision on this loan outlives a re-run of this endpoint. The pending journey is
      // reused when the customer comes back (kiosk session timed out, walked away) and goes through
      // the selfie step again; recomputing the hold here used to overwrite an admin's CLEARED (or
      // REJECTED) with PENDING, so approvals never stuck and rejections could be shaken off.
      const existingReviewRows = await db.query(
        'SELECT kyc_review_status FROM loan_journeys WHERE loan_id = ? LIMIT 1',
        [loanId]
      )
      const existingReviewStatus = String(existingReviewRows[0]?.kyc_review_status || '').trim().toUpperCase()
      if (existingReviewStatus === 'CLEARED' || existingReviewStatus === 'REJECTED') {
        console.warn('[LOAN_INITIATE] Keeping reviewer KYC decision', { loanId, kycReviewStatus: existingReviewStatus, recomputedReasons: kycReviewReasons })
      } else {
        await db.execute(
          `UPDATE loan_journeys
           SET kyc_review_status = ?, kyc_review_reason = ?, kyc_reviewed_by = NULL, kyc_reviewed_at = NULL,
               face_match_score = COALESCE(?, face_match_score),
               face_verified_at = CASE WHEN ? THEN NOW() ELSE face_verified_at END
           WHERE loan_id = ?`,
          [
            kycReviewReasons.length ? 'PENDING' : null,
            kycReviewReasons.join(',') || null,
            Number.isFinite(Number(faceMatchOutcome?.similarity)) ? Number(faceMatchOutcome.similarity) : null,
            faceMatchOutcome?.matched ? 1 : 0,
            loanId
          ]
        )
        if (kycReviewReasons.length) {
          console.warn('[LOAN_INITIATE] Loan held for KYC review', { loanId, reasons: kycReviewReasons })
        }
      }
      // Records that this applicant's processing fee was discounted via the spin wheel, tied to
      // real identity and the loan it applied to -- the wheel result itself only ever lived in the
      // customer's browser localStorage before this, so admins had no way to see who used it.
      // Idempotent per loan_id since this endpoint can be re-called as the same journey progresses.
      if (spinDiscountPercent > 0) {
        await db.execute(
          `INSERT INTO spin_wheel_redemptions (user_id, mobile_number, pan_number, loan_id, discount_percent)
           VALUES (?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             user_id = VALUES(user_id),
             mobile_number = VALUES(mobile_number),
             pan_number = VALUES(pan_number),
             discount_percent = VALUES(discount_percent)`,
          [
            Number.isFinite(userId) ? userId : null,
            toDbNull(mobile),
            toDbNull(panNumber),
            loanId,
            spinDiscountPercent
          ]
        ).catch((error) => {
          console.error('Failed to record spin wheel redemption:', error.message)
        })
      }
      await db.execute(
        `INSERT INTO sanction_letter_documents
         (loan_id, user_id, document_status, sanction_letter_html, generated_source, generated_at, updated_at)
         VALUES (?, ?, 'GENERATED', ?, 'JOURNEY_HTML', NOW(), NOW())
         ON DUPLICATE KEY UPDATE
           user_id = VALUES(user_id),
           document_status = 'GENERATED',
           sanction_letter_html = VALUES(sanction_letter_html),
           generated_source = VALUES(generated_source),
           generated_at = NOW(),
           updated_at = NOW()`,
        [
          loanId,
          Number.isFinite(userId) ? userId : null,
          toDbNull(sanctionLetter?.html)
        ]
      )
      await persistSanctionLetterLinks({
        loanId,
        userId: Number.isFinite(userId) ? userId : null,
        generatedSource: 'JOURNEY_HTML'
      })

      if (selfieUrl && promoteSelfieToPermanentStorage) {
        await promoteSelfieToPermanentStorage({
          selfieUrl,
          mobile,
          userId: Number.isFinite(userId) ? userId : null
        })
      }

      await logJourneyStepEvent({
        userId,
        mobileNumber: mobile || null,
        panNumber: panNumber || null,
        loanId,
        stepCode: 'LOAN_JOURNEY_INITIATED',
        stepNumber: 6,
        eventType: 'COMPLETED',
        eventStatus: 'SUCCESS',
        eventMessage: 'Loan journey created successfully',
        requestPayload: {
          aadhaarRequestId: resolvedAadhaarRequestId,
          requestedAmount,
          tenureDays
        }
      })

      return res.json({
        success: true,
        message: 'Loan ID created',
        loan: {
          loanId,
          stage: reusableJourney?.stage || 'EMAIL_AADHAAR_VERIFIED',
          customerName: resolvedCustomerName,
          customerAddress: resolvedCustomerAddress,
          dateOfBirth: resolvedDateOfBirth,
          email: persistedEmail,
          mobile,
          panNumber,
          aadhaarRequestId: resolvedAadhaarRequestId,
          aadhaarLast4,
          bankName,
          ifscCode,
          accountLast4,
          aadhaarName: eAadhaarRow.name || null,
          aadhaarMaskedUid: eAadhaarRow.masked_uid || null,
          aadhaarGender: eAadhaarRow.gender || null,
          aadhaarPhotoUrl: eAadhaarRow.photo_url || null,
          aadhaarPdfUrl: eAadhaarRow.aadhaar_pdf_url || null,
          aadhaarJpegUrl: eAadhaarRow.aadhaar_jpeg_url || null,
          sanctionedAmount,
          processingFee,
          gstAmount,
          finalDisbursement,
          sanctionDate: sanctionLetter.today,
          repaymentDate: sanctionLetter.repaymentDate,
          selectedTenureDays: sanctionLetter.tenureDays,
          tenureDays: sanctionLetter.tenureDays,
          totalInterestCharge: sanctionLetter.totalInterestCharge,
          totalRepaymentAmount: sanctionLetter.totalRepaymentAmount,
          sanctionLetterHtml: sanctionLetter.html,
          productCode: productCode || null
        }
      })
    } catch (error) {
      return res.status(500).json({ success: false, message: 'Failed to create loan journey', error: error.message })
    }
  })

  app.post('/api/loan-journey/send-sanction-email', async (req, res) => {
    const requestedLoanId = String(req.body?.loanId || '').trim()
    const mobileNumber = String(req.body?.mobileNumber || req.body?.mobile || '').trim()
    const recipientEmailOverride = String(req.body?.recipientEmail || '').trim().toLowerCase()
    let loanId = requestedLoanId
    if (!requestedLoanId && !mobileNumber) {
      return res.status(400).json({ success: false, message: 'loanId or mobileNumber is required' })
    }
    if (recipientEmailOverride && !EMAIL_REGEX.test(recipientEmailOverride)) {
      return res.status(400).json({ success: false, message: 'recipientEmail is invalid' })
    }

    try {
      if (!loanId && mobileNumber) {
        const rows = await db.query(
          `SELECT loan_id
           FROM loan_journeys
           WHERE mobile_number = ?
           ORDER BY created_at DESC, id DESC
           LIMIT 1`,
          [mobileNumber]
        )
        loanId = String(rows[0]?.loan_id || '').trim()
      }
      if (!loanId) {
        return res.status(404).json({ success: false, message: 'No loan journey found for the provided mobile number' })
      }
      const loanRows = await db.query(
        `SELECT email
         FROM loan_journeys
         WHERE loan_id = ?
         LIMIT 1`,
        [loanId]
      )
      const storedEmail = String(loanRows[0]?.email || '').trim().toLowerCase()
      if (!recipientEmailOverride && !storedEmail) {
        return res.status(400).json({
          success: false,
          message: 'Email is required to send the sanction letter'
        })
      }

      console.log('[SANCTION_EMAIL] Send requested', {
        loanId,
        mobileNumber: mobileNumber || null,
        recipientEmailOverride: recipientEmailOverride || null
      })
      const row = await attemptSanctionEmailForLoan(loanId, {
        recipientEmailOverride: recipientEmailOverride || null
      })
      console.log('[SANCTION_EMAIL] Processed successfully', {
        loanId,
        email: row.sent_email || row.email || null,
        emailSent: Boolean(row.email_sent),
        emailDeliveryStatus: row.email_delivery_status || null
      })

      const sms = { attempted: false, sent: false, message: '' }
      const linkRecord = await persistSanctionLetterLinks({
        loanId,
        userId: Number.isFinite(Number(row.user_id)) ? Number(row.user_id) : null,
        generatedSource: 'SMS'
      })
      const viewUrl = linkRecord?.shortViewUrl || linkRecord?.viewUrl || (typeof buildSanctionLetterViewUrl === 'function'
        ? buildSanctionLetterViewUrl(loanId)
        : null)
      const downloadUrl = linkRecord?.shortDownloadUrl || linkRecord?.downloadUrl || buildSanctionLetterDownloadUrl(loanId)
      const smsTemplateId = String(
        process.env.SMS_TEMPLATE_ID_SANCTION_LETTER
        || process.env.SMS_TEMPLATE_ID_sanstion_letter
        || ''
      ).trim()
      const sanctionLink = viewUrl || downloadUrl
      if (row.mobile_number && sanctionLink && smsTemplateId) {
        sms.attempted = true
        try {
          const smsConfig = buildSmsProviderConfig()
          const smsResponse = await dispatchSms(
            smsConfig,
            row.mobile_number,
            buildSanctionLetterSmsMessage(sanctionLink),
            smsTemplateId
          )
          sms.sent = isSmsSuccess(smsResponse)
          sms.message = sms.sent ? 'Sanction letter SMS sent to client' : 'SMS provider did not confirm delivery'
        } catch (error) {
          sms.message = error.message || 'Failed to send sanction letter SMS'
        }
      } else if (!smsTemplateId) {
        sms.message = 'Sanction letter SMS template is not configured'
      } else if (!sanctionLink) {
        sms.message = 'Public sanction link is not configured'
      }

      console.log('[SANCTION_EMAIL] SMS result', {
        loanId,
        attempted: sms.attempted,
        sent: sms.sent,
        message: sms.message
      })

      return res.json({
        success: true,
        message: row.email_sent
          ? 'Sanction letter sent to client email and SMS link prepared'
          : 'Sanction letter prepared successfully; journey can continue',
        sms,
        loanId,
        sentEmail: row.sent_email || null,
        emailDeliveryStatus: row.email_delivery_status || null,
        emailDeliveryError: row.email_delivery_error || null
      })
    } catch (error) {
      const existing = await db.query(
        `SELECT attempt_count
         FROM sanction_email_retry_jobs
         WHERE loan_id = ?
         LIMIT 1`,
        [loanId]
      )
      const schedule = await scheduleSanctionEmailRetry(
        loanId,
        error.message,
        Number(existing[0]?.attempt_count || 0)
      )
      console.error('[SANCTION_EMAIL] Send failed', {
        loanId,
        error: error.message,
        retryStatus: schedule.status,
        retryInMins: schedule.delayMins,
        retryAttempt: schedule.nextAttemptCount
      })
      return res.status(202).json({
        success: false,
        message: schedule.status === 'FAILED'
          ? 'Sanction letter failed and retry limit reached'
          : 'Sanction letter failed; auto-retry has been scheduled',
        error: error.message,
        retryScheduled: schedule.status === 'PENDING',
        retryStatus: schedule.status,
        nextRetryInMinutes: schedule.delayMins,
        retryAttempt: schedule.nextAttemptCount
      })
    }
  })

  app.post('/api/loan-journey/aadhaar-esign/start', async (req, res) => {
    return res.status(410).json({
      success: false,
      message: 'Aadhaar OTP eSign has been replaced by borrower signature capture'
    })
    const loanId = String(req.body?.loanId || '').trim()
    if (!loanId) {
      return res.status(400).json({ success: false, message: 'loanId is required' })
    }

    try {
      const rows = await db.query(
        `SELECT loan_id, user_id, mobile_number, email, customer_name, customer_address, date_of_birth, pan_number,
                aadhaar_last4, sanctioned_amount, processing_fee, gst_amount, final_disbursement, tenure_days,
                total_interest_charge, total_repayment_amount, repayment_date, bank_name, account_last4, ifsc_code,
                sanction_letter_html, aadhaar_esign_request_id, aadhaar_esign_url, aadhaar_esign_status, aadhaar_esign_signed_pdf_url
         FROM loan_journeys
         WHERE loan_id = ?
         LIMIT 1`,
        [loanId]
      )
      const loan = rows[0]
      if (!loan) {
        return res.status(404).json({ success: false, message: 'Loan not found' })
      }

      if (loan.aadhaar_esign_status === 'COMPLETED' && loan.aadhaar_esign_signed_pdf_url) {
        return res.json({
          success: true,
          completed: true,
          status: 'COMPLETED',
          loanId,
          signedPdfUrl: loan.aadhaar_esign_signed_pdf_url,
          requestId: loan.aadhaar_esign_request_id || null,
          esignUrl: loan.aadhaar_esign_url || null
        })
      }

      const downloadUrl = buildSanctionLetterDownloadUrl(loanId)
      if (!downloadUrl) {
        return res.status(500).json({ success: false, message: 'Public sanction letter download URL is not configured' })
      }

      const redirectUrl = buildAadhaarEsignRedirectUrl(loanId)
      const callbackUrl = buildAadhaarEsignCallbackUrl(loanId)
      if (!redirectUrl || !callbackUrl) {
        return res.status(500).json({ success: false, message: 'Public base URL is not configured for Aadhaar eSign' })
      }

      const existingEsignUrl = String(loan.aadhaar_esign_url || '').trim()
      if (existingEsignUrl && normalizeAadhaarEsignStatus(loan.aadhaar_esign_status) === 'PENDING') {
        return res.json({
          success: true,
          loanId,
          requestId: loan.aadhaar_esign_request_id || null,
          esignUrl: existingEsignUrl,
          status: normalizeAadhaarEsignStatus(loan.aadhaar_esign_status),
          reused: true
        })
      }

      const merchantId = String(process.env.SIGNZY_ONBOARDING_MERCHANT_ID || '').trim()
      if (!merchantId) {
        return res.status(500).json({
          success: false,
          message: 'SIGNZY_ONBOARDING_MERCHANT_ID is not configured'
        })
      }

      const eventCallbackHeaders = {}
      if (String(process.env.SIGNZY_ONBOARDING_CALLBACK_SECRET || '').trim()) {
        eventCallbackHeaders['x-finncube-signzy-secret'] = String(process.env.SIGNZY_ONBOARDING_CALLBACK_SECRET || '').trim()
      }

      const esignResult = await createAadhaarEsignUrlViaSignzy({
        merchantId,
        inputFile: downloadUrl,
        redirectUrl,
        redirectTime: 30,
        eventCallbackUrl: callbackUrl,
        eventCallbackHeaders
      })

      await persistAadhaarEsignState(loanId, {
        requestId: esignResult.requestId,
        esignUrl: esignResult.signingUrl,
        status: 'PENDING',
        callbackPayload: esignResult.raw
      })

      await logJourneyStepEvent({
        userId: Number.isFinite(Number(loan.user_id)) ? Number(loan.user_id) : null,
        mobileNumber: loan.mobile_number || null,
        panNumber: loan.pan_number || null,
        loanId,
        stepCode: 'AADHAAR_ESIGN_STARTED',
        stepNumber: 7,
        eventType: 'COMPLETED',
        eventStatus: 'SUCCESS',
        eventMessage: 'Aadhaar eSign URL created successfully',
        requestPayload: {
          loanId,
          merchantId,
          inputFile: downloadUrl,
          redirectUrl,
          callbackUrl
        },
        responsePayload: {
          requestId: esignResult.requestId,
          esignUrl: esignResult.signingUrl
        }
      })

      await insertEsignLog?.(req, {
        endpoint: '/api/loan-journey/aadhaar-esign/start',
        flowType: 'LOAN_JOURNEY',
        loanId,
        userId: Number.isFinite(Number(loan.user_id)) ? Number(loan.user_id) : null,
        mobileNumber: loan.mobile_number || null,
        email: loan.email || null,
        customerName: loan.customer_name || null,
        certificateId: esignResult.requestId || loan.aadhaar_esign_request_id || null,
        providerReferenceId: esignResult.requestId || null,
        requestPayload: {
          loanId,
          merchantId,
          inputFile: downloadUrl,
          redirectUrl,
          callbackUrl
        },
        responsePayload: esignResult.raw || {},
        status: 'SUCCESS',
        reason: 'Aadhaar eSign URL generated'
      })

      return res.json({
        success: true,
        loanId,
        requestId: esignResult.requestId,
        esignUrl: esignResult.signingUrl,
        status: 'PENDING'
      })
    } catch (error) {
      console.error('[AADHAAR_ESIGN_START] Failed', { loanId, error: error.message })
      await insertEsignLog?.(req, {
        endpoint: '/api/loan-journey/aadhaar-esign/start',
        flowType: 'LOAN_JOURNEY',
        loanId,
        requestPayload: req.body || {},
        responsePayload: {
          message: error.message,
          details: error.details || null
        },
        status: 'FAILED',
        reason: error.message
      })
      return res.status(error.statusCode || 500).json({
        success: false,
        message: error.message,
        details: error.details || null
      })
    }
  })

  app.all('/api/loan-journey/aadhaar-esign/callback', async (req, res) => {
    return res.status(410).json({
      success: false,
      message: 'Aadhaar OTP eSign callback is disabled'
    })
    const loanId = String(req.body?.loanId || req.query?.loanId || '').trim()
    const payload = req.body && typeof req.body === 'object' ? req.body : {}
    const rawResult = payload?.result || payload?.object?.result || payload?.data?.result || payload?.data || payload || {}
    const signedPdfUrl = String(rawResult.esignedfile || rawResult.signedPdf || rawResult.signed_pdf || '').trim()
    const requestId = String(rawResult.id || payload?.id || payload?.request_id || payload?.requestId || '').trim() || null
    const status = String(rawResult.status || payload?.status || payload?.eventType || '').trim().toUpperCase() || 'RECEIVED'
    const providedSecret = String(req.headers?.['x-finncube-signzy-secret'] || '').trim()
    const expectedSecret = String(SIGNZY_ONBOARDING_CALLBACK_SECRET || '').trim()

    const isCallbackSecretValid = (() => {
      if (!expectedSecret) {
        console.warn('[AADHAAR_ESIGN_CALLBACK] SIGNZY_ONBOARDING_CALLBACK_SECRET is unset')
        return false
      }

      const providedBuffer = Buffer.from(providedSecret, 'utf8')
      const expectedBuffer = Buffer.from(expectedSecret, 'utf8')
      if (providedBuffer.length !== expectedBuffer.length) {
        return false
      }

      return crypto.timingSafeEqual(providedBuffer, expectedBuffer)
    })()

    if (!isCallbackSecretValid) {
      console.warn('[AADHAAR_ESIGN_CALLBACK] Unauthorized attempt', {
        loanId: loanId || null,
        requestId,
        ip: req.ip || null
      })
      await insertEsignLog?.(req, {
        endpoint: '/api/loan-journey/aadhaar-esign/callback',
        flowType: 'LOAN_JOURNEY',
        loanId: loanId || null,
        providerReferenceId: requestId,
        requestPayload: payload,
        responsePayload: {
          signedPdfUrl: signedPdfUrl || null,
          status
        },
        status: 'UNAUTHORIZED',
        reason: 'Missing or invalid Signzy callback secret'
      })
      return res.status(401).json({
        success: false,
        message: 'Unauthorized'
      })
    }

    try {
      if (loanId) {
        if (await latestTermsRevision(loanId)) {
          const current = await db.query('SELECT aadhaar_esign_request_id FROM loan_journeys WHERE loan_id = ?', [loanId])
          if (!requestId || current[0]?.aadhaar_esign_request_id !== requestId) {
            return res.status(409).json({ success: false, message: 'This signing request has been superseded by updated loan terms.' })
          }
        }
        await persistAadhaarEsignState(loanId, {
          requestId,
          signedPdfUrl: signedPdfUrl || undefined,
          status: signedPdfUrl ? 'COMPLETED' : normalizeAadhaarEsignStatus(status),
          completedAt: signedPdfUrl ? new Date() : undefined,
          callbackPayload: payload
        })

        await insertEsignLog?.(req, {
          endpoint: '/api/loan-journey/aadhaar-esign/callback',
          flowType: 'LOAN_JOURNEY',
          loanId,
          providerReferenceId: requestId,
          requestPayload: payload,
          responsePayload: {
            signedPdfUrl: signedPdfUrl || null,
            status
          },
          status: signedPdfUrl ? 'SUCCESS' : 'RECEIVED',
          reason: signedPdfUrl ? 'Signed PDF callback received' : 'Aadhaar eSign callback received'
        })

        if (signedPdfUrl) {
          await db.execute(
            `UPDATE loan_journeys
             SET stage = CASE
                   WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN stage
                   ELSE 'SUMMARY_CONFIRMED'
                 END,
                 sanction_letter_sent_at = COALESCE(sanction_letter_sent_at, NOW())
             WHERE loan_id = ?`,
            [loanId]
          )
          await refreshLoanOperationalState(loanId)
        }
      }

      if (!loanId) {
        console.warn('[AADHAAR_ESIGN_CALLBACK] Missing loanId', {
          requestId,
          payload
        })
        await insertEsignLog?.(req, {
          endpoint: '/api/loan-journey/aadhaar-esign/callback',
          flowType: 'LOAN_JOURNEY',
          loanId: null,
          providerReferenceId: requestId,
          requestPayload: payload,
          responsePayload: {
            signedPdfUrl: signedPdfUrl || null,
            status
          },
          status: 'MISSING_LOAN_ID',
          reason: 'Callback missing loanId'
        })
      }

      return res.json({
        success: true,
        loanId: loanId || null,
        requestId,
        signedPdfUrl: signedPdfUrl || null,
        status: signedPdfUrl ? 'COMPLETED' : normalizeAadhaarEsignStatus(status)
      })
    } catch (error) {
      console.error('[AADHAAR_ESIGN_CALLBACK] Failed', { loanId, error: error.message })
      return res.status(500).json({
        success: false,
        message: 'Failed to process Aadhaar eSign callback',
        error: error.message
      })
    }
  })

  app.post('/api/loan-journey/aadhaar-esign/status', async (req, res) => {
    return res.status(410).json({
      success: false,
      message: 'Aadhaar OTP eSign status polling is disabled'
    })
    const loanId = String(req.body?.loanId || '').trim()
    if (!loanId) {
      return res.status(400).json({ success: false, message: 'loanId is required' })
    }

    try {
      const rows = await db.query(
        `SELECT loan_id, user_id, mobile_number, email, customer_name, aadhaar_esign_request_id,
                aadhaar_esign_url, aadhaar_esign_status, aadhaar_esign_signed_pdf_url, aadhaar_esign_completed_at
         FROM loan_journeys
         WHERE loan_id = ?
         LIMIT 1`,
        [loanId]
      )
      const loan = rows[0]
      if (!loan) {
        return res.status(404).json({ success: false, message: 'Loan not found' })
      }

      if (loan.aadhaar_esign_status === 'COMPLETED' && loan.aadhaar_esign_signed_pdf_url) {
        return res.json({
          success: true,
          loanId,
          status: 'COMPLETED',
          signedPdfUrl: loan.aadhaar_esign_signed_pdf_url,
          requestId: loan.aadhaar_esign_request_id || null
        })
      }

      if (!loan.aadhaar_esign_request_id) {
        return res.json({
          success: true,
          loanId,
          status: normalizeAadhaarEsignStatus(loan.aadhaar_esign_status),
          pending: true
        })
      }

      const remoteStatus = await fetchAadhaarEsignDataViaSignzy({
        merchantId: String(process.env.SIGNZY_ONBOARDING_MERCHANT_ID || '').trim(),
        requestId: String(loan.aadhaar_esign_request_id || '').trim()
      })
      const signedPdfUrl = String(remoteStatus.signedPdfUrl || '').trim()

      if (signedPdfUrl) {
        await persistAadhaarEsignState(loanId, {
          requestId: remoteStatus.requestId || loan.aadhaar_esign_request_id,
          signedPdfUrl,
          status: 'COMPLETED',
          completedAt: new Date(),
          callbackPayload: remoteStatus.raw
        })

        await db.execute(
          `UPDATE loan_journeys
           SET stage = CASE
                 WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN stage
                 ELSE 'SUMMARY_CONFIRMED'
               END,
               sanction_letter_sent_at = COALESCE(sanction_letter_sent_at, NOW())
           WHERE loan_id = ?`,
          [loanId]
        )
        await refreshLoanOperationalState(loanId)

        await insertEsignLog?.(req, {
          endpoint: '/api/loan-journey/aadhaar-esign/status',
          flowType: 'LOAN_JOURNEY',
          loanId,
          providerReferenceId: remoteStatus.requestId || loan.aadhaar_esign_request_id || null,
          requestPayload: { loanId },
          responsePayload: remoteStatus.raw || {},
          status: 'SUCCESS',
          reason: 'Signed PDF retrieved from Signzy'
        })

        return res.json({
          success: true,
          loanId,
          status: 'COMPLETED',
          signedPdfUrl,
          requestId: remoteStatus.requestId || loan.aadhaar_esign_request_id || null
        })
      }

      return res.json({
        success: true,
        loanId,
        status: normalizeAadhaarEsignStatus(loan.aadhaar_esign_status),
        requestId: loan.aadhaar_esign_request_id,
        esignUrl: loan.aadhaar_esign_url || null,
        pending: true
      })
    } catch (error) {
      console.error('[AADHAAR_ESIGN_STATUS] Failed', { loanId, error: error.message })
      return res.status(500).json({
        success: false,
        message: 'Failed to fetch Aadhaar eSign status',
        error: error.message
      })
    }
  })

  app.get('/api/loan-journey/sanction-letter/:loanId/download', async (req, res) => {
    const loanId = String(req.params?.loanId || '').trim()
    const token = String(req.query?.token || '').trim()

    res.set({
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      Pragma: 'no-cache',
      Expires: '0'
    })

    if (!loanId) {
      return res.status(400).json({ success: false, message: 'loanId is required' })
    }
    if (!token) {
      return res.status(400).json({ success: false, message: 'Download token is required' })
    }
    if (!verifySanctionLetterDownloadToken(token, loanId)) {
      return res.status(403).json({ success: false, message: 'Invalid or expired sanction letter link' })
    }

    let generatedPdf = null
    try {
      const source = await loadSanctionLetterSource(loanId)
      const row = source?.row || null
      if (!row) {
        return res.status(404).json({ success: false, message: 'Sanction letter not found for this loan' })
      }
      const renderRow = await resolveSanctionLetterRenderRow({
        ...row,
        borrower_signature_data: row.borrower_signature_data || null,
        borrower_signature_signed_at: row.borrower_signature_signed_at || null
      })

      // Keep final download in lockstep with the borrower-signature preview renderer.
      const sanctionLetterContent = buildSanctionLetterContent({
        loanId: renderRow.loan_id,
        customerName: renderRow.customer_name,
        customerAddress: renderRow.customer_address,
        dateOfBirth: renderRow.date_of_birth,
        disbursedAt: renderRow.disbursed_at,
        borrowerSignatureDataUri: renderRow.borrower_signature_data || null,
        borrowerSignatureSignedAt: renderRow.borrower_signature_signed_at || null,
        email: renderRow.email,
        mobile: renderRow.mobile_number,
        panNumber: renderRow.pan_number,
        aadhaarLast4: renderRow.aadhaar_last4,
        sanctionedAmount: renderRow.sanctioned_amount,
        processingFee: renderRow.processing_fee,
        gstAmount: renderRow.gst_amount,
        finalDisbursement: renderRow.final_disbursement,
        tenureDays: renderRow.tenure_days,
        totalInterestCharge: renderRow.total_interest_charge,
        totalRepaymentAmount: renderRow.total_repayment_amount,
        repaymentDate: renderRow.repayment_date,
        bankName: renderRow.bank_name,
        accountLast4: renderRow.account_last4,
        ifscCode: renderRow.ifsc_code
      })
      const html = sanctionLetterContent.html

      if (hasMeaningfulSanctionLetterHtml(html)) {
        await persistRenderedSanctionLetterHtml({
          row: renderRow,
          html,
          generatedSource: 'VIEW_REFRESH'
        })
      }

      const sanctionLetterHtml = buildSanctionLetterHtmlDocument(
        html,
        loanId
      )

      generatedPdf = await createSanctionLetterPdf({
        loanId: renderRow.loan_id,
        customerName: renderRow.customer_name,
        customerAddress: renderRow.customer_address,
        dateOfBirth: renderRow.date_of_birth,
        email: renderRow.email,
        mobile: renderRow.mobile_number,
        panNumber: renderRow.pan_number,
        aadhaarLast4: renderRow.aadhaar_last4,
        sanctionedAmount: renderRow.sanctioned_amount,
        processingFee: renderRow.processing_fee,
        gstAmount: renderRow.gst_amount,
        finalDisbursement: renderRow.final_disbursement,
        tenureDays: renderRow.tenure_days,
        totalInterestCharge: renderRow.total_interest_charge,
        totalRepaymentAmount: renderRow.total_repayment_amount,
        repaymentDate: renderRow.repayment_date,
        bankName: renderRow.bank_name,
        accountLast4: renderRow.account_last4,
        ifscCode: renderRow.ifsc_code,
        sanctionLetterHtml
      }, loanId, sanctionLetterHtml)

      const downloadName = `loan-sanction-letter-${loanId}.pdf`
      return res.download(generatedPdf.pdfPath, downloadName, async (error) => {
        await cleanupTemporaryFiles([generatedPdf?.tempDir])
        if (error && !res.headersSent) {
          console.error('[SANCTION_DOWNLOAD] Failed', { loanId, error: error.message })
        }
      })
    } catch (error) {
      await cleanupTemporaryFiles([generatedPdf?.tempDir])
      console.error('[SANCTION_DOWNLOAD] Error', { loanId, error: error.message })
      return res.status(500).json({
        success: false,
        message: 'Failed to generate sanction letter download',
        error: error.message
      })
    }
  })

  app.get('/api/loan-journey/sanction-letter/:loanId/view', async (req, res) => {
    const loanId = String(req.params?.loanId || '').trim()
    const token = String(req.query?.token || '').trim()

    res.set({
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      Pragma: 'no-cache',
      Expires: '0',
      'X-Frame-Options': 'SAMEORIGIN',
      'Content-Security-Policy': "frame-ancestors 'self'"
    })

    if (!loanId) {
      return res.status(400).json({ success: false, message: 'loanId is required' })
    }
    if (!token) {
      return res.status(400).json({ success: false, message: 'Download token is required' })
    }
    if (!verifySanctionLetterDownloadToken(token, loanId)) {
      return res.status(403).json({ success: false, message: 'Invalid or expired sanction letter link' })
    }

    try {
      const source = await loadSanctionLetterSource(loanId)
      const row = source?.row || null
      if (!row) {
        return res.status(404).json({ success: false, message: 'Sanction letter not found for this loan' })
      }
      const renderRow = await resolveSanctionLetterRenderRow({
        ...row,
        borrower_signature_data: row.borrower_signature_data || null,
        borrower_signature_signed_at: row.borrower_signature_signed_at || null
      })

      // Keep final view in lockstep with the borrower-signature preview renderer.
      const html = buildSanctionLetterContent({
        loanId: renderRow.loan_id,
        customerName: renderRow.customer_name,
        customerAddress: renderRow.customer_address,
        dateOfBirth: renderRow.date_of_birth,
        disbursedAt: renderRow.disbursed_at,
        borrowerSignatureDataUri: renderRow.borrower_signature_data || null,
        borrowerSignatureSignedAt: renderRow.borrower_signature_signed_at || null,
        email: renderRow.email,
        mobile: renderRow.mobile_number,
        panNumber: renderRow.pan_number,
        aadhaarLast4: renderRow.aadhaar_last4,
        sanctionedAmount: renderRow.sanctioned_amount,
        processingFee: renderRow.processing_fee,
        gstAmount: renderRow.gst_amount,
        finalDisbursement: renderRow.final_disbursement,
        tenureDays: renderRow.tenure_days,
        totalInterestCharge: renderRow.total_interest_charge,
        totalRepaymentAmount: renderRow.total_repayment_amount,
        repaymentDate: renderRow.repayment_date,
        bankName: renderRow.bank_name,
        accountLast4: renderRow.account_last4,
        ifscCode: renderRow.ifsc_code
      }).html

      if (hasMeaningfulSanctionLetterHtml(html)) {
        await persistRenderedSanctionLetterHtml({
          row: renderRow,
          html,
          generatedSource: 'VIEW_REFRESH'
        })
      }

      return res.type('html').send(html)
    } catch (error) {
      console.error('[SANCTION_VIEW] Error', { loanId, error: error.message })
      return res.status(500).json({
        success: false,
        message: 'Failed to load sanction letter view',
        error: error.message
      })
    }
  })

  app.get('/api/loan-journey/s/:shortCode', async (req, res) => {
    const shortCode = String(req.params?.shortCode || '').trim()
    if (!shortCode) {
      return res.status(400).json({ success: false, message: 'shortCode is required' })
    }

    try {
      return await redirectSanctionLink(res, shortCode, 'view')
    } catch (error) {
      console.error('[SANCTION_SHORT_VIEW] Error', { shortCode, error: error.message })
      return res.status(500).json({
        success: false,
        message: 'Failed to load short sanction letter link',
        error: error.message
      })
    }
  })

  app.get('/api/loan-journey/s/:shortCode/download', async (req, res) => {
    const shortCode = String(req.params?.shortCode || '').trim()
    if (!shortCode) {
      return res.status(400).json({ success: false, message: 'shortCode is required' })
    }

    try {
      return await redirectSanctionLink(res, shortCode, 'download')
    } catch (error) {
      console.error('[SANCTION_SHORT_DOWNLOAD] Error', { shortCode, error: error.message })
      return res.status(500).json({
        success: false,
        message: 'Failed to load short sanction letter download link',
        error: error.message
      })
    }
  })

  app.get('/api/loan-journey/sanction-letter-short/:shortCode', async (req, res) => {
    const shortCode = String(req.params?.shortCode || '').trim()
    if (!shortCode) {
      return res.status(400).json({ success: false, message: 'shortCode is required' })
    }

    try {
      return await redirectSanctionLink(res, shortCode, 'view')
    } catch (error) {
      console.error('[SANCTION_PUBLIC_SHORT_VIEW] Error', { shortCode, error: error.message })
      return res.status(500).json({
        success: false,
        message: 'Failed to load public short sanction letter link',
        error: error.message
      })
    }
  })

  app.get('/api/loan-journey/sanction-letter-short/:shortCode/download', async (req, res) => {
    const shortCode = String(req.params?.shortCode || '').trim()
    if (!shortCode) {
      return res.status(400).json({ success: false, message: 'shortCode is required' })
    }

    try {
      return await redirectSanctionLink(res, shortCode, 'download')
    } catch (error) {
      console.error('[SANCTION_PUBLIC_SHORT_DOWNLOAD] Error', { shortCode, error: error.message })
      return res.status(500).json({
        success: false,
        message: 'Failed to load public short sanction letter download link',
        error: error.message
      })
    }
  })

  app.post('/api/loan-journey/send-voucher', async (req, res) => {
    const loanId = String(req.body?.loanId || '').trim()
    const productId = String(req.body?.productId || '').trim()
    const amount = Number(req.body?.amount || 0)
    const denominationDetails = Array.isArray(req.body?.denominationDetails) ? req.body.denominationDetails : []
    const referenceId = String(req.body?.referenceId || '').trim() || null
    const customerDetailsInput = req.body?.customerDetails && typeof req.body.customerDetails === 'object'
      ? req.body.customerDetails
      : null
    const recipientDetailsInput = req.body?.recipientDetails && typeof req.body.recipientDetails === 'object'
      ? req.body.recipientDetails
      : null

    if (!loanId) {
      return res.status(400).json({ success: false, message: 'loanId is required' })
    }
    if (!amount || amount <= 0) {
      return res.status(400).json({ success: false, message: 'Valid amount is required' })
    }
    if (!denominationDetails.length) {
      return res.status(400).json({ success: false, message: 'At least one denomination detail is required' })
    }

    try {
      if (!await checkTermsRevision(req, res, loanId)) return
      const ensuredLoan = await ensureLoanJourneyByLoanId(loanId)
      if (!ensuredLoan) {
        return res.status(404).json({ success: false, message: 'Loan not found' })
      }

      const loanRows = await db.query(
        `SELECT loan_id, user_id, mobile_number, email, customer_name, stage, product_code
         FROM loan_journeys
         WHERE loan_id = ?
         LIMIT 1`,
        [loanId]
      )
      const loan = loanRows[0] || ensuredLoan
      const auditProductRows = await db.query(
        `SELECT product_code
         FROM offer_decision_audit_logs
         WHERE product_code IS NOT NULL
           AND product_code <> ''
           AND (user_id = ? OR mobile_number = ?)
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        [loan.user_id || null, loan.mobile_number || null]
      )
      const resolvedProductId = productId || String(loan.product_code || auditProductRows[0]?.product_code || '').trim()
      if (!String(loan.product_code || '').trim()) {
        try {
          await db.execute(
            `UPDATE loan_journeys
             SET product_code = COALESCE(product_code, ?),
                 updated_at = CURRENT_TIMESTAMP
             WHERE loan_id = ?`,
            [resolvedProductId, loanId]
          )
        } catch (backfillError) {
          console.warn('[HUBBLE_VOUCHER] Failed to backfill resolved product code', {
            loanId,
            productId: resolvedProductId,
            error: backfillError.message
          })
        }
      }
      const normalizedLoanEmail = String(loan.email || '').trim().toLowerCase()
      if (normalizedLoanEmail && !EMAIL_REGEX.test(normalizedLoanEmail)) {
        return res.status(400).json({ success: false, message: 'Loan email is invalid' })
      }

      if (!resolvedProductId) {
        return res.json({
          success: true,
          message: 'No productId available for this loan; skipping voucher generation and continuing disbursal',
          voucherOrder: {
            loan_id: loanId,
            reference_id: referenceId,
            product_id: null,
            amount,
            status: 'SKIPPED',
            disabled: true,
            reason: 'productId missing'
          }
        })
      }

      if (!HUBBLE_VOUCHER_ENABLED) {
        return res.json({
          success: true,
          message: 'Hubble voucher flow is disabled',
          voucherOrder: {
            loan_id: loanId,
            reference_id: referenceId,
            product_id: resolvedProductId,
            amount,
            status: 'DISABLED',
            disabled: true
          }
        })
      }

      const existingVoucherOrder = await getVoucherOrderByLoanId(loanId)
      if (existingVoucherOrder && ['PENDING', 'PROCESSING', 'SUCCESS'].includes(normalizeVoucherOrderStatus(existingVoucherOrder.status))) {
        return res.status(409).json({
          success: false,
          message: 'Voucher order already exists for this loan',
          voucherOrder: existingVoucherOrder
        })
      }

      const customerDetails = {
        name: String(customerDetailsInput?.name || loan.customer_name || 'Customer').trim(),
        phoneNumber: String(customerDetailsInput?.phoneNumber || loan.mobile_number || '').trim(),
        email: String(customerDetailsInput?.email || loan.email || '').trim().toLowerCase()
      }
      let productTitle = null
      try {
        const productResponse = await fetchHubbleProductById(resolvedProductId)
        productTitle = String(productResponse?.payload?.title || '').trim() || null
      } catch (productError) {
        console.warn('[HUBBLE_VOUCHER] Product lookup failed, continuing with productId only', {
          productId: resolvedProductId,
          error: productError.message
        })
      }
      const recipientDetails = recipientDetailsInput ? {
        name: String(recipientDetailsInput.name || customerDetails.name || '').trim(),
        phoneNumber: String(recipientDetailsInput.phoneNumber || customerDetails.phoneNumber || '').trim()
      } : null

      const voucherOrder = await placeHubbleVoucherOrder({
        loan,
        productId: resolvedProductId,
        productTitle,
        amount,
        denominationDetails,
        recipientDetails,
        customerDetails,
        referenceId
      })

      return res.json({
        success: true,
        message: normalizeVoucherOrderStatus(voucherOrder?.status) === 'SUCCESS'
          ? 'Voucher generated and emailed successfully'
          : 'Voucher order placed successfully',
        voucherOrder
      })
    } catch (error) {
      return res.status(error.statusCode || 500).json({
        success: false,
        message: 'Failed to place Hubble voucher order',
        error: error.message,
        requestId: error.requestId || null,
        details: error.payload || null
      })
    }
  })

  app.post('/api/loan-journey/mark-disbursed', async (req, res) => {
    const loanId = String(req.body?.loanId || '').trim()
    const referenceId = String(req.body?.referenceId || '').trim() || null
    const productId = String(req.body?.productId || '').trim() || null
    const amount = Number(req.body?.amount || 0)

    if (!loanId) {
      return res.status(400).json({ success: false, message: 'loanId is required' })
    }

    try {
      if (!await checkTermsRevision(req, res, loanId)) return
      const ensuredLoan = await ensureLoanJourneyByLoanId(loanId)
      if (!ensuredLoan) {
        return res.status(404).json({ success: false, message: 'Loan not found' })
      }

      const loanRows = await db.query(
        `SELECT loan_id, user_id, mobile_number, email, customer_name, stage, disbursed_at,
                sanctioned_amount, final_disbursement, account_last4, ifsc_code, kyc_review_status,
                last_error_code
         FROM loan_journeys
         WHERE loan_id = ?
         LIMIT 1`,
        [loanId]
      )
      const loan = loanRows[0] || ensuredLoan

      // The customer-auth middleware only checks req.body.mobile against the token, and this
      // endpoint never sends a mobile in its body -- so without this, any authenticated
      // customer's token could disburse ANY loanId, not just their own.
      // Compare via normalizeMobileForComparison (last-10-digits) rather than raw strings --
      // loan.mobile_number can carry a +91/91 prefix depending on how it was originally
      // written, while the token mobile is always the bare 10-digit form set at login, so a
      // strict string compare falsely rejected the loan's real owner.
      const tokenMobile = normalizeMobileForComparison(req.userAccessToken?.mobile)
      const loanMobile = normalizeMobileForComparison(loan.mobile_number)
      if (!tokenMobile || !loanMobile || tokenMobile !== loanMobile) {
        return res.status(403).json({ success: false, message: 'You are not authorized to disburse this loan' })
      }

      const currentStage = String(loan.stage || '').trim().toUpperCase()
      if (currentStage === 'DISBURSED') {
        return res.json({
          success: true,
          message: 'Loan is already marked as disbursed'
        })
      }
      if (!['SUMMARY_CONFIRMED', 'DISBURSEMENT_READY'].includes(currentStage)) {
        return res.status(409).json({
          success: false,
          message: 'Loan is not ready for disbursement yet. Complete the journey first.'
        })
      }
      // A duplicate journey that was retired in favour of another loan must never pay out, and a
      // customer with a loan already running must not get a second one through a stale loan ID.
      if (String(loan.last_error_code || '').trim().toUpperCase() === 'SUPERSEDED') {
        return res.status(409).json({
          success: false,
          code: 'LOAN_SUPERSEDED',
          message: 'This loan was replaced by another application. Please reload and continue with your current loan.'
        })
      }
      const runningLoan = await findActiveLoan({ userId: Number.isFinite(Number(loan.user_id)) ? Number(loan.user_id) : null })
      if (runningLoan && String(runningLoan.loan_id || '') !== String(loanId)) {
        return res.status(409).json({
          success: false,
          code: 'ACTIVE_LOAN_EXISTS',
          message: 'You already have a running loan. Please clear your current loan first before taking a new one.'
        })
      }
      const kycReviewStatus = String(loan.kyc_review_status || '').trim().toUpperCase()
      if (kycReviewStatus === 'PENDING' || kycReviewStatus === 'REJECTED') {
        return res.status(409).json({
          success: false,
          code: kycReviewStatus === 'PENDING' ? 'KYC_REVIEW_PENDING' : 'KYC_REVIEW_REJECTED',
          message: kycReviewStatus === 'PENDING'
            ? 'Your verification is under review. We will disburse your loan once it is approved.'
            : 'Your verification could not be approved. Please contact support.'
        })
      }

      // Look up full account number from penny_drop_logs (loan_journeys only stores last4)
      const pdRows = await db.query(
        `SELECT account_number, ifsc_code
         FROM penny_drop_logs
         WHERE penny_drop_status = 'VALID'
           AND (user_id = ? OR mobile_number = ?)
         ORDER BY created_at DESC
         LIMIT 1`,
        [loan.user_id || null, loan.mobile_number || null]
      )
      const pdRecord = pdRows[0] || null
      const fullAccountNumber = pdRecord?.account_number || null
      const resolvedIfsc = pdRecord?.ifsc_code || loan.ifsc_code || null

      if (!fullAccountNumber) {
        return res.status(409).json({
          success: false,
          message: 'No verified bank account found for this borrower. Complete bank verification first.'
        })
      }

      const voucherOrder = await getVoucherOrderByLoanId(loanId)
      if (HUBBLE_VOUCHER_ENABLED && !voucherOrder) {
        return res.status(409).json({
          success: false,
          message: 'Create the voucher order before marking the loan as disbursed'
        })
      }

      if (await latestTermsRevision(loanId)) {
        if (amount > 0 && Math.abs(amount - Number(loan.final_disbursement)) > 0.01) {
          return res.status(409).json({ success: false, code: 'TERMS_REVISED', message: 'Payout differs from the updated loan terms. Reload before disbursing.' })
        }
      }
      const transferAmount = toPositiveNumber(
        amount || loan.final_disbursement || loan.sanctioned_amount || 0
      )
      const transferRequest = {
        loanId,
        amount: transferAmount,
        beneficiaryAccountNumber: fullAccountNumber,
        beneficiaryIFSC: resolvedIfsc,
        beneficiaryName: loan.customer_name,
        mobileNumber: loan.mobile_number,
        idempotencyRef: (referenceId || voucherOrder?.reference_id ? (referenceId || voucherOrder.reference_id) + "-" + Date.now().toString().slice(-4) : null)
      }

      // ---- Transfer attempt ledger ----------------------------------------------------------
      // An earlier attempt that never got a verdict (bank 5xx, timeout, "do status check after
      // sometime") may already have paid. It is confirmed with a status inquiry first: SUCCESS
      // finishes the disbursal with that reference, FAILED allows a fresh attempt, anything else
      // blocks a new transfer so a retry cannot pay twice.
      const bankTransferLive = bankTransferService.isEnabled()
      const unresolvedRows = bankTransferLive
        ? await db.query(
            `SELECT id, transfer_reference, status
             FROM bank_transfer_attempts
             WHERE loan_id = ? AND status IN ('INITIATED', 'AMBIGUOUS', 'PROCESSING')
             ORDER BY id DESC
             LIMIT 1`,
            [loanId]
          )
        : []
      const unresolvedAttempt = unresolvedRows[0] || null
      if (unresolvedAttempt) {
        let inquiry = null
        try {
          inquiry = await bankTransferService.fetchTransferStatus({ transferReference: unresolvedAttempt.transfer_reference })
        } catch (inquiryError) {
          console.warn('[BANK_TRANSFER] Status inquiry failed for unresolved attempt', {
            loanId,
            transferReference: unresolvedAttempt.transfer_reference,
            error: inquiryError.message
          })
        }
        const inquiryStatus = String(inquiry?.mappedStatus?.status || '').toUpperCase()
        const inquiryMessage = String(inquiry?.mappedStatus?.providerStatusMessage || '').slice(0, 255) || null
        if (inquiryStatus === 'SUCCESS') {
          await db.execute(
            `UPDATE bank_transfer_attempts
             SET status = 'SUCCESS', provider_reference = ?, provider_status_code = ?, provider_message = ?, resolved_at = NOW()
             WHERE id = ?`,
            [inquiry.mappedStatus.providerReference || null, inquiry.mappedStatus.providerStatusCode || null, inquiryMessage, unresolvedAttempt.id]
          )
          console.warn('[BANK_TRANSFER] Earlier attempt confirmed paid by inquiry; finishing disbursal without a new transfer', {
            loanId,
            transferReference: unresolvedAttempt.transfer_reference,
            providerReference: inquiry.mappedStatus.providerReference || null
          })
          await markLoanAsDisbursed({
            loan,
            loanId,
            productId,
            amount: transferAmount,
            referenceId: unresolvedAttempt.transfer_reference,
            context: 'bank_transfer',
            utrNumber: inquiry.mappedStatus.providerReference || null,
            bankTransferStatus: 'SUCCESS',
            bankTransferReference: unresolvedAttempt.transfer_reference,
            bankTransferProvider: bankTransferService.getProvider()
          })
          return res.json({
            success: true,
            message: 'Bank confirmed the earlier transfer; loan marked as disbursed',
            transfer: {
              status: 'SUCCESS',
              transferReference: unresolvedAttempt.transfer_reference,
              providerReference: inquiry.mappedStatus.providerReference || null
            }
          })
        }
        if (inquiryStatus === 'FAILED') {
          await db.execute(
            `UPDATE bank_transfer_attempts
             SET status = 'FAILED', provider_status_code = ?, provider_message = ?, resolved_at = NOW()
             WHERE id = ?`,
            [inquiry.mappedStatus.providerStatusCode || null, inquiryMessage, unresolvedAttempt.id]
          )
        } else {
          return res.status(409).json({
            success: false,
            code: 'TRANSFER_CONFIRMATION_PENDING',
            message: 'Your previous transfer is still being confirmed with the bank. Please try again after some time. No new transfer will be made until it is confirmed.',
            transfer: { status: unresolvedAttempt.status, transferReference: unresolvedAttempt.transfer_reference }
          })
        }
      }

      // Validation errors surface here, before anything is recorded; an error after this point
      // means the bank call itself did not return a verdict.
      const transferReference = bankTransferLive ? bankTransferService.resolveTransferReference(transferRequest) : null
      let attemptId = null
      if (bankTransferLive) {
        const attemptInsert = await db.execute(
          `INSERT INTO bank_transfer_attempts (loan_id, provider, transfer_reference, amount, status)
           VALUES (?, ?, ?, ?, 'INITIATED')`,
          [loanId, bankTransferService.getProvider(), transferReference, transferAmount]
        )
        attemptId = attemptInsert?.insertId || null
      }

      let bankTransferResult
      try {
        bankTransferResult = await bankTransferService.initiateBankTransfer(transferRequest)
      } catch (transferError) {
        const httpStatus = Number(transferError?.response?.status || transferError?.statusCode || 0) || null
        const errorMessage = String(transferError?.message || 'Bank transfer error').slice(0, 255)
        console.error('[BANK_TRANSFER] Transfer attempt ended without a bank verdict', { loanId, transferReference, httpStatus, error: errorMessage })
        if (attemptId) {
          await db.execute(
            `UPDATE bank_transfer_attempts SET status = 'AMBIGUOUS', http_status = ?, error_message = ? WHERE id = ?`,
            [httpStatus, errorMessage, attemptId]
          ).catch((logError) => console.error('[BANK_TRANSFER] Attempt update failed:', logError.message))
        }
        return res.status(502).json({
          success: false,
          code: 'TRANSFER_UNCONFIRMED',
          message: 'The bank did not confirm the transfer. We will verify it with the bank before any retry; please try again after some time.',
          error: errorMessage
        })
      }

      if (attemptId) {
        const attemptStatus = !bankTransferResult.success
          ? 'FAILED'
          : (bankTransferResult.status === 'PROCESSING' ? 'PROCESSING' : 'SUCCESS')
        await db.execute(
          `UPDATE bank_transfer_attempts
           SET status = ?, provider_reference = ?, provider_status_code = ?, provider_message = ?,
               resolved_at = CASE WHEN ? IN ('SUCCESS', 'FAILED') THEN NOW() ELSE NULL END
           WHERE id = ?`,
          [
            attemptStatus,
            bankTransferResult.providerReference || null,
            bankTransferResult.providerStatusCode || null,
            String(bankTransferResult.providerStatusMessage || bankTransferResult.message || '').slice(0, 255) || null,
            attemptStatus,
            attemptId
          ]
        ).catch((logError) => console.error('[BANK_TRANSFER] Attempt update failed:', logError.message))
      }

      if (!bankTransferResult.success) {
        return res.status(502).json({
          success: false,
          message: 'Bank transfer failed',
          error: bankTransferResult.message || 'Unable to initiate bank transfer',
          transfer: bankTransferResult
        })
      }

      await markLoanAsDisbursed({
        loan,
        loanId,
        productId,
        amount: transferAmount,
        referenceId: bankTransferResult.transferReference || referenceId || voucherOrder?.reference_id || null,
        context: bankTransferResult.status === 'SKIPPED' ? 'manual' : 'bank_transfer',
        utrNumber: bankTransferResult.providerReference || null,
        bankTransferStatus: bankTransferResult.status || null,
        bankTransferReference: bankTransferResult.transferReference || null,
        bankTransferProvider: bankTransferResult.provider || null
      })

      if (bankTransferResult.status === 'PROCESSING') {
        return res.status(202).json({
          success: true,
          message: 'Bank transfer initiated and pending confirmation',
          transfer: bankTransferResult
        })
      }

      return res.json({
        success: true,
        message: bankTransferResult.status === 'SKIPPED'
          ? 'Loan marked as disbursed (bank transfer is disabled)'
          : 'Loan marked as disbursed successfully',
        transfer: bankTransferResult
      })
    } catch (error) {
      console.error('[MARK_DISBURSED] Failed', { loanId: req.body?.loanId || null, error: error.message })
      return res.status(500).json({
        success: false,
        message: 'Failed to mark loan as disbursed',
        error: error.message
      })
    }
  })

  // Admin-triggered refund to a customer's bank account, over the same ICICI transfer rail used
  // for disbursal (ICICI has no distinct reversal/refund API -- a refund is just another outbound
  // IMPS payment to the beneficiary already on file). Used when a customer was overcharged on
  // repayment and the excess needs to be sent back. Gated by a shared secret from kiosk-backend's
  // admin dashboard, NOT the customer UAT token mark-disbursed uses -- there is no other
  // admin-to-service trust between the two repos, so this must never be reachable by a customer's
  // own token the way /api/loan-journey/mark-disbursed is.
  app.post('/api/admin/loan-refund', async (req, res) => {
    const configuredSecret = String(process.env.INTERNAL_ADMIN_SERVICE_SECRET || '').trim()
    if (!configuredSecret) {
      return res.status(500).json({ success: false, message: 'INTERNAL_ADMIN_SERVICE_SECRET is not configured on this service.' })
    }
    const providedSecret = String(req.headers['x-internal-service-key'] || '').trim()
    const providedBuf = Buffer.from(providedSecret)
    const configuredBuf = Buffer.from(configuredSecret)
    const secretMatches = providedBuf.length === configuredBuf.length && crypto.timingSafeEqual(providedBuf, configuredBuf)
    if (!providedSecret || !secretMatches) {
      return res.status(401).json({ success: false, message: 'Unauthorized.' })
    }

    const loanId = String(req.body?.loanId || '').trim()
    const amount = Number(req.body?.amount)
    const reason = String(req.body?.reason || '').trim()
    const performedBy = String(req.body?.performedBy || '').trim() || 'Admin'

    if (!loanId) {
      return res.status(400).json({ success: false, message: 'loanId is required' })
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ success: false, message: 'A valid positive amount is required' })
    }
    if (!reason) {
      return res.status(400).json({ success: false, message: 'A reason is required for an admin-triggered refund' })
    }
    const maxRefundAmount = Number(process.env.REFUND_MAX_AMOUNT_INR || 2000) || 2000
    if (amount > maxRefundAmount) {
      return res.status(400).json({
        success: false,
        message: `Refund amount exceeds the configured limit of ₹${maxRefundAmount}. Raise REFUND_MAX_AMOUNT_INR if this is genuinely needed.`
      })
    }

    try {
      const loanRows = await db.query(
        `SELECT loan_id, user_id, mobile_number, customer_name, stage, account_last4, ifsc_code
         FROM loan_journeys
         WHERE loan_id = ?
         LIMIT 1`,
        [loanId]
      )
      const loan = loanRows[0]
      if (!loan) {
        return res.status(404).json({ success: false, message: 'Loan not found' })
      }
      if (String(loan.stage || '').trim().toUpperCase() !== 'DISBURSED') {
        return res.status(409).json({ success: false, message: 'Refunds are only supported for disbursed loans.' })
      }

      // Guard against a repeated click (or a retry after a slow/ambiguous response) compounding
      // into a bigger-than-cap total -- ICICI's own tranRefNo dedup only catches an *identical*
      // amount+reference being replayed, not a second, smaller refund stacking on top of one that
      // already went through.
      const priorRefundRows = await db.query(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM loan_ledger_entries
         WHERE loan_id = ? AND entry_type = 'REFUND' AND UPPER(COALESCE(status, '')) IN ('SUCCESS', 'PROCESSING')`,
        [loanId]
      )
      const priorRefundTotal = Number(priorRefundRows?.[0]?.total || 0)
      if (priorRefundTotal + amount > maxRefundAmount) {
        return res.status(409).json({
          success: false,
          message: `This loan already has ₹${priorRefundTotal} refunded. Adding ₹${amount} would exceed the ₹${maxRefundAmount} limit for this loan.`
        })
      }

      // loan_journeys only ever stores the last 4 digits -- the full account number lives on the
      // penny_drop verification record, same lookup mark-disbursed uses for the outbound transfer.
      const pdRows = await db.query(
        `SELECT account_number, ifsc_code
         FROM penny_drop_logs
         WHERE penny_drop_status = 'VALID'
           AND (user_id = ? OR mobile_number = ?)
         ORDER BY created_at DESC
         LIMIT 1`,
        [loan.user_id || null, loan.mobile_number || null]
      )
      const pdRecord = pdRows[0] || null
      const fullAccountNumber = pdRecord?.account_number || null
      const resolvedIfsc = pdRecord?.ifsc_code || loan.ifsc_code || null
      if (!fullAccountNumber) {
        return res.status(409).json({ success: false, message: 'No verified bank account found for this borrower.' })
      }

      // Deliberately distinct from disbursal's reference (never reuse loanId+amount+account+ifsc
      // as the sole basis) so this doesn't collide with the original disbursal's idempotency key.
      const idempotencyRef = `REFUND-${loanId}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`

      const bankTransferResult = await bankTransferService.initiateBankTransfer({
        loanId,
        amount,
        beneficiaryAccountNumber: fullAccountNumber,
        beneficiaryIFSC: resolvedIfsc,
        beneficiaryName: loan.customer_name,
        mobileNumber: loan.mobile_number,
        idempotencyRef
      })

      // BANK_TRANSFER_ENABLED=false makes initiateBankTransfer report status:'SKIPPED' with
      // success:true (a valid no-op for disbursal in some environments) -- but for a refund that
      // means no money actually moved, so it must NOT be reported to the admin as a success.
      const transferActuallySucceeded = bankTransferResult.success && bankTransferResult.status !== 'SKIPPED'

      await appendLoanLedgerEntry({
        loanId,
        userId: Number.isFinite(Number(loan?.user_id)) ? Number(loan.user_id) : null,
        entryType: 'REFUND',
        direction: 'DEBIT',
        amount,
        referenceType: 'BANK_TRANSFER_REFUND',
        referenceId: bankTransferResult.transferReference || idempotencyRef,
        status: transferActuallySucceeded ? (bankTransferResult.status || 'SUCCESS') : (bankTransferResult.status || 'FAILED'),
        sourceTable: 'admin_refund',
        metadata: {
          reason,
          performedBy,
          provider: bankTransferResult.provider || null,
          providerReference: bankTransferResult.providerReference || null,
          message: bankTransferResult.message || null
        }
      })

      if (bankTransferResult.status === 'SKIPPED') {
        return res.status(503).json({
          success: false,
          message: 'Bank transfer is disabled on this service (BANK_TRANSFER_ENABLED is not true) -- refund was NOT sent.',
          transfer: bankTransferResult
        })
      }
      if (!bankTransferResult.success) {
        return res.status(502).json({
          success: false,
          message: 'Bank transfer failed',
          error: bankTransferResult.message || 'Unable to initiate refund transfer',
          transfer: bankTransferResult
        })
      }
      if (bankTransferResult.status === 'PROCESSING') {
        return res.status(202).json({
          success: true,
          message: 'Refund initiated and pending confirmation with the bank.',
          transfer: bankTransferResult
        })
      }

      return res.json({
        success: true,
        message: 'Refund sent successfully.',
        transfer: bankTransferResult
      })
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: 'Failed to process refund',
        error: error.message
      })
    }
  })

  app.get('/api/loan-journey/voucher-order/:loanId', async (req, res) => {
    const loanId = String(req.params?.loanId || '').trim()
    if (!loanId) {
      return res.status(400).json({ success: false, message: 'loanId is required' })
    }

    try {
      if (!HUBBLE_VOUCHER_ENABLED) {
        const voucherOrder = await getVoucherOrderByLoanId(loanId)
        return res.json({
          success: true,
          disabled: true,
          message: 'Hubble voucher flow is disabled',
          voucherOrder: voucherOrder || null
        })
      }

      const voucherOrder = await getVoucherOrderByLoanId(loanId)
      if (!voucherOrder) {
        return res.status(404).json({ success: false, message: 'Voucher order not found' })
      }
      return res.json({ success: true, voucherOrder })
    } catch (error) {
      return res.status(500).json({ success: false, message: 'Failed to fetch voucher order', error: error.message })
    }
  })
}

module.exports = {
  registerLoanRoutes
}
