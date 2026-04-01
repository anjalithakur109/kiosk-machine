/**
 * Underwriting signal helpers used by the eligibility route.
 *
 * Purpose:
 * - infer a likely monthly salary from CAMS transactions
 * - expose a small set of CRIF-derived underwriting fields
 * - keep salary heuristics out of `server.js` so the route stays readable
 *
 * Design notes:
 * - this module is intentionally dependency-light
 * - DB access is injected from the caller to avoid tight coupling
 * - return values are normalized for direct use in `buildFinncubeUnderwritingSnapshot`
 */

function normalizeDecimal(value) {
  if (value === null || typeof value === 'undefined' || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function parseFlexibleTimestamp(value) {
  if (!value) return null
  const raw = String(value).trim()
  if (!raw) return null

  const direct = new Date(raw)
  if (!Number.isNaN(direct.getTime())) return direct

  const compactMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (compactMatch) {
    const parsed = new Date(`${compactMatch[1]}-${compactMatch[2]}-${compactMatch[3]}T00:00:00Z`)
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }

  const slashMatch = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/)
  if (slashMatch) {
    const parsed = new Date(`${slashMatch[3]}-${slashMatch[2]}-${slashMatch[1]}T00:00:00Z`)
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }

  return null
}

function getUtcMonthKey(date) {
  if (!date || Number.isNaN(date.getTime())) return null
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  return `${date.getUTCFullYear()}-${month}`
}

function normalizeSalarySourceText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\b(neft|imps|rtgs|upi|ach|ecs|nach|by|from|to|via|ref|txn|transfer|credit|sal|salary|payroll|sbin|hdfc|icic|axis|kotak|union|pnb|indusind|bank)\b/g, ' ')
    .replace(/\b\d{4,}\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function looksLikeCompanySource(text = '') {
  const normalized = normalizeSalarySourceText(text)
  if (!normalized) return false
  const companyTerms = [
    'pvt ltd', 'private limited', 'limited', 'ltd', 'llp', 'technologies', 'technology',
    'solutions', 'services', 'industries', 'enterprise', 'enterprises', 'software',
    'systems', 'consulting', 'consultants', 'corp', 'corporation', 'company', 'co',
    'labs', 'ventures', 'logistics', 'finance', 'fintech', 'media', 'network',
    'group', 'infra', 'developers', 'motors', 'motors', 'manufacturing',
    'holdings', 'international', 'retail', 'telecom', 'foods', 'hospital',
    'healthcare', 'engineering', 'innovision'
  ]
  return companyTerms.some((term) => normalized.includes(term))
}

function hasExplicitSalaryKeyword(text = '') {
  const normalized = String(text || '').toLowerCase()
  return ['salary', 'salary credit', 'payroll', 'sal credit', 'wages', 'stipend'].some((term) => normalized.includes(term))
}

function isLikelyNonSalaryCredit(text = '') {
  const normalized = String(text || '').toLowerCase()
  const nonSalaryTerms = [
    'cash', 'atm', 'interest', 'refund', 'reversal', 'chargeback', 'wallet',
    'self', 'own account', 'sweep', 'fd', 'maturity', 'rent', 'upi', 'imps', 'rtgs'
  ]
  return nonSalaryTerms.some((term) => normalized.includes(term))
}

function amountVarianceRatio(values = []) {
  if (!Array.isArray(values) || !values.length) return Number.POSITIVE_INFINITY
  const min = Math.min(...values)
  const max = Math.max(...values)
  if (!(min > 0)) return Number.POSITIVE_INFINITY
  return (max - min) / min
}

/**
 * Inspect recent AA/CAMS credits and estimate a salary when we find a stable
 * employer-like incoming pattern across at least 3 recent months within a
 * rolling 6-month lookback.
 */
function buildSalaryInferenceFromTransactions(transactions = [], fallbackProfile = null) {
  const now = new Date()
  const lookbackStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1, 0, 0, 0))
  const normalizedTransactions = transactions
    .map((txn) => {
      const amount = normalizeDecimal(txn.amount)
      const transactionDate = parseFlexibleTimestamp(txn.transactionTimestamp)
      const narration = String(txn.narration || '').trim()
      const counterParty = String(txn.counterParty || '').trim()
      const classification = String(txn.classification || '').trim()
      const purpose = String(txn.purpose || '').trim()
      const txnType = String(txn.txnType || '').trim().toUpperCase()
      const combinedText = [narration, counterParty, classification, purpose].join(' ').toLowerCase()
      return {
        amount,
        transactionDate,
        transactionTimestamp: txn.transactionTimestamp || null,
        narration,
        counterParty,
        classification,
        purpose,
        txnType,
        combinedText
      }
    })
    .filter((txn) => txn.amount != null && txn.amount > 0 && txn.transactionDate && txn.transactionDate >= lookbackStart)
    .filter((txn) => txn.txnType === 'CREDIT' || String(txn.purpose || '').trim().toUpperCase() === 'INCOME')

  const likelySalaryTransactions = normalizedTransactions.filter((txn) => {
    const hasSalaryKeyword = hasExplicitSalaryKeyword(txn.combinedText)
    const hasCompanyLikeSource = looksLikeCompanySource(`${txn.counterParty} ${txn.narration}`)
    const hasRegularIncomeKeyword = txn.combinedText.includes('income') || txn.combinedText.includes('wages') || txn.combinedText.includes('stipend')
    if (isLikelyNonSalaryCredit(`${txn.counterParty} ${txn.narration} ${txn.classification}`)) return false
    if (hasRegularIncomeKeyword && !txn.combinedText.includes('interest')) return true
    return hasSalaryKeyword || hasCompanyLikeSource
  })

  const groupedBySource = new Map()
  for (const txn of likelySalaryTransactions) {
    const sourceKey = normalizeSalarySourceText(txn.counterParty || txn.narration || txn.classification || txn.purpose || '')
    if (!sourceKey) continue
    const current = groupedBySource.get(sourceKey) || []
    current.push(txn)
    groupedBySource.set(sourceKey, current)
  }

  let bestGroup = null
  for (const [sourceKey, items] of groupedBySource.entries()) {
    const months = new Set(items.map((item) => getUtcMonthKey(item.transactionDate)).filter(Boolean))
    const amounts = items.map((item) => item.amount).filter((value) => value != null)
    const consistentAmounts = amountVarianceRatio(amounts) <= 0.35
    const nearlySameAmounts = amountVarianceRatio(amounts) <= 0.05
    const hasThreeMonths = months.size >= 3
    const hasSalaryKeyword = items.some((item) => hasExplicitSalaryKeyword(item.combinedText))
    const hasCompanyLikeSource = looksLikeCompanySource(sourceKey)
    const hasStableMonthlyCredits = hasThreeMonths && nearlySameAmounts && !items.some((item) => isLikelyNonSalaryCredit(item.combinedText))
    if (!hasThreeMonths) continue
    if (!consistentAmounts && !hasSalaryKeyword && !hasStableMonthlyCredits) continue

    const candidate = {
      sourceKey,
      items,
      monthsCount: months.size,
      hasSalaryKeyword,
      hasCompanyLikeSource,
      hasStableMonthlyCredits,
      averageAmount: Number((amounts.reduce((sum, value) => sum + value, 0) / amounts.length).toFixed(2))
    }

    if (!bestGroup) {
      bestGroup = candidate
      continue
    }

    const bestScore = (bestGroup.hasSalaryKeyword ? 5 : 0) + (bestGroup.hasCompanyLikeSource ? 3 : 0) + (bestGroup.hasStableMonthlyCredits ? 2 : 0) + bestGroup.monthsCount
    const candidateScore = (candidate.hasSalaryKeyword ? 5 : 0) + (candidate.hasCompanyLikeSource ? 3 : 0) + (candidate.hasStableMonthlyCredits ? 2 : 0) + candidate.monthsCount
    if (candidateScore > bestScore || (candidateScore === bestScore && candidate.averageAmount > bestGroup.averageAmount)) {
      bestGroup = candidate
    }
  }

  if (bestGroup) {
    const latest = [...bestGroup.items].sort((a, b) => b.transactionDate.getTime() - a.transactionDate.getTime())[0] || null
    const detectionMode = bestGroup.hasSalaryKeyword
      ? 'AA_3M_SALARY_KEYWORD'
      : bestGroup.hasCompanyLikeSource
        ? 'AA_3M_COMPANY_PATTERN'
        : 'AA_3M_STABLE_CREDIT_PATTERN'
    const confidence = bestGroup.hasSalaryKeyword
      ? 'HIGH'
      : bestGroup.hasCompanyLikeSource || bestGroup.hasStableMonthlyCredits
        ? 'MEDIUM'
        : 'LOW'
    return {
      monthlySalary: bestGroup.averageAmount,
      totalSalary: bestGroup.averageAmount,
      salarySource: 'ACCOUNT_AGGREGATOR',
      salaryDetectionMode: detectionMode,
      salaryCreditCountLast3Months: bestGroup.items.length,
      matchedMonthCount: bestGroup.monthsCount,
      inferredEmployerName: bestGroup.sourceKey || null,
      latestSalaryAmount: latest?.amount || null,
      latestSalaryDate: latest?.transactionTimestamp || null,
      latestSalaryNarration: latest?.narration || latest?.counterParty || null,
      confidence
    }
  }

  const recentProbableSalary = likelySalaryTransactions
    .filter((txn) => looksLikeCompanySource(`${txn.counterParty} ${txn.narration}`))
    .sort((a, b) => b.transactionDate.getTime() - a.transactionDate.getTime())[0] || null

  if (recentProbableSalary) {
    const employerName = normalizeSalarySourceText(
      recentProbableSalary.counterParty || recentProbableSalary.narration || recentProbableSalary.classification || recentProbableSalary.purpose || ''
    ) || null
    return {
      monthlySalary: recentProbableSalary.amount,
      totalSalary: recentProbableSalary.amount,
      salarySource: 'ACCOUNT_AGGREGATOR',
      salaryDetectionMode: 'AA_RECENT_COMPANY_CREDIT',
      salaryCreditCountLast3Months: 1,
      matchedMonthCount: 1,
      inferredEmployerName: employerName,
      latestSalaryAmount: recentProbableSalary.amount,
      latestSalaryDate: recentProbableSalary.transactionTimestamp || null,
      latestSalaryNarration: recentProbableSalary.narration || recentProbableSalary.counterParty || null,
      confidence: 'LOW'
    }
  }

  if (fallbackProfile?.salary_amount != null) {
    return {
      monthlySalary: Number(fallbackProfile.salary_amount),
      totalSalary: Number(fallbackProfile.salary_amount),
      salarySource: 'ACCOUNT_AGGREGATOR',
      salaryDetectionMode: 'AA_PROFILE_FALLBACK',
      salaryCreditCountLast3Months: Number(fallbackProfile.salary_credit_count || 0),
      matchedMonthCount: null,
      inferredEmployerName: null,
      latestSalaryAmount: fallbackProfile.latest_salary_amount == null ? null : Number(fallbackProfile.latest_salary_amount),
      latestSalaryDate: fallbackProfile.latest_salary_date || null,
      latestSalaryNarration: fallbackProfile.latest_salary_narration || null,
      confidence: 'LOW'
    }
  }

  return {
    monthlySalary: null,
    totalSalary: null,
    salarySource: null,
    salaryDetectionMode: null,
    salaryCreditCountLast3Months: 0,
    matchedMonthCount: 0,
    inferredEmployerName: null,
    latestSalaryAmount: null,
    latestSalaryDate: null,
    latestSalaryNarration: null,
    confidence: 'LOW'
  }
}

/**
 * Read the most recent CAMS batch for a user and derive reusable salary inputs
 * for the rule engine. The caller provides DB/profile dependencies.
 */
async function getRecentCamsSalarySignal({
  mobileNumber,
  panNumber,
  latestCamsProfile = null,
  queryWebhookDb,
  getLatestCamsSalaryProfile
} = {}) {
  const profile = latestCamsProfile || await getLatestCamsSalaryProfile({ mobileNumber, panNumber })
  const batchId = Number(profile?.batch_id || 0)
  if (!batchId) {
    return buildSalaryInferenceFromTransactions([], profile)
  }

  try {
    const rows = await queryWebhookDb(
      `SELECT t.transaction_timestamp, t.txn_type, t.amount, t.classification, t.counter_party, t.narration, t.purpose
       FROM cams_processed_transactions t
       INNER JOIN cams_processed_accounts a ON a.id = t.account_id
       WHERE a.batch_id = ?
       ORDER BY t.transaction_timestamp DESC, t.id DESC
       LIMIT 1000`,
      [batchId]
    )

    return buildSalaryInferenceFromTransactions((rows || []).map((row) => ({
      transactionTimestamp: row.transaction_timestamp || null,
      txnType: row.txn_type || null,
      amount: row.amount,
      classification: row.classification || null,
      counterParty: row.counter_party || null,
      narration: row.narration || null,
      purpose: row.purpose || null
    })), profile)
  } catch (error) {
    console.error('CAMS Salary Signal Lookup Error:', error.message)
    return buildSalaryInferenceFromTransactions([], profile)
  }
}

/**
 * Map currently-available CRIF fields into the underwriting snapshot.
 * This is intentionally conservative until deeper tradeline extraction is added.
 */
function deriveCrifUnderwritingSignals(creditReport = {}) {
  const activeLoansCount = Number.isFinite(Number(creditReport?.activeLoansCount))
    ? Number(creditReport.activeLoansCount)
    : 0
  const totalBorrowingLast24Months = Number.isFinite(Number(creditReport?.maxAutoOrPersonalLoanAmount))
    && Number(creditReport.maxAutoOrPersonalLoanAmount) > 0
    ? Number(creditReport.maxAutoOrPersonalLoanAmount)
    : null
  const recentPersonalLoanAmountLast3Months = Number.isFinite(Number(creditReport?.maxAutoOrPersonalLoanAmount))
    && Number(creditReport.maxAutoOrPersonalLoanAmount) > 0
    ? Number(creditReport.maxAutoOrPersonalLoanAmount)
    : null
  const hasBureauLoanSignal = Boolean(
    creditReport?.hasHomeLoan
    || creditReport?.hasCarLoan
    || creditReport?.hasOtherLoan
    || activeLoansCount > 0
    || totalBorrowingLast24Months !== null
  )

  return {
    cibilScore: creditReport?.creditScore ?? null,
    overdueAmountLast6Months: creditReport?.noCurrentOverdue === false ? 1 : null,
    estimatedSalaryFromBureau: null,
    totalBorrowingLast24Months,
    recentPersonalLoanAmountLast3Months,
    activeLoansCount,
    hasHomeLoan: Boolean(creditReport?.hasHomeLoan),
    hasCarLoan: Boolean(creditReport?.hasCarLoan),
    hasOtherLoan: Boolean(creditReport?.hasOtherLoan),
    detectedLoanTypes: Array.isArray(creditReport?.detectedLoanTypes) ? creditReport.detectedLoanTypes : [],
    hasBureauLoanSignal,
    maxDpdLast3Months: creditReport?.goodRepaymentHistoryRecently === true ? 0 : null
  }
}

module.exports = {
  buildSalaryInferenceFromTransactions,
  getRecentCamsSalarySignal,
  deriveCrifUnderwritingSignals
}
