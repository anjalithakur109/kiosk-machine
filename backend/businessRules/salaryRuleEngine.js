const MIN_SALARY_CREDIT_AMOUNT = 10000

function normalizeDecimal(value) {
  if (value === null || typeof value === 'undefined' || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function parseFlexibleTimestamp(value) {
  if (!value) return null
  const raw = String(value).trim()
  if (!raw) return null

  // Space-separated "YYYY-MM-DD HH:MM:SS" has no timezone — V8 parses as local time,
  // but getUtcMonthKey uses UTC. Force UTC so month grouping is consistent.
  const spaceDatetimeMatch = raw.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/)
  if (spaceDatetimeMatch) {
    const parsed = new Date(`${spaceDatetimeMatch[1]}T${spaceDatetimeMatch[2]}Z`)
    if (!Number.isNaN(parsed.getTime())) return parsed
  }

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

function monthKeyToIndex(monthKey) {
  if (!monthKey || !/^\d{4}-\d{2}$/.test(String(monthKey))) return null
  const [year, month] = String(monthKey).split('-').map(Number)
  if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) return null
  return (year * 12) + (month - 1)
}

// Salary must be recent to count as current income. Without this, a stable window
// from many months ago (e.g. a job the applicant has since left) could be selected
// over a recent gap with no salary credits at all, wrongly signalling active income.
const MAX_SALARY_LOOKBACK_MONTHS = 5

function isWithinSalaryLookbackWindow(transactionDate, referenceDate = new Date()) {
  const txnMonthIndex = monthKeyToIndex(getUtcMonthKey(transactionDate))
  const currentMonthIndex = monthKeyToIndex(getUtcMonthKey(referenceDate))
  if (txnMonthIndex === null || currentMonthIndex === null) return false
  const monthsAgo = currentMonthIndex - txnMonthIndex
  return monthsAgo >= 0 && monthsAgo < MAX_SALARY_LOOKBACK_MONTHS
}

function monthIndexToKey(monthIndex) {
  if (!Number.isFinite(monthIndex)) return null
  const year = Math.floor(monthIndex / 12)
  const month = String((monthIndex % 12) + 1).padStart(2, '0')
  return `${year}-${month}`
}

// The user-hint salary path aggregates raw AA credits itself, so it needs the same
// month-based view the stable-window analysis uses: one total per calendar month
// across the lookback, including months where no employer credit landed at all.
// A missing month is real income evidence, not an absence of data.
function buildMonthlySalaryBreakdown(credits = [], referenceDate = new Date()) {
  const currentMonthIndex = monthKeyToIndex(getUtcMonthKey(referenceDate))
  if (currentMonthIndex === null) return []

  const totalsByMonth = new Map()
  for (const credit of Array.isArray(credits) ? credits : []) {
    const date = credit?.transactionDate instanceof Date
      ? credit.transactionDate
      : parseFlexibleTimestamp(credit?.transactionDate)
    if (!date || !isWithinSalaryLookbackWindow(date, referenceDate)) continue
    const amount = Number(credit?.amount)
    if (!Number.isFinite(amount) || amount <= 0) continue
    const monthKey = getUtcMonthKey(date)
    if (!monthKey) continue
    totalsByMonth.set(monthKey, (totalsByMonth.get(monthKey) || 0) + amount)
  }

  const breakdown = []
  for (let monthsAgo = 0; monthsAgo < MAX_SALARY_LOOKBACK_MONTHS; monthsAgo += 1) {
    const monthKey = monthIndexToKey(currentMonthIndex - monthsAgo)
    const total = totalsByMonth.get(monthKey) || 0
    breakdown.push({
      month: monthKey,
      total: Number(total.toFixed(2)),
      hasCredit: total > 0
    })
  }
  return breakdown
}

// Median rather than mean: one unusually good or bad month cannot carry the figure,
// which matters most for variable gig income.
function medianMonthlySalary(breakdown = []) {
  const totals = (Array.isArray(breakdown) ? breakdown : [])
    .map((item) => Number(item?.total))
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b)
  if (!totals.length) return null
  const middle = Math.floor(totals.length / 2)
  const median = totals.length % 2 === 0
    ? (totals[middle - 1] + totals[middle]) / 2
    : totals[middle]
  return Number(median.toFixed(2))
}

function sortTransactionsByDateDesc(transactions = []) {
  return [...transactions].sort((a, b) => b.transactionDate.getTime() - a.transactionDate.getTime())
}

function buildRepresentativeMonthlyCredits(items = []) {
  const monthlyMap = new Map()
  for (const item of sortTransactionsByDateDesc(items)) {
    const monthKey = getUtcMonthKey(item.transactionDate)
    if (!monthKey || monthlyMap.has(monthKey)) continue
    monthlyMap.set(monthKey, item)
  }
  return [...monthlyMap.entries()]
    .map(([monthKey, txn]) => ({ monthKey, txn, monthIndex: monthKeyToIndex(monthKey) }))
    .filter((entry) => entry.monthIndex !== null)
    .sort((a, b) => a.monthIndex - b.monthIndex)
}

function findStableConsecutiveMonthlyWindow(items = [], windowMonths = 3, maxVarianceRatio = 0.2) {
  const monthlyCredits = buildRepresentativeMonthlyCredits(items)
  if (monthlyCredits.length < windowMonths) return null

  let bestWindow = null
  for (let startIndex = 0; startIndex <= monthlyCredits.length - windowMonths; startIndex += 1) {
    const windowItems = monthlyCredits.slice(startIndex, startIndex + windowMonths)
    if (windowItems.length < windowMonths) continue

    let isConsecutive = true
    for (let idx = 1; idx < windowItems.length; idx += 1) {
      if ((windowItems[idx].monthIndex - windowItems[idx - 1].monthIndex) !== 1) {
        isConsecutive = false
        break
      }
    }
    if (!isConsecutive) continue

    const amounts = windowItems
      .map((entry) => entry.txn?.amount)
      .filter((value) => value != null)
    if (amounts.length < windowMonths) continue

    const medianAmount = median(amounts)
    const amountSpread = amountVarianceRatio(amounts)
    const withinMedianBandCount = medianAmount && medianAmount > 0
      ? amounts.filter((value) => Math.abs(value - medianAmount) / medianAmount <= maxVarianceRatio).length
      : 0
    const hasSinglePartialMonth = windowMonths >= 5 && withinMedianBandCount >= windowMonths - 1
    if (amountSpread > maxVarianceRatio && !hasSinglePartialMonth) continue

    const stableAmount = hasSinglePartialMonth
      ? medianAmount
      : Number((amounts.reduce((sum, value) => sum + value, 0) / amounts.length).toFixed(2))

    const candidate = {
      entries: windowItems,
      monthsCount: windowItems.length,
      windowMonths,
      averageAmount: stableAmount,
      latestMonthIndex: windowItems[windowItems.length - 1].monthIndex
    }

    if (!bestWindow) {
      bestWindow = candidate
      continue
    }

    if (
      candidate.latestMonthIndex > bestWindow.latestMonthIndex
      || (
        candidate.latestMonthIndex === bestWindow.latestMonthIndex
        && candidate.averageAmount > bestWindow.averageAmount
      )
    ) {
      bestWindow = candidate
    }
  }

  return bestWindow
}

function findBestStableMonthlyWindow(items = [], preferredWindowMonths = [3, 5], maxVarianceRatio = 0.2) {
  const monthsToTry = Array.isArray(preferredWindowMonths) && preferredWindowMonths.length
    ? preferredWindowMonths
    : [3, 5]

  let bestWindow = null
  for (const windowMonths of monthsToTry) {
    const stableWindow = findStableConsecutiveMonthlyWindow(items, Number(windowMonths) || 0, maxVarianceRatio)
    if (!stableWindow) continue
    const candidate = {
      ...stableWindow,
      windowMonths: Number(windowMonths) || stableWindow.windowMonths || stableWindow.monthsCount
    }

    if (!bestWindow) {
      bestWindow = candidate
      continue
    }

    if (
      candidate.windowMonths > bestWindow.windowMonths
      || (
        candidate.windowMonths === bestWindow.windowMonths
        && (
          candidate.latestMonthIndex > bestWindow.latestMonthIndex
          || (
            candidate.latestMonthIndex === bestWindow.latestMonthIndex
            && candidate.averageAmount > bestWindow.averageAmount
          )
        )
      )
    ) {
      bestWindow = candidate
    }
  }

  return bestWindow
}

function normalizeSalarySourceText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\b(imps|rtgs|upi|ach|ecs|nach|by|from|to|via|ref|txn|transfer|credit|sal|salary|payroll|sbin|hdfc|icic|axis|kotak|union|pnb|indusind|bank)\b/g, ' ')
    .replace(/\b\d{4,}\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// Curated from recurring labels observed in processed AA/CAMS transactions.
// NOTE: normalizeSalarySourceText strips the word "salary", so patterns must NOT
// include "salary" as a prefix — they are matched against the normalized text.
const KNOWN_SALARY_EMPLOYER_PATTERNS = [
  'naman finlease',
  'naman finl',
  'brandloom consulting',
  'aint sterling software',
  'sterling software',
  'works llp',
  'fintech cloud',
  'dreampurse technologies',
  'idfbn fintech',
  'digitos sal',
  'adda'
]

function getKnownSalaryEmployerSourceKey(text = '') {
  const normalized = normalizeSalarySourceText(text)
  if (!normalized) return null
  return KNOWN_SALARY_EMPLOYER_PATTERNS.find((pattern) => normalized.includes(pattern)) || null
}

function looksLikeCompanySource(text = '') {
  const normalized = normalizeSalarySourceText(text)
  if (!normalized) return false
  if (getKnownSalaryEmployerSourceKey(text)) return true
  const companyTerms = [
    'pvt ltd', 'private limited', 'limited', 'ltd', 'llp', 'technologies', 'technology',
    'solutions', 'services', 'industries', 'enterprise', 'enterprises', 'software',
    'systems', 'consulting', 'consultants', 'corp', 'corporation', 'company', 'co',
    'labs', 'ventures', 'logistics', 'finance', 'financial', 'fintech', 'finlease',
    'lending', 'loan', 'nbfc', 'microfinance', 'capital', 'banking', 'payments',
    'media', 'network', 'group', 'infra', 'developers', 'motors', 'manufacturing',
    'holdings', 'international', 'retail', 'telecom', 'foods', 'hospital',
    'healthcare', 'engineering', 'innovision'
  ]
  return companyTerms.some((term) => normalized.includes(term))
}

function hasExplicitSalaryKeyword(text = '') {
  const normalized = String(text || '').toLowerCase()
  return ['salary', 'salary credit', 'payroll', 'sal credit', 'wages', 'stipend'].some((term) => normalized.includes(term))
}

// A stable recurring monthly credit is treated as salary even when its source name
// matches neither the declared employer nor a company suffix (see the recurring
// fallback in analyzeAaSalaryTransactions). At least this many stable monthly
// credits from the same source are required, to keep the fallback conservative.
const MIN_RECURRING_SALARY_MONTHS = 3

// When the user has declared a salary bracket, we relax the minimum recurring
// months requirement because the bracket already provides corroboration signal.
const MIN_RECURRING_SALARY_MONTHS_BRACKET = 2

// Higher variance tolerance for bracket-guided salary search. Salary components
// (base + variable) can fluctuate more than a pure fixed salary.
const BRACKET_GUIDED_MAX_VARIANCE_RATIO = 0.35

// Rail-agnostic non-salary filter. Salary is routinely paid over IMPS/UPI/NEFT and
// the AA narration almost always embeds the rail (e.g. "IMPS/P2A/.../EMPLOYER/..."),
// so the rail alone is NOT evidence of non-salary — an earlier version of this
// filter excluded on \bupi\b/\bimps\b and wrongly rejected salary paid over those
// rails even when the narration had an explicit "SALARY" keyword.
function isDefinitelyNonSalaryCredit(text = '') {
  const normalized = String(text || '').toLowerCase()
  const nonSalaryPatterns = [
    /\bcash\b/,
    /\batm\b/,
    /\binterest\b/,
    /\brefund\b/,
    /\breversal\b/,
    /\bchargeback\b/,
    /\bwallet\b/,
    /\bself\b/,
    /\bown account\b/,
    /\bsweep\b/,
    /\bfd\b/,
    /\bmaturity\b/,
    /\brent\b/
  ]
  return nonSalaryPatterns.some((pattern) => pattern.test(normalized))
}

function amountVarianceRatio(values = []) {
  if (!Array.isArray(values) || !values.length) return Number.POSITIVE_INFINITY
  const min = Math.min(...values)
  const max = Math.max(...values)
  if (!(min > 0)) return Number.POSITIVE_INFINITY
  return (max - min) / min
}

function median(values = []) {
  const numbers = values
    .map((value) => normalizeDecimal(value))
    .filter((value) => value != null)
    .sort((a, b) => a - b)

  if (!numbers.length) return null

  const mid = Math.floor(numbers.length / 2)
  if (numbers.length % 2 === 1) {
    return numbers[mid]
  }

  return Number(((numbers[mid - 1] + numbers[mid]) / 2).toFixed(2))
}

function getSourceLabel(txn = {}) {
  return String(txn.counterParty || txn.narration || txn.classification || txn.purpose || '').trim()
}

function buildExplicitSalaryFallback(transactions = []) {
  const explicitSalaryCredits = transactions
    .filter((txn) => {
      const amount = normalizeDecimal(txn.amount)
      const transactionDate = parseFlexibleTimestamp(txn.transactionTimestamp)
      const narration = String(txn.narration || '').trim()
      const counterParty = String(txn.counterParty || '').trim()
      const classification = String(txn.classification || '').trim()
      const purpose = String(txn.purpose || '').trim()
      const combinedText = [narration, counterParty, classification, purpose].join(' ').toLowerCase()
      return String(txn.txnType || '').trim().toUpperCase() === 'CREDIT'
        && amount != null
        && amount >= MIN_SALARY_CREDIT_AMOUNT
        && transactionDate
        && !isDefinitelyNonSalaryCredit([counterParty, narration, classification, purpose].join(' '))
        && hasExplicitSalaryKeyword(combinedText)
    })
    .sort((a, b) => parseFlexibleTimestamp(b.transactionTimestamp).getTime() - parseFlexibleTimestamp(a.transactionTimestamp).getTime())

  if (explicitSalaryCredits.length < 3) return null

  const latestThree = explicitSalaryCredits.slice(0, 3)
  const latest = latestThree[0] || null
  const monthlySalary = median(latestThree.map((txn) => txn.amount))
  if (monthlySalary == null) return null

  const fallbackCreditDays = latestThree
    .map((txn) => {
      const d = parseFlexibleTimestamp(txn.transactionTimestamp)
      return d ? d.getUTCDate() : null
    })
    .filter((d) => d != null && d >= 1 && d <= 31)
  const meanSalaryCreditDayOfMonth = fallbackCreditDays.length > 0
    ? Math.min(27, Math.round(fallbackCreditDays.reduce((a, b) => a + b, 0) / fallbackCreditDays.length)) + 1
    : null

  return {
    monthlySalary,
    totalSalary: monthlySalary,
    salarySource: 'ACCOUNT_AGGREGATOR',
    salaryDetectionMode: 'AA_3M_SALARY_KEYWORD_FALLBACK',
    salaryCreditCountLast3Months: explicitSalaryCredits.length,
    salaryCreditCountLastWindowMonths: explicitSalaryCredits.length,
    salaryWindowMonths: 3,
    matchedMonthCount: latestThree.length,
    inferredEmployerName: normalizeSalarySourceText(latest?.counterParty || latest?.narration || latest?.classification || latest?.purpose || '') || null,
    latestSalaryAmount: latest?.amount || null,
    latestSalaryDate: latest?.transactionTimestamp || null,
    latestSalaryNarration: latest?.narration || latest?.counterParty || null,
    meanSalaryCreditDayOfMonth,
    confidence: 'LOW'
  }
}

function buildSalaryEvidence(transactions = []) {
  const seenTransactionKeys = new Set()
  const candidateTransactions = transactions
    .map((txn) => {
      const amount = normalizeDecimal(txn.amount)
      const transactionDate = parseFlexibleTimestamp(txn.transactionTimestamp)
      const narration = String(txn.narration || '').trim()
      const counterParty = String(txn.counterParty || '').trim()
      const classification = String(txn.classification || '').trim()
      const purpose = String(txn.purpose || '').trim()
      const txnType = String(txn.txnType || '').trim().toUpperCase()
      const combinedText = [narration, counterParty, classification, purpose].join(' ').toLowerCase()
      const sourceLabel = getSourceLabel({ counterParty, narration, classification, purpose })
      return {
        amount,
        transactionDate,
        transactionTimestamp: txn.transactionTimestamp || null,
        narration,
        counterParty,
        classification,
        purpose,
        txnType,
        combinedText,
        sourceLabel
      }
    })
    .filter((txn) => txn.txnType === 'CREDIT')
    .filter((txn) => txn.amount != null && txn.amount > 0 && txn.transactionDate)
    .filter((txn) => isWithinSalaryLookbackWindow(txn.transactionDate))
    .filter((txn) => txn.amount >= MIN_SALARY_CREDIT_AMOUNT)
    .filter((txn) => !isDefinitelyNonSalaryCredit(`${txn.counterParty} ${txn.narration} ${txn.classification}`))
    .filter((txn) => hasExplicitSalaryKeyword(txn.combinedText) || looksLikeCompanySource(txn.sourceLabel))
    .filter((txn) => {
      const key = [
        txn.transactionDate ? txn.transactionDate.getTime() : txn.transactionTimestamp,
        txn.amount,
        String(txn.narration || '').replace(/\s+/g, ' ').trim(),
        String(txn.counterParty || '').replace(/\s+/g, ' ').trim()
      ].join('|').toLowerCase()
      if (seenTransactionKeys.has(key)) return false
      seenTransactionKeys.add(key)
      return true
    })
    .sort((a, b) => b.transactionDate.getTime() - a.transactionDate.getTime())

  if (!candidateTransactions.length) return null

  const latest = candidateTransactions[0]
  return {
    salaryLikeCreditCount: candidateTransactions.length,
    latestSalaryLikeAmount: latest.amount,
    latestSalaryLikeDate: latest.transactionTimestamp,
    latestSalaryLikeNarration: latest.narration || latest.counterParty || null,
    inferredEmployerName: getKnownSalaryEmployerSourceKey(latest.sourceLabel) || normalizeSalarySourceText(latest.sourceLabel) || null
  }
}

const HINT_STOP_WORDS = new Set([
  'pvt', 'ltd', 'limited', 'private', 'public', 'company', 'co', 'the', 'and',
  'of', 'india', 'services', 'service', 'solutions', 'group', 'corp', 'inc'
])

function buildCompanyTokens(companyName = '') {
  return String(companyName || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter((t) => t.length >= 3 && !HINT_STOP_WORDS.has(t))
}

function levenshtein(a, b) {
  const m = a.length
  const n = b.length
  const dp = Array.from({ length: m + 1 }, (_, i) =>
    Array.from({ length: n + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0))
  )
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1])
    }
  }
  return dp[m][n]
}

// Returns true if token has a fuzzy match in text.
// Only compares against words of similar length (±3 chars) to avoid false positives.
// Allowed edit distance: 1 for tokens ≤6 chars, 2 for longer.
function fuzzyTokenMatchInText(token, text) {
  if (text.includes(token)) return true
  if (token.length < 4) return false
  const maxDist = token.length <= 6 ? 1 : 2
  const words = text.split(/\s+/)
  for (const word of words) {
    if (Math.abs(word.length - token.length) > maxDist + 1) continue
    if (levenshtein(token, word) <= maxDist) return true
  }
  return false
}

// The AA/CAMS fetch can return a statement that stops short of "today" (a delayed FIP sync, a
// sandbox connector serving a fixed historical window, etc.) -- anchoring the lookback window to
// the literal wall-clock date then wrongly treats real, still-recurring salary as stale just
// because the statement itself doesn't extend that far. Anchoring to the most recent transaction
// the statement actually contains keeps the "must be recent, not a job the applicant has since
// left" safeguard intact (an account whose own last activity is old still fails it) while judging
// recency against what the fetched data can actually show, not against a date it never reached.
function resolveSalaryReferenceDate(transactions = []) {
  const now = new Date()
  let latest = null
  for (const txn of transactions) {
    const date = parseFlexibleTimestamp(txn?.transactionTimestamp)
    if (date && (!latest || date.getTime() > latest.getTime())) latest = date
  }
  if (!latest || latest.getTime() > now.getTime()) return now
  return latest
}

function analyzeAaSalaryTransactions(transactions = [], options = {}) {
  const {
    preferredWindowMonths = [3, 5],
    maxVarianceRatio = 0.2,
    hintCompanyName = null,
    hintSalaryBracket = null
  } = options

  const referenceDate = resolveSalaryReferenceDate(transactions)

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
      const sourceLabel = getSourceLabel({ counterParty, narration, classification, purpose })
      return {
        amount,
        transactionDate,
        transactionTimestamp: txn.transactionTimestamp || null,
        narration,
        counterParty,
        classification,
        purpose,
        txnType,
        combinedText,
        sourceLabel
      }
    })
    .filter((txn) => txn.txnType === 'CREDIT')
    .filter((txn) => txn.amount != null && txn.amount > 0 && txn.transactionDate)
    .filter((txn) => isWithinSalaryLookbackWindow(txn.transactionDate, referenceDate))

  if (hintCompanyName) {
    const tokens = buildCompanyTokens(hintCompanyName)
    if (tokens.length > 0) {
      const bracketMin = hintSalaryBracket?.min ? Math.floor(hintSalaryBracket.min * 0.75) : MIN_SALARY_CREDIT_AMOUNT
      const bracketMax = hintSalaryBracket?.max ? Math.ceil(hintSalaryBracket.max * 1.35) : null

      const inBracket = (txn, ignoreMax = false) => {
        if (txn.amount < bracketMin) return false
        if (!ignoreMax && bracketMax != null && txn.amount > bracketMax) return false
        return true
      }

      const buildHintResult = (window, mode, confidence) => {
        const items = window.entries.map((entry) => entry.txn)
        const latest = [...items].sort((a, b) => b.transactionDate.getTime() - a.transactionDate.getTime())[0] || null
        const creditDays = items
          .map((t) => t.transactionDate.getUTCDate())
          .filter((d) => Number.isFinite(d) && d >= 1 && d <= 31)
        const meanDay = creditDays.length > 0
          ? Math.min(27, Math.round(creditDays.reduce((a, b) => a + b, 0) / creditDays.length)) + 1
          : null
        return {
          monthlySalary: window.averageAmount,
          totalSalary: window.averageAmount,
          salarySource: 'ACCOUNT_AGGREGATOR',
          salaryDetectionMode: mode,
          salaryCreditCountLast3Months: items.length,
          salaryCreditCountLastWindowMonths: items.length,
          salaryWindowMonths: window.windowMonths || window.monthsCount,
          matchedMonthCount: window.monthsCount,
          inferredEmployerName: hintCompanyName,
          latestSalaryAmount: latest?.amount || null,
          latestSalaryDate: latest?.transactionTimestamp || null,
          latestSalaryNarration: latest?.narration || latest?.counterParty || null,
          meanSalaryCreditDayOfMonth: meanDay,
          confidence
        }
      }

      // Exact token match first
      const exactMatched = normalizedTransactions.filter((txn) => {
        if (!inBracket(txn, true)) return false
        const combined = `${txn.narration} ${txn.counterParty}`.toLowerCase()
        return tokens.some((token) => combined.includes(token))
      })
      const exactWindow = findBestStableMonthlyWindow(exactMatched, preferredWindowMonths, maxVarianceRatio)
      if (exactWindow) {
        return buildHintResult(exactWindow, `AA_HINT_MATCH_${hintSalaryBracket?.label || 'DECLARED'}`, 'HIGH')
      }
      
      // If no stable window but we have a recent exact match, use it as fallback
      const recentExactMatches = exactMatched.filter((txn) => isWithinSalaryLookbackWindow(txn.transactionDate, referenceDate) && monthKeyToIndex(getUtcMonthKey(referenceDate)) - monthKeyToIndex(getUtcMonthKey(txn.transactionDate)) <= 2)
      if (recentExactMatches.length > 0) {
         const latestExact = [...recentExactMatches].sort((a, b) => b.transactionDate.getTime() - a.transactionDate.getTime())[0]
         return {
            monthlySalary: latestExact.amount,
            totalSalary: latestExact.amount,
            salarySource: 'ACCOUNT_AGGREGATOR',
            salaryDetectionMode: `AA_HINT_SINGLE_CREDIT_MATCH_${hintSalaryBracket?.label || 'DECLARED'}`,
            salaryCreditCountLast3Months: 1,
            salaryCreditCountLastWindowMonths: 1,
            salaryWindowMonths: 1,
            matchedMonthCount: 1,
            inferredEmployerName: hintCompanyName,
            latestSalaryAmount: latestExact.amount,
            latestSalaryDate: latestExact.transactionTimestamp,
            latestSalaryNarration: latestExact.narration || latestExact.counterParty || null,
            meanSalaryCreditDayOfMonth: latestExact.transactionDate.getUTCDate(),
            confidence: 'MEDIUM'
         }
      }

      // Fuzzy match fallback — handles typos and truncated narrations
      const fuzzyMatched = normalizedTransactions.filter((txn) => {
        if (!inBracket(txn, true)) return false
        const combined = `${txn.narration} ${txn.counterParty}`.toLowerCase()
        return tokens.some((token) => fuzzyTokenMatchInText(token, combined))
      })
      const fuzzyWindow = findBestStableMonthlyWindow(fuzzyMatched, preferredWindowMonths, maxVarianceRatio)
      if (fuzzyWindow) {
        return buildHintResult(fuzzyWindow, `AA_HINT_FUZZY_MATCH_${hintSalaryBracket?.label || 'DECLARED'}`, 'MEDIUM')
      }
      
      // If no stable window but we have a recent fuzzy match, use it as fallback
      const recentFuzzyMatches = fuzzyMatched.filter((txn) => isWithinSalaryLookbackWindow(txn.transactionDate, referenceDate) && monthKeyToIndex(getUtcMonthKey(referenceDate)) - monthKeyToIndex(getUtcMonthKey(txn.transactionDate)) <= 2)
      if (recentFuzzyMatches.length > 0) {
         const latestFuzzy = [...recentFuzzyMatches].sort((a, b) => b.transactionDate.getTime() - a.transactionDate.getTime())[0]
         return {
            monthlySalary: latestFuzzy.amount,
            totalSalary: latestFuzzy.amount,
            salarySource: 'ACCOUNT_AGGREGATOR',
            salaryDetectionMode: `AA_HINT_SINGLE_CREDIT_FUZZY_${hintSalaryBracket?.label || 'DECLARED'}`,
            salaryCreditCountLast3Months: 1,
            salaryCreditCountLastWindowMonths: 1,
            salaryWindowMonths: 1,
            matchedMonthCount: 1,
            inferredEmployerName: hintCompanyName,
            latestSalaryAmount: latestFuzzy.amount,
            latestSalaryDate: latestFuzzy.transactionTimestamp,
            latestSalaryNarration: latestFuzzy.narration || latestFuzzy.counterParty || null,
            meanSalaryCreditDayOfMonth: latestFuzzy.transactionDate.getUTCDate(),
            confidence: 'LOW'
         }
      }

      // Phase 2.5 — Bracket-guided search. When the company name hint didn't match
      // any transaction (salary paid via payroll intermediary, EOR, etc.), look for
      // ANY stable recurring credit within the declared salary bracket range,
      // regardless of source name. Uses higher variance tolerance (35%) to handle
      // variable salary components.
      const bracketGuided = normalizedTransactions.filter((txn) => {
        if (!inBracket(txn)) return false
        if (isDefinitelyNonSalaryCredit(`${txn.counterParty} ${txn.narration} ${txn.classification}`)) return false
        return true
      })

      // Group by source and find best stable window with relaxed variance
      const bracketSourceGroups = new Map()
      for (const txn of bracketGuided) {
        const sourceKey = normalizeSalarySourceText(txn.sourceLabel)
          || normalizeSalarySourceText(txn.counterParty)
          || normalizeSalarySourceText(txn.narration)
        if (!sourceKey) continue
        const current = bracketSourceGroups.get(sourceKey) || []
        current.push(txn)
        bracketSourceGroups.set(sourceKey, current)
      }

      let bestBracketGroup = null
      for (const [, items] of bracketSourceGroups.entries()) {
        const stableWindow = findBestStableMonthlyWindow(items, preferredWindowMonths, BRACKET_GUIDED_MAX_VARIANCE_RATIO)
        if (!stableWindow || stableWindow.monthsCount < MIN_RECURRING_SALARY_MONTHS_BRACKET) continue
        if (
          !bestBracketGroup
          || stableWindow.monthsCount > bestBracketGroup.monthsCount
          || (stableWindow.monthsCount === bestBracketGroup.monthsCount && stableWindow.averageAmount > bestBracketGroup.averageAmount)
        ) {
          bestBracketGroup = stableWindow
        }
      }

      if (bestBracketGroup) {
        return buildHintResult(bestBracketGroup, `AA_USER_HINT_BRACKET_${hintSalaryBracket?.label || 'DECLARED'}_${bestBracketGroup.monthsCount}M`, 'LOW')
      }
    }
  }

  const candidateTransactions = normalizedTransactions.filter((txn) => {
    if (txn.amount < MIN_SALARY_CREDIT_AMOUNT) return false
    if (isDefinitelyNonSalaryCredit(`${txn.counterParty} ${txn.narration} ${txn.classification}`)) return false
    return hasExplicitSalaryKeyword(txn.combinedText) || looksLikeCompanySource(txn.sourceLabel)
  })

  const groupedBySource = new Map()
  for (const txn of candidateTransactions) {
    const sourceKey = getKnownSalaryEmployerSourceKey(txn.sourceLabel)
      || normalizeSalarySourceText(txn.sourceLabel)
      || normalizeSalarySourceText(txn.counterParty)
      || normalizeSalarySourceText(txn.narration)
      || (hasExplicitSalaryKeyword(txn.combinedText) ? 'salary' : '')
    if (!sourceKey) continue
    const current = groupedBySource.get(sourceKey) || []
    current.push(txn)
    groupedBySource.set(sourceKey, current)
  }

  let bestGroup = null
  for (const [sourceKey, items] of groupedBySource.entries()) {
    const stableWindow = findBestStableMonthlyWindow(items, preferredWindowMonths, maxVarianceRatio)
    if (!stableWindow) continue

    const hasSalaryKeyword = items.some((item) => hasExplicitSalaryKeyword(item.combinedText))
    const hasCompanyLikeSource = looksLikeCompanySource(sourceKey)
    const hasStableMonthlyCredits = true

    const candidate = {
      sourceKey,
      items: stableWindow.entries.map((entry) => entry.txn),
      monthsCount: stableWindow.monthsCount,
      windowMonths: stableWindow.windowMonths || stableWindow.monthsCount,
      averageAmount: stableWindow.averageAmount,
      hasSalaryKeyword,
      hasCompanyLikeSource,
      hasStableMonthlyCredits,
      latestMonthIndex: stableWindow.latestMonthIndex
    }

    if (!bestGroup) {
      bestGroup = candidate
      continue
    }

    const bestScore = (bestGroup.hasSalaryKeyword ? 5 : 0) + (bestGroup.hasCompanyLikeSource ? 3 : 0) + (bestGroup.hasStableMonthlyCredits ? 2 : 0) + bestGroup.monthsCount
    const candidateScore = (candidate.hasSalaryKeyword ? 5 : 0) + (candidate.hasCompanyLikeSource ? 3 : 0) + (candidate.hasStableMonthlyCredits ? 2 : 0) + candidate.monthsCount
    if (
      candidate.windowMonths > bestGroup.windowMonths
      || (
        candidate.windowMonths === bestGroup.windowMonths
        && (
          candidateScore > bestScore
          || (
            candidateScore === bestScore
            && (
              candidate.latestMonthIndex > bestGroup.latestMonthIndex
              || (
                candidate.latestMonthIndex === bestGroup.latestMonthIndex
                && candidate.averageAmount > bestGroup.averageAmount
              )
            )
          )
        )
      )
    ) {
      bestGroup = candidate
    }
  }

  // Phase 3 — declared-income corroboration fallback. When neither the employer-name
  // hint nor keyword/company detection matched, a stable recurring monthly credit is
  // treated as salary ONLY when it corroborates the income level the applicant
  // themselves declared (hintSalaryBracket). This recovers salary routed through a
  // payroll/EOR whose payer name differs from the declared employer (e.g. declared
  // "fusepay", paid by "REMOTETE RATNAKAR" over IMPS) WITHOUT auto-verifying unrelated
  // recurring credits: rent, family support and freelance retainers fall outside the
  // declared salary bracket and are ignored. With no declared bracket nothing is
  // inferred here — a false negative is safe, a false positive is not.
  if (!bestGroup && hintSalaryBracket && hintSalaryBracket.min) {
    const bracketMin = Math.floor(hintSalaryBracket.min * 0.75)
    const bracketMax = hintSalaryBracket.max ? Math.ceil(hintSalaryBracket.max * 1.35) : null
    const inDeclaredBracket = (txn) =>
      txn.amount >= bracketMin && (bracketMax == null || txn.amount <= bracketMax)

    const recurringGroups = new Map()
    for (const txn of normalizedTransactions) {
      if (!inDeclaredBracket(txn)) continue
      if (isDefinitelyNonSalaryCredit(`${txn.counterParty} ${txn.narration} ${txn.classification}`)) continue
      const sourceKey = normalizeSalarySourceText(txn.sourceLabel)
        || normalizeSalarySourceText(txn.counterParty)
        || normalizeSalarySourceText(txn.narration)
      if (!sourceKey) continue
      const current = recurringGroups.get(sourceKey) || []
      current.push(txn)
      recurringGroups.set(sourceKey, current)
    }

    // When user has declared a bracket, relax both the minimum months and variance
    // tolerance to catch salary paid through intermediaries with variable components.
    const minMonths = MIN_RECURRING_SALARY_MONTHS_BRACKET
    const bracketVariance = BRACKET_GUIDED_MAX_VARIANCE_RATIO

    for (const [sourceKey, items] of recurringGroups.entries()) {
      const stableWindow = findBestStableMonthlyWindow(items, preferredWindowMonths, bracketVariance)
      if (!stableWindow || stableWindow.monthsCount < minMonths) continue

      const candidate = {
        sourceKey,
        items: stableWindow.entries.map((entry) => entry.txn),
        monthsCount: stableWindow.monthsCount,
        windowMonths: stableWindow.windowMonths || stableWindow.monthsCount,
        averageAmount: stableWindow.averageAmount,
        hasSalaryKeyword: false,
        hasCompanyLikeSource: false,
        hasStableMonthlyCredits: true,
        latestMonthIndex: stableWindow.latestMonthIndex
      }

      if (
        !bestGroup
        || candidate.windowMonths > bestGroup.windowMonths
        || (candidate.windowMonths === bestGroup.windowMonths && candidate.averageAmount > bestGroup.averageAmount)
      ) {
        bestGroup = candidate
      }
    }
  }

  // Phase 4 — Single-credit fallback. When all structured approaches failed but the
  // user declared a salary bracket, pick the most recent credit in that bracket range
  // from the last 2 months. This gives at least some signal to work with.
  if (!bestGroup && hintSalaryBracket && hintSalaryBracket.min) {
    const bracketMin = Math.floor(hintSalaryBracket.min * 0.75)
    const bracketMax = hintSalaryBracket.max ? Math.ceil(hintSalaryBracket.max * 1.35) : null

    const twoMonthsAgo = new Date(referenceDate)
    twoMonthsAgo.setUTCMonth(twoMonthsAgo.getUTCMonth() - 2)

    const recentBracketCredits = normalizedTransactions
      .filter((txn) => txn.amount >= bracketMin && (bracketMax == null || txn.amount <= bracketMax))
      .filter((txn) => !isDefinitelyNonSalaryCredit(`${txn.counterParty} ${txn.narration} ${txn.classification}`))
      .filter((txn) => txn.transactionDate >= twoMonthsAgo)
      .sort((a, b) => b.transactionDate.getTime() - a.transactionDate.getTime())

    if (recentBracketCredits.length > 0) {
      const latest = recentBracketCredits[0]
      const creditDays = recentBracketCredits
        .slice(0, 3)
        .map((t) => t.transactionDate.getUTCDate())
        .filter((d) => Number.isFinite(d) && d >= 1 && d <= 31)
      const meanDay = creditDays.length > 0
        ? Math.min(27, Math.round(creditDays.reduce((a, b) => a + b, 0) / creditDays.length)) + 1
        : null

      bestGroup = {
        sourceKey: normalizeSalarySourceText(latest.sourceLabel) || 'unknown',
        items: [latest],
        monthsCount: 1,
        windowMonths: 1,
        averageAmount: latest.amount,
        hasSalaryKeyword: hasExplicitSalaryKeyword(latest.combinedText),
        hasCompanyLikeSource: false,
        hasStableMonthlyCredits: false,
        latestMonthIndex: monthKeyToIndex(getUtcMonthKey(latest.transactionDate)),
        _singleCreditFallback: true,
        _meanSalaryCreditDayOfMonth: meanDay
      }
    }
  }

  const fallback = buildExplicitSalaryFallback(normalizedTransactions)
  if (!bestGroup) return fallback

  const latest = [...bestGroup.items].sort((a, b) => b.transactionDate.getTime() - a.transactionDate.getTime())[0] || null

  // Single-credit fallback gets its own detection mode and always LOW confidence
  if (bestGroup._singleCreditFallback) {
    return {
      monthlySalary: bestGroup.averageAmount,
      totalSalary: bestGroup.averageAmount,
      salarySource: 'ACCOUNT_AGGREGATOR',
      salaryDetectionMode: `AA_USER_HINT_SINGLE_CREDIT_${hintSalaryBracket?.label || 'DECLARED'}`,
      salaryCreditCountLast3Months: 1,
      salaryCreditCountLastWindowMonths: 1,
      salaryWindowMonths: 1,
      matchedMonthCount: 1,
      inferredEmployerName: bestGroup.sourceKey || null,
      latestSalaryAmount: latest?.amount || null,
      latestSalaryDate: latest?.transactionTimestamp || null,
      latestSalaryNarration: latest?.narration || latest?.counterParty || null,
      meanSalaryCreditDayOfMonth: bestGroup._meanSalaryCreditDayOfMonth || null,
      confidence: 'LOW'
    }
  }

  const detectionModePrefix = bestGroup.windowMonths >= 5 ? 'AA_5M' : bestGroup.windowMonths >= 3 ? 'AA_3M' : 'AA_2M'
  const detectionMode = bestGroup.hasSalaryKeyword
    ? `${detectionModePrefix}_SALARY_KEYWORD`
    : bestGroup.hasCompanyLikeSource
      ? `${detectionModePrefix}_COMPANY_PATTERN`
      : `${detectionModePrefix}_FIXED_CREDIT_PATTERN`
  const confidence = bestGroup.hasSalaryKeyword
    ? 'HIGH'
    : bestGroup.hasCompanyLikeSource || bestGroup.hasStableMonthlyCredits
      ? 'MEDIUM'
      : 'LOW'

  const creditDays = bestGroup.items
    .map((t) => t.transactionDate.getUTCDate())
    .filter((d) => Number.isFinite(d) && d >= 1 && d <= 31)
  const meanSalaryCreditDayOfMonth = creditDays.length > 0
    ? Math.min(27, Math.round(creditDays.reduce((a, b) => a + b, 0) / creditDays.length)) + 1
    : null

  return {
    monthlySalary: bestGroup.averageAmount,
    totalSalary: bestGroup.averageAmount,
    salarySource: 'ACCOUNT_AGGREGATOR',
    salaryDetectionMode: detectionMode,
    salaryCreditCountLast3Months: bestGroup.items.length,
    salaryCreditCountLastWindowMonths: bestGroup.items.length,
    salaryWindowMonths: bestGroup.windowMonths || bestGroup.monthsCount,
    matchedMonthCount: bestGroup.monthsCount,
    inferredEmployerName: bestGroup.sourceKey || null,
    latestSalaryAmount: latest?.amount || null,
    latestSalaryDate: latest?.transactionTimestamp || null,
    latestSalaryNarration: latest?.narration || latest?.counterParty || null,
    meanSalaryCreditDayOfMonth,
    confidence
  }
}

module.exports = {
  MAX_SALARY_LOOKBACK_MONTHS,
  analyzeAaSalaryTransactions,
  buildMonthlySalaryBreakdown,
  buildSalaryEvidence,
  medianMonthlySalary
}
