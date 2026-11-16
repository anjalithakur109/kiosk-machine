const { extractCrifScoreStatus } = require('./crifScoreStatus')
/**
 * CRIF service.
 *
 * Purpose:
 * - fetch bureau reports from CRIF
 * - read cached bureau checks when available
 * - normalize CRIF response payloads into a compact backend contract
 * - persist bureau summaries and eligibility snapshots
 *
 * This service is intentionally dependency-injected so route behavior can stay
 * unchanged while `server.js` becomes smaller and easier to follow.
 */

const CRIF_PLACEHOLDER_NAMES = new Set([
  'NEW USER',
  'DEMO USER',
  'CUSTOMER',
  'UNKNOWN',
  'NA',
  'N/A'
])

// How many calendar months back a payment-history bucket may sit and still count
// as "recent" for `maxDpdLast3Months`.
const DPD_LOOKBACK_MONTHS = 3

const MONTH_INDEX_BY_NAME = {
  JAN: 0,
  FEB: 1,
  MAR: 2,
  APR: 3,
  MAY: 4,
  JUN: 5,
  JUL: 6,
  AUG: 7,
  SEP: 8,
  OCT: 9,
  NOV: 10,
  DEC: 11
}

function normalizeCrifName(value) {
  return String(value || '')
    .trim()
    .replace(/\s+/g, ' ')
}

function isMeaningfulCrifName(value) {
  const normalized = normalizeCrifName(value).toUpperCase()
  return Boolean(normalized) && !CRIF_PLACEHOLDER_NAMES.has(normalized)
}

function extractCrifApplicantNameFromSegment(segment = {}) {
  if (!segment || typeof segment !== 'object') return null

  const directKeys = [
    'FULL-NAME',
    'FULLNAME',
    'FULL_NAME',
    'NAME',
    'APPLICANT-NAME',
    'APPLICANT_NAME',
    'CUSTOMER-NAME',
    'CUSTOMER_NAME',
    'BORROWER-NAME',
    'BORROWER_NAME',
    'HOLDER-NAME',
    'HOLDER_NAME',
    'CONSUMER-NAME',
    'CONSUMER_NAME'
  ]

  for (const key of directKeys) {
    const value = segment[key]
    if (value && typeof value === 'object') {
      const nestedCandidate = extractCrifApplicantNameFromSegment(value)
      if (nestedCandidate) {
        return nestedCandidate
      }
      continue
    }
    const candidate = normalizeCrifName(value)
    if (isMeaningfulCrifName(candidate)) {
      return candidate
    }
  }

  const nameParts = [
    segment['FIRST-NAME'],
    segment['MIDDLE-NAME'],
    segment['LAST-NAME'],
    segment.FIRST_NAME,
    segment.MIDDLE_NAME,
    segment.LAST_NAME
  ].map((part) => normalizeCrifName(part)).filter(Boolean)

  const joinedName = nameParts.join(' ')
  if (isMeaningfulCrifName(joinedName)) {
    return joinedName
  }

  for (const [key, value] of Object.entries(segment)) {
    if (!/NAME/i.test(String(key || ''))) continue
    const candidate = normalizeCrifName(value)
    if (isMeaningfulCrifName(candidate)) {
      return candidate
    }
  }

  return null
}

function extractCrifApplicantName(responseJson = {}) {
  const cirReport = responseJson?.['CIR-REPORT-FILE'] || responseJson || {}
  const candidateSegments = [
    cirReport?.['REQUEST-DATA']?.['APPLICANT-SEGMENT'],
    cirReport?.['REQUEST-FILE']?.INQUIRY?.['APPLICANT-SEGMENT'],
    cirReport?.['REPORT-DATA']?.['APPLICANT-SEGMENT'],
    cirReport?.['REPORT-DATA']?.['PERSONAL-DETAILS'],
    cirReport?.['REPORT-DATA']?.['CUSTOMER-DETAILS'],
    cirReport?.['REPORT-DATA']?.['CONSUMER-DETAILS'],
    cirReport?.['STANDARD-DATA']?.['APPLICANT-SEGMENT'],
    cirReport?.['STANDARD-DATA']?.['PERSONAL-DETAILS'],
    responseJson?.['REQUEST-DATA']?.['APPLICANT-SEGMENT'],
    responseJson?.['REQUEST-FILE']?.INQUIRY?.['APPLICANT-SEGMENT'],
    responseJson?.['REPORT-DATA']?.['APPLICANT-SEGMENT'],
    responseJson?.['REPORT-DATA']?.['PERSONAL-DETAILS']
  ]

  for (const segment of candidateSegments) {
    const candidate = extractCrifApplicantNameFromSegment(segment)
    if (candidate) return candidate
  }

  return null
}

function extractTradelineTypeText(tradeline) {
  const candidates = [
    tradeline?.['ACCOUNT-TYPE'],
    tradeline?.['ACCOUNT-TYPE-DESC'],
    tradeline?.['ACCT-TYPE'],
    tradeline?.['LOAN-TYPE'],
    tradeline?.TYPE,
    tradeline?.['CREDIT-TYPE']
  ]

  const parts = []
  for (const candidate of candidates) {
    if (!candidate) continue
    if (typeof candidate === 'string') {
      parts.push(candidate)
      continue
    }
    if (typeof candidate === 'object') {
      for (const value of Object.values(candidate)) {
        if (typeof value === 'string') parts.push(value)
      }
    }
  }

  return parts.join(' ').toLowerCase()
}

function extractTradelineAmount(tradeline, parseNumberLike) {
  const amountCandidates = [
    tradeline?.['HIGH-CREDIT'],
    tradeline?.['DISBURSED-AMT'],
    tradeline?.['DISBURSED-AMOUNT'],
    tradeline?.['SANCTIONED-AMT'],
    tradeline?.['CREDIT-LIMIT'],
    tradeline?.['AMOUNT'],
    tradeline?.['LOAN-AMT']
  ]

  for (const candidate of amountCandidates) {
    const numeric = parseNumberLike(candidate)
    if (numeric !== null) return numeric
  }
  return null
}

function normalizeCrifDate(value) {
  if (!value) return null
  const raw = String(value).trim()
  if (!raw) return null

  const direct = new Date(raw)
  if (!Number.isNaN(direct.getTime())) {
    return direct.toISOString().slice(0, 10)
  }

  const dashMatch = raw.match(/^(\d{2})-(\d{2})-(\d{4})$/)
  if (dashMatch) {
    const parsed = new Date(`${dashMatch[3]}-${dashMatch[2]}-${dashMatch[1]}T00:00:00Z`)
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10)
  }

  const slashMatch = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/)
  if (slashMatch) {
    const parsed = new Date(`${slashMatch[3]}-${slashMatch[2]}-${slashMatch[1]}T00:00:00Z`)
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10)
  }

  return null
}

function normalizePaymentHistoryToken(token) {
  const normalized = String(token || '').trim().toUpperCase()
  if (!normalized) return null
  if (['STD', '000', '0', 'XXX', 'NA', 'N/A'].includes(normalized)) return 0
  if (['SMA', 'SUB', 'DBT', 'LSS', 'WOF', 'SET', 'LOSS'].includes(normalized)) return 90
  if (/^\d{1,3}$/.test(normalized)) return Number(normalized)
  return null
}

// A payment-history bucket is `DPD/ASSET-CLASS` (e.g. `811/STD`). Only the first
// half is the day count; the asset class never contributes days on its own.
function extractDpdFromHistoryBucket(bucket) {
  const [dpdToken] = String(bucket || '').trim().split('/')
  return normalizePaymentHistoryToken(dpdToken)
}

// CRIF labels history months as `Jul:2024`. Convert to a month ordinal so
// buckets can be compared against the lookback window.
function parseHistoryMonthLabel(label) {
  const match = String(label || '').trim().match(/^([A-Za-z]{3})[^0-9]*(\d{4})$/)
  if (!match) return null
  const monthIndex = MONTH_INDEX_BY_NAME[match[1].toUpperCase()]
  if (typeof monthIndex === 'undefined') return null
  return (Number(match[2]) * 12) + monthIndex
}

function monthOrdinalFromIsoDate(isoDate) {
  if (!isoDate) return null
  const match = String(isoDate).match(/^(\d{4})-(\d{2})/)
  if (!match) return null
  return (Number(match[1]) * 12) + (Number(match[2]) - 1)
}

function monthOrdinalFromDate(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null
  return (date.getFullYear() * 12) + date.getMonth()
}

// Reads a `{ NAME, DATES, VALUES }` history entry and returns the worst DPD that
// actually falls inside the lookback window. Buckets are aligned to their own
// month label so a long-closed account cannot contribute stale days.
function extractRecentDpdFromHistoryEntry(entry, referenceMonth, anchorMonth) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  if (referenceMonth === null) return null

  const buckets = String(entry.VALUES ?? entry.values ?? '')
    .split('|')
    .map((bucket) => bucket.trim())
    .filter(Boolean)
  if (!buckets.length) return null

  const monthLabels = String(entry.DATES ?? entry.dates ?? '')
    .split('|')
    .map((label) => label.trim())
    .filter(Boolean)

  let maxDpd = null
  for (let index = 0; index < buckets.length; index += 1) {
    // Prefer the bucket's own label; fall back to walking back month-by-month
    // from the reported date, since CRIF orders history most-recent-first.
    const bucketMonth = parseHistoryMonthLabel(monthLabels[index])
      ?? (anchorMonth === null ? null : anchorMonth - index)
    if (bucketMonth === null) continue

    const monthsAgo = referenceMonth - bucketMonth
    if (monthsAgo < 0 || monthsAgo >= DPD_LOOKBACK_MONTHS) continue

    const dpd = extractDpdFromHistoryBucket(buckets[index])
    if (dpd === null) continue
    if (maxDpd === null || dpd > maxDpd) maxDpd = dpd
  }

  return maxDpd
}

function extractRecentDpdSignals(tradeline, parseNumberLike, referenceDate = new Date()) {
  const directLast3MonthKeys = [
    'MAX-DPD-LAST-3-MONTHS',
    'MAX DPD LAST 3 MONTHS',
    'MAX-DPD-3M',
    'DPD-LAST-3-MONTHS',
    'DPD IN LAST 3 MONTHS',
    'DAYS-PAST-DUE-LAST-3-MONTHS'
  ]

  for (const key of directLast3MonthKeys) {
    const numeric = parseNumberLike(tradeline?.[key])
    if (numeric !== null) {
      return {
        maxDpdLast3Months: numeric,
        dpdSource: key
      }
    }
  }

  const referenceMonth = monthOrdinalFromDate(referenceDate)
  const anchorMonth = monthOrdinalFromIsoDate(normalizeCrifDate(
    tradeline?.['REPORTED-DT']
    ?? tradeline?.['DATE-REPORTED']
    ?? tradeline?.['REPORTED-DATE']
    ?? null
  ))

  const paymentHistoryCandidates = Object.entries(tradeline || {})
    // DPD should come from payment-history style buckets like `013/STD`,
    // not from overdue amount fields such as `OVERDUE-AMT`.
    .filter(([key]) => /(HISTORY|DPD|PAST DUE|DAYS PAST DUE|DELINQ|WORST DPD)/i.test(String(key || '')))

  let maxDpdLast3Months = null
  let dpdSource = null

  for (const [key, value] of paymentHistoryCandidates) {
    const entries = Array.isArray(value) ? value : [value]
    for (const entry of entries) {
      const derived = extractRecentDpdFromHistoryEntry(entry, referenceMonth, anchorMonth)
      if (derived === null) continue
      if (maxDpdLast3Months === null || derived > maxDpdLast3Months) {
        maxDpdLast3Months = derived
        dpdSource = entry?.NAME ? `${key}:${entry.NAME}` : key
      }
    }
  }

  return {
    maxDpdLast3Months,
    dpdSource
  }
}

function normalizeTradeline(tradeline, parseNumberLike) {
  const amount = extractTradelineAmount(tradeline, parseNumberLike)
  const currentBalance = parseNumberLike(
    tradeline?.['CURRENT-BAL']
    ?? tradeline?.['CURRENT-BALANCE']
    ?? tradeline?.['BALANCE']
    ?? tradeline?.['OUTSTANDING-BAL']
    ?? tradeline?.['AMT-OVERDUE']
  )
  // Kept distinct from currentBalance (which only falls back to AMT-OVERDUE when no
  // real balance field exists) so a genuine overdue-amount figure is available even
  // for tradelines that also report a normal, larger outstanding balance.
  const overdueAmount = parseNumberLike(
    tradeline?.['AMT-OVERDUE']
    ?? tradeline?.['OVERDUE-AMT']
    ?? tradeline?.['AMOUNT-OVERDUE']
    ?? tradeline?.['OVERDUE-AMOUNT']
    ?? tradeline?.['OVERDUE-BAL']
    ?? null
  )
  const disbursedDate = normalizeCrifDate(
    // `DISBURSED-DT` is what CIR PRO V2 actually ships; the rest are older or
    // vendor-specific spellings kept as fallbacks.
    tradeline?.['DISBURSED-DT']
    ?? tradeline?.['DATE-DISBURSED']
    ?? tradeline?.['DISBURSED-DATE']
    ?? tradeline?.['DATE OPENED']
    ?? tradeline?.['DATE-OPENED']
    ?? tradeline?.['DATE-REPORTED']
    ?? null
  )
  const closedDate = normalizeCrifDate(
    tradeline?.['CLOSED-DT']
    ?? tradeline?.['DATE-CLOSED']
    ?? tradeline?.['CLOSED-DATE']
    ?? tradeline?.['DATE OF CLOSURE']
    ?? null
  )
  const accountStatus = String(tradeline?.['ACCOUNT-STATUS'] ?? tradeline?.STATUS ?? '').trim().toLowerCase()
  const dpdSignals = extractRecentDpdSignals(tradeline, parseNumberLike)

  return {
    typeText: extractTradelineTypeText(tradeline),
    amount,
    currentBalance,
    overdueAmount,
    disbursedDate,
    closedDate,
    accountStatus,
    maxDpdLast3Months: dpdSignals.maxDpdLast3Months,
    dpdSource: dpdSignals.dpdSource,
    isClosed: Boolean(closedDate)
      || ['closed', 'settled', 'written off', 'written-off', 'suit filed', 'post write off', 'post-written off'].includes(accountStatus)
  }
}

function computeCrifSignals(tradelines, accountSummary, parseNumberLike) {
  const normalizedTradelines = Array.isArray(tradelines) ? tradelines : []
  const loanKeywords = ['auto', 'car', 'vehicle', 'personal']
  const homeLoanKeywords = ['home', 'housing', 'mortgage', 'lap', 'loan against property']
  const carLoanKeywords = ['auto', 'car', 'vehicle', 'two wheeler', 'bike']
  let maxAutoOrPersonalLoanAmount = null
  let activeLoansCount = 0
  let hasHomeLoan = false
  let hasCarLoan = false
  let hasOtherLoan = false
  const detectedLoanTypes = new Set()

  for (const tradeline of normalizedTradelines) {
    const typeText = extractTradelineTypeText(tradeline)
    const currentBalance = parseNumberLike(
      tradeline?.['CURRENT-BAL']
      ?? tradeline?.['CURRENT-BALANCE']
      ?? tradeline?.['BALANCE']
      ?? tradeline?.['OUTSTANDING-BAL']
      ?? tradeline?.['AMT-OVERDUE']
    )
    const closedDate = tradeline?.['DATE-CLOSED'] ?? tradeline?.['CLOSED-DATE'] ?? tradeline?.['DATE OF CLOSURE'] ?? null
    const accountStatus = String(tradeline?.['ACCOUNT-STATUS'] ?? tradeline?.STATUS ?? '').trim().toLowerCase()
    const isClosed = Boolean(closedDate)
      || ['closed', 'settled', 'written off', 'written-off', 'suit filed', 'post write off', 'post-written off'].includes(accountStatus)
    if (!isClosed && (currentBalance === null || currentBalance > 0)) {
      activeLoansCount += 1
    }

    if (homeLoanKeywords.some((keyword) => typeText.includes(keyword))) {
      hasHomeLoan = true
      detectedLoanTypes.add('HOME_LOAN')
    } else if (carLoanKeywords.some((keyword) => typeText.includes(keyword))) {
      hasCarLoan = true
      detectedLoanTypes.add('CAR_LOAN')
    } else if (typeText.includes('loan')) {
      hasOtherLoan = true
      detectedLoanTypes.add('OTHER_LOAN')
    }

    if (!loanKeywords.some((keyword) => typeText.includes(keyword))) continue
    const amount = extractTradelineAmount(tradeline, parseNumberLike)
    if (amount === null) continue
    if (maxAutoOrPersonalLoanAmount === null || amount > maxAutoOrPersonalLoanAmount) {
      maxAutoOrPersonalLoanAmount = amount
    }
  }

  const primarySummary = accountSummary?.['PRIMARY-ACCOUNTS-SUMMARY'] || {}
  const overdueAccounts = parseNumberLike(primarySummary?.['OVERDUE-ACCOUNTS'])
  const totalAmountOverdue = parseNumberLike(primarySummary?.['TOTAL-AMT-OVERDUE'])
  const noCurrentOverdue = (overdueAccounts === null || overdueAccounts <= 0)
    && (totalAmountOverdue === null || totalAmountOverdue <= 0)

  const performAttrs = Array.isArray(accountSummary?.['PERFORM-ATTRIBUTES']) ? accountSummary['PERFORM-ATTRIBUTES'] : []
  const attrMap = {}
  for (const item of performAttrs) {
    const key = String(item?.['ATTR-NAME'] || '').trim().toUpperCase()
    if (!key) continue
    attrMap[key] = item?.['ATTR-VALUE']
  }
  const recentRepaymentIndicators = [
    'NEW-DELINQ-ACCOUNT-IN-LAST-SIX-MONTHS',
    'NUMBER-OF-LOANS-DELINQUENT-IN-LAST-12-MONTHS',
    'MAX-DELINQ-INCREASE-12-MONTHS',
    'TOTAL-DELINQ-INCREASE-12-MONTHS'
  ]
  let hasAnyIndicator = false
  let hasRecentDelinquency = false
  for (const key of recentRepaymentIndicators) {
    const numeric = parseNumberLike(attrMap[key])
    if (numeric === null) continue
    hasAnyIndicator = true
    if (numeric > 0) {
      hasRecentDelinquency = true
      break
    }
  }

  return {
    maxAutoOrPersonalLoanAmount,
    hasLargeAutoOrPersonalLoan: maxAutoOrPersonalLoanAmount !== null && maxAutoOrPersonalLoanAmount >= 500000,
    activeLoansCount,
    hasHomeLoan,
    hasCarLoan,
    hasOtherLoan,
    detectedLoanTypes: Array.from(detectedLoanTypes),
    noCurrentOverdue,
    goodRepaymentHistoryRecently: hasAnyIndicator && !hasRecentDelinquency
  }
}

function collectPhoneNumbersFromCrifNode(node, normalizeMobileForComparison, collector = new Set()) {
  if (!node || typeof node === 'undefined') return collector
  if (Array.isArray(node)) {
    node.forEach((item) => collectPhoneNumbersFromCrifNode(item, normalizeMobileForComparison, collector))
    return collector
  }
  if (typeof node !== 'object') return collector

  for (const [key, value] of Object.entries(node)) {
    const keyText = String(key || '').toUpperCase()
    const looksLikePhoneField = keyText.includes('PHONE') || keyText.includes('MOBILE') || keyText.includes('CONTACT') || keyText.includes('TEL')

    if (looksLikePhoneField && value !== null && typeof value !== 'object') {
      const normalized = normalizeMobileForComparison(value)
      if (normalized.length === 10) collector.add(normalized)
    } else if (looksLikePhoneField && value && typeof value === 'object') {
      const nestedValues = Array.isArray(value) ? value : Object.values(value)
      nestedValues.forEach((nestedValue) => {
        const normalized = normalizeMobileForComparison(nestedValue)
        if (normalized.length === 10) collector.add(normalized)
      })
    }

    if (value && typeof value === 'object') {
      collectPhoneNumbersFromCrifNode(value, normalizeMobileForComparison, collector)
    }
  }

  return collector
}

function extractBureauMobilesFromCrifResponse(cirReport = {}, normalizeMobileForComparison) {
  const collector = new Set()
  collectPhoneNumbersFromCrifNode(cirReport?.['REQUEST-DATA'] || {}, normalizeMobileForComparison, collector)
  collectPhoneNumbersFromCrifNode(cirReport?.['REPORT-DATA'] || {}, normalizeMobileForComparison, collector)
  return Array.from(collector)
}

// The occupation the bureau holds for the applicant (CRIF EMPLOYMENT-DETAILS, e.g. "SELF EMPLOYED",
// "SALARIED"). Lenders report it per account, so entries can disagree; the most recently reported one wins.
function extractBureauOccupation(cirReport = {}) {
  const details = cirReport?.['REPORT-DATA']?.['STANDARD-DATA']?.['EMPLOYMENT-DETAILS']
  if (!Array.isArray(details)) return null
  const toTime = (value) => {
    const match = String(value || '').match(/^(\d{2})-(\d{2})-(\d{4})$/)
    return match ? Date.UTC(Number(match[3]), Number(match[2]) - 1, Number(match[1])) : 0
  }
  let best = null
  for (const item of details) {
    const detail = item?.['EMPLOYMENT-DETAIL'] || item || {}
    const occupation = String(detail.OCCUPATION || '').trim().toUpperCase()
    if (!occupation) continue
    const reportedAt = Math.max(toTime(detail['LAST-REPORTED-DT']), toTime(detail['FIRST-REPORTED-DT']))
    if (!best || reportedAt > best.reportedAt) best = { occupation, reportedAt }
  }
  return best ? best.occupation : null
}

function parseCrifResponseSummary(responseJson, rawText, fallbackInquiryRefNo, deps) {
  const { detectAndDecodeEmbeddedReport, findFirstNumericByKey, normalizeMobileForComparison, parseNumberLike } = deps
  const cirReport = responseJson?.['CIR-REPORT-FILE'] || {}
  const standardData = cirReport?.['REPORT-DATA']?.['STANDARD-DATA'] || {}
  const decodedReport = detectAndDecodeEmbeddedReport(responseJson)
  const scoreArray = Array.isArray(standardData?.SCORE) ? standardData.SCORE : []
  const creditScoreFromArray = scoreArray.find((item) => {
    const numeric = Number(String(item?.VALUE || item?.['SCORE-VALUE'] || '').replace(/[^\d.-]/g, ''))
    return Number.isFinite(numeric) && numeric >= 300 && numeric <= 950
  })
  const creditScore = (creditScoreFromArray
    ? Number(String(creditScoreFromArray.VALUE || creditScoreFromArray['SCORE-VALUE']).replace(/[^\d.-]/g, ''))
    : null) || findFirstNumericByKey(responseJson, (key, value) => {
    if (value === null || typeof value === 'object') return false
    const keyText = String(key || '').toLowerCase()
    const numeric = Number(String(value).replace(/[^\d.-]/g, ''))
    return Number.isFinite(numeric) && numeric >= 300 && numeric <= 950 && (keyText.includes('score') || keyText.includes('cibil'))
  }) || (() => {
    const match = String(rawText || '').match(/\b(?:credit score|cibil score|score)\D{0,20}([3-9]\d{2})\b/i)
    return match ? Number(match[1]) : null
  })()

  const reportHtml = decodedReport?.type === 'html' ? decodedReport.content.toString('utf8') : null
  const applicantName = extractCrifApplicantName(responseJson)

  const providerReferenceId = cirReport?.['HEADER-SEGMENT']?.['REPORT-ID'] || null
  const bureauStatus = cirReport?.['HEADER-SEGMENT']?.STATUS || cirReport?.ERRORS?.[0]?.['ERROR-CODE'] || null
  const tradelines = Array.isArray(standardData?.TRADELINES) ? standardData.TRADELINES : []
  const inquiryHistory = Array.isArray(standardData?.['INQUIRY-HISTORY']) ? standardData['INQUIRY-HISTORY'] : []
  const accountSummary = cirReport?.['REPORT-DATA']?.['ACCOUNTS-SUMMARY'] || null
  const signals = computeCrifSignals(tradelines, accountSummary, parseNumberLike)
  const normalizedTradelines = tradelines.map((tradeline) => normalizeTradeline(tradeline, parseNumberLike))
  const bureauMobiles = extractBureauMobilesFromCrifResponse(cirReport, normalizeMobileForComparison)

  return {
    creditScore: Number.isFinite(creditScore) ? creditScore : null,
    // Why there is no score (CRIF does not score files with more than 50 active accounts, for example); the VALUE it
    // returns in that case is a status code, not a score.
    notScoredReason: extractCrifScoreStatus(responseJson).notScoredReason,
    notScoredCode: extractCrifScoreStatus(responseJson).notScoredCode,
    applicantName: applicantName ? String(applicantName) : null,
    providerReferenceId: providerReferenceId ? String(providerReferenceId) : null,
    bureauStatus: bureauStatus ? String(bureauStatus) : null,
    inquiryRefNo: fallbackInquiryRefNo || null,
    reportHtml,
    decodedReportType: decodedReport?.type || null,
    decodedReportContent: decodedReport?.content || null,
    tradelineCount: tradelines.length,
    inquiryHistoryCount: inquiryHistory.length,
    accountSummary,
    normalizedTradelines,
    maxAutoOrPersonalLoanAmount: signals.maxAutoOrPersonalLoanAmount,
    hasLargeAutoOrPersonalLoan: signals.hasLargeAutoOrPersonalLoan,
    activeLoansCount: signals.activeLoansCount,
    hasHomeLoan: signals.hasHomeLoan,
    hasCarLoan: signals.hasCarLoan,
    hasOtherLoan: signals.hasOtherLoan,
    detectedLoanTypes: signals.detectedLoanTypes,
    noCurrentOverdue: signals.noCurrentOverdue,
    goodRepaymentHistoryRecently: signals.goodRepaymentHistoryRecently,
    bureauMobiles,
    bureauOccupation: extractBureauOccupation(cirReport),
    requestErrors: cirReport?.ERRORS || []
  }
}

function extractApplicantAddressFromCrifPayload(payload) {
  const raw = payload?.['REQUEST-FILE']?.INQUIRY?.['APPLICANT-SEGMENT']?.ADDRESSES?.[0] || null
  if (!raw || typeof raw !== 'object') return null
  return {
    type: raw.TYPE || null,
    addressText: raw['ADDRESS-TEXT'] || null,
    city: raw.CITY || null,
    state: raw.STATE || null,
    pin: raw.PIN || null,
    country: raw.COUNTRY || null
  }
}

function buildCrifSummaryForStorage(summary, parseNumberLike) {
  return {
    creditScore: Number.isFinite(Number(summary?.creditScore)) ? Number(summary.creditScore) : null,
    notScoredReason: summary?.notScoredReason || null,
    notScoredCode: summary?.notScoredCode || null,
    applicantName: summary?.applicantName || null,
    providerReferenceId: summary?.providerReferenceId || null,
    bureauStatus: summary?.bureauStatus || null,
    inquiryRefNo: summary?.inquiryRefNo || null,
    tradelineCount: Number.isFinite(Number(summary?.tradelineCount)) ? Number(summary.tradelineCount) : 0,
    inquiryHistoryCount: Number.isFinite(Number(summary?.inquiryHistoryCount)) ? Number(summary.inquiryHistoryCount) : 0,
    accountSummary: summary?.accountSummary || null,
    normalizedTradelines: Array.isArray(summary?.normalizedTradelines) ? summary.normalizedTradelines : [],
    maxAutoOrPersonalLoanAmount: parseNumberLike(summary?.maxAutoOrPersonalLoanAmount),
    hasLargeAutoOrPersonalLoan: Boolean(summary?.hasLargeAutoOrPersonalLoan),
    activeLoansCount: parseNumberLike(summary?.activeLoansCount),
    hasHomeLoan: Boolean(summary?.hasHomeLoan),
    hasCarLoan: Boolean(summary?.hasCarLoan),
    hasOtherLoan: Boolean(summary?.hasOtherLoan),
    detectedLoanTypes: Array.isArray(summary?.detectedLoanTypes) ? summary.detectedLoanTypes : [],
    noCurrentOverdue: typeof summary?.noCurrentOverdue === 'boolean' ? summary.noCurrentOverdue : null,
    goodRepaymentHistoryRecently: typeof summary?.goodRepaymentHistoryRecently === 'boolean' ? summary.goodRepaymentHistoryRecently : null,
    bureauMobiles: Array.isArray(summary?.bureauMobiles) ? summary.bureauMobiles : [],
    bureauOccupation: summary?.bureauOccupation || null,
    requestErrors: Array.isArray(summary?.requestErrors) ? summary.requestErrors : [],
    decodedReportType: summary?.decodedReportType || null,
    hasReportHtml: Boolean(summary?.reportHtml),
    decodedReportSize: Buffer.isBuffer(summary?.decodedReportContent) ? summary.decodedReportContent.length : null
  }
}

function buildCrifClientResult(summary, extra = {}, parseNumberLike) {
  return {
    fromCache: Boolean(extra.fromCache),
    httpStatus: Number.isFinite(Number(extra.httpStatus)) ? Number(extra.httpStatus) : null,
    creditScore: Number.isFinite(Number(summary?.creditScore)) ? Number(summary.creditScore) : null,
    bureauStatus: summary?.bureauStatus || null,
    inquiryRefNo: summary?.inquiryRefNo || null,
    applicantName: summary?.applicantName || null,
    providerReferenceId: summary?.providerReferenceId || null,
    tradelineCount: Number.isFinite(Number(summary?.tradelineCount)) ? Number(summary.tradelineCount) : 0,
    inquiryHistoryCount: Number.isFinite(Number(summary?.inquiryHistoryCount)) ? Number(summary.inquiryHistoryCount) : 0,
    accountSummary: summary?.accountSummary || null,
    normalizedTradelines: Array.isArray(summary?.normalizedTradelines) ? summary.normalizedTradelines : [],
    maxAutoOrPersonalLoanAmount: parseNumberLike(summary?.maxAutoOrPersonalLoanAmount),
    hasLargeAutoOrPersonalLoan: Boolean(summary?.hasLargeAutoOrPersonalLoan),
    activeLoansCount: parseNumberLike(summary?.activeLoansCount),
    hasHomeLoan: Boolean(summary?.hasHomeLoan),
    hasCarLoan: Boolean(summary?.hasCarLoan),
    hasOtherLoan: Boolean(summary?.hasOtherLoan),
    detectedLoanTypes: Array.isArray(summary?.detectedLoanTypes) ? summary.detectedLoanTypes : [],
    noCurrentOverdue: typeof summary?.noCurrentOverdue === 'boolean' ? summary.noCurrentOverdue : null,
    goodRepaymentHistoryRecently: typeof summary?.goodRepaymentHistoryRecently === 'boolean' ? summary.goodRepaymentHistoryRecently : null,
    bureauMobiles: Array.isArray(summary?.bureauMobiles) ? summary.bureauMobiles : [],
    bureauOccupation: summary?.bureauOccupation || null,
    requestErrors: Array.isArray(summary?.requestErrors) ? summary.requestErrors : [],
    decodedReportType: summary?.decodedReportType || null,
    hasHtmlReport: Boolean(summary?.reportHtml),
    decodedReportAvailable: Boolean(summary?.decodedReportType)
  }
}

function normalizeCrifCacheMobile(value) {
  const digits = String(value || '').replace(/\D/g, '')
  return digits.length >= 10 ? digits.slice(-10) : digits
}

async function getLatestCreditBureauCheck(userId, panNumber, mobile, { db }) {
  const now = new Date()
  // Bureau pulls are billable/compliance-sensitive: reuse one successful CRIF report
  // for the whole current calendar month, then allow a fresh pull after month change.
  const cutoff = new Date(now.getFullYear(), now.getMonth(), 1)
  const identityClauses = []
  const identityParams = []
  const normalizedPan = String(panNumber || '').trim().toUpperCase()
  const normalizedMobile = normalizeCrifCacheMobile(mobile)

  if (userId) {
    identityClauses.push('user_id = ?')
    identityParams.push(userId)
  }
  if (normalizedPan) {
    identityClauses.push('UPPER(COALESCE(pan_number, \'\')) = ?')
    identityParams.push(normalizedPan)
  }
  if (normalizedMobile) {
    identityClauses.push('RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(mobile_number, \'\'), \'+\', \'\'), \'-\', \'\'), \' \', \'\'), \'.\', \'\'), 10) = ?')
    identityParams.push(normalizedMobile)
  }

  if (!identityClauses.length) return null

  const sql = `SELECT *
       FROM credit_bureau_checks
       WHERE provider_name = 'CRIF_HIGH_MARK'
         AND (${identityClauses.join(' OR ')})
         AND (
           credit_score IS NOT NULL
           OR bureau_status = 'SUCCESS'
           OR report_html IS NOT NULL
           OR decoded_report_type IS NOT NULL
         )
         AND COALESCE(report_generated_at, created_at) >= ?
       ORDER BY COALESCE(report_generated_at, created_at) DESC, id DESC
       LIMIT 1`
  const params = [...identityParams, cutoff]
  const rows = await db.query(sql, params)
  return rows[0] || null
}

async function saveEligibilityCheck({ userId, aadhaar, panNumber, creditScore }, db) {
  if (!panNumber || !Number.isFinite(creditScore)) return
  await db.execute(
    `INSERT INTO eligibility_checks (user_id, aadhaar_number, pan_number, cibil_score, is_eligible)
     VALUES (?, ?, ?, ?, ?)`,
    [userId || null, aadhaar || 'NA', panNumber, creditScore, creditScore > 700]
  )
}

async function fetchAndStoreCrifCreditReport(params) {
  const {
    userId,
    mobile,
    panNumber,
    panData = {},
    aadhaar = null,
    db,
    fetchImpl,
    crifConfig,
    buildCrifRequestPayload,
    sanitizeCrifResponsePayloadForStorage,
    detectAndDecodeEmbeddedReport,
    findFirstNumericByKey,
    normalizeMobileForComparison,
    parseNumberLike
  } = params

  if (!panNumber) throw new Error('PAN number is required for CRIF check')
  if (!(crifConfig.apiUrl && crifConfig.customerId && crifConfig.password && crifConfig.userId)) {
    throw new Error('CRIF credentials are not configured')
  }

  const panDetailRows = await db.query(
    `SELECT *
     FROM pan_details
     WHERE (? IS NOT NULL AND user_id = ?) OR pan = ?
     ORDER BY verified_at DESC, id DESC
     LIMIT 1`,
    [userId || null, userId || null, panNumber]
  )
  const mergedPanData = {
    ...(panDetailRows[0] || {}),
    ...panData
  }

  const cached = await getLatestCreditBureauCheck(userId, panNumber, mobile, { db })
  if (cached) {
    const cachedSummary = (() => {
      try {
        return cached.parsed_summary
          ? (typeof cached.parsed_summary === 'string' ? JSON.parse(cached.parsed_summary) : cached.parsed_summary)
          : {}
      } catch (_error) {
        return {}
      }
    })()

    if (
      cachedSummary?.applicantName
      && isMeaningfulCrifName(cachedSummary.applicantName)
      && !isMeaningfulCrifName(cached.applicant_name)
      && cached.id
    ) {
      try {
        await db.execute(
          `UPDATE credit_bureau_checks
           SET applicant_name = ?
           WHERE id = ?
             AND (applicant_name IS NULL OR TRIM(applicant_name) = '')`,
          [normalizeCrifName(cachedSummary.applicantName), cached.id]
        )
      } catch (_error) {
        // Best-effort cache repair only. The login flow should continue even if this update fails.
      }
    }

    if (Number.isFinite(Number(cached.credit_score))) {
      await saveEligibilityCheck({
        userId,
        aadhaar,
        panNumber,
        creditScore: Number(cached.credit_score)
      }, db)
    }

    return buildCrifClientResult({
      creditScore: Number.isFinite(Number(cached.credit_score)) ? Number(cached.credit_score) : null,
      notScoredReason: cachedSummary?.notScoredReason || null,
      notScoredCode: cachedSummary?.notScoredCode || null,
      bureauStatus: cached.bureau_status || null,
      inquiryRefNo: cached.inquiry_ref_no || null,
      applicantName: cached.applicant_name || cachedSummary?.applicantName || null,
      providerReferenceId: cached.provider_reference_id || cachedSummary?.providerReferenceId || null,
      tradelineCount: cachedSummary?.tradelineCount || 0,
      inquiryHistoryCount: cachedSummary?.inquiryHistoryCount || 0,
      accountSummary: cachedSummary?.accountSummary || null,
      normalizedTradelines: Array.isArray(cachedSummary?.normalizedTradelines) ? cachedSummary.normalizedTradelines : [],
      maxAutoOrPersonalLoanAmount: cachedSummary?.maxAutoOrPersonalLoanAmount || null,
      hasLargeAutoOrPersonalLoan: Boolean(cachedSummary?.hasLargeAutoOrPersonalLoan),
      activeLoansCount: cachedSummary?.activeLoansCount || 0,
      hasHomeLoan: Boolean(cachedSummary?.hasHomeLoan),
      hasCarLoan: Boolean(cachedSummary?.hasCarLoan),
      hasOtherLoan: Boolean(cachedSummary?.hasOtherLoan),
      detectedLoanTypes: Array.isArray(cachedSummary?.detectedLoanTypes) ? cachedSummary.detectedLoanTypes : [],
      noCurrentOverdue: typeof cachedSummary?.noCurrentOverdue === 'boolean' ? cachedSummary.noCurrentOverdue : null,
      goodRepaymentHistoryRecently: typeof cachedSummary?.goodRepaymentHistoryRecently === 'boolean' ? cachedSummary.goodRepaymentHistoryRecently : null,
      bureauMobiles: Array.isArray(cachedSummary?.bureauMobiles) ? cachedSummary.bureauMobiles : [],
      bureauOccupation: cachedSummary?.bureauOccupation || null,
      requestErrors: cachedSummary?.requestErrors || [],
      reportHtml: cached.report_html || null,
      decodedReportType: cached.decoded_report_type || cachedSummary?.decodedReportType || null
    }, { fromCache: true, httpStatus: null }, parseNumberLike)
  }

  const { inquiryRefNo, payload } = buildCrifRequestPayload({ panNumber, mobile, panData: mergedPanData })
  const response = await fetchImpl(crifConfig.apiUrl, {
    method: 'POST',
    headers: {
      'CUSTOMER-ID': crifConfig.customerId,
      'PRODUCT-TYPE': crifConfig.productType,
      'PRODUCT-VER': crifConfig.productVer,
      'Content-Type': 'application/json',
      password: crifConfig.password,
      userId: crifConfig.userId
    },
    body: JSON.stringify(payload)
  })

  const rawText = await response.text()
  let responseJson = {}
  try {
    responseJson = rawText ? JSON.parse(rawText) : {}
  } catch (_error) {
    responseJson = { raw: rawText }
  }

  const summary = parseCrifResponseSummary(responseJson, rawText, inquiryRefNo, {
    detectAndDecodeEmbeddedReport,
    findFirstNumericByKey,
    normalizeMobileForComparison,
    parseNumberLike
  })
  const summaryForStorage = buildCrifSummaryForStorage(summary, parseNumberLike)
  const sanitizedResponsePayload = sanitizeCrifResponsePayloadForStorage(responseJson, rawText)
  const insertResult = await db.execute(
    `INSERT INTO credit_bureau_checks
     (user_id, mobile_number, pan_number, provider_name, inquiry_ref_no, provider_reference_id, bureau_status, credit_score, applicant_name, report_generated_at, request_payload, parsed_summary, response_payload, report_html, decoded_report_type, decoded_report_content)
     VALUES (?, ?, ?, 'CRIF_HIGH_MARK', ?, ?, ?, ?, ?, NOW(), ?, ?, ?, ?, ?, ?)`,
    [
      userId || null,
      mobile || null,
      panNumber,
      inquiryRefNo,
      summary.providerReferenceId,
      summary.bureauStatus || `${response.status}`,
      summary.creditScore,
      summary.applicantName,
      JSON.stringify(payload),
      JSON.stringify(summaryForStorage),
      sanitizedResponsePayload,
      null,
      summary.decodedReportType === 'pdf' ? summary.decodedReportType : null,
      summary.decodedReportType === 'pdf' ? summary.decodedReportContent : null
    ]
  )

  const insertedCheckId = Number(insertResult?.insertId || 0)
  const reportHtmlContent = summary.reportHtml
    || (summary.decodedReportType === 'html' && Buffer.isBuffer(summary.decodedReportContent)
      ? summary.decodedReportContent.toString('utf8')
      : null)
  if (insertedCheckId > 0 && reportHtmlContent) {
    await db.execute(
      `INSERT INTO credit_bureau_reports
       (credit_bureau_check_id, pan_number, applicant_name, applicant_address, report_type, report_content)
       VALUES (?, ?, ?, ?, 'html', ?)`,
      [
        insertedCheckId,
        panNumber,
        summary.applicantName || null,
        JSON.stringify(extractApplicantAddressFromCrifPayload(payload)),
        reportHtmlContent
      ]
    )
  }

  if (Number.isFinite(summary.creditScore)) {
    await saveEligibilityCheck({ userId, aadhaar, panNumber, creditScore: summary.creditScore }, db)
  }

  return buildCrifClientResult(summary, { fromCache: false, httpStatus: response.status }, parseNumberLike)
}

module.exports = {
  extractRecentDpdSignals,
  normalizeTradeline,
  extractCrifApplicantName,
  extractCrifApplicantNameFromSegment,
  extractApplicantAddressFromCrifPayload,
  parseCrifResponseSummary,
  buildCrifSummaryForStorage,
  buildCrifClientResult,
  fetchAndStoreCrifCreditReport
}
