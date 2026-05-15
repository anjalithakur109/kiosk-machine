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
const KNOWN_SALARY_EMPLOYER_PATTERNS = [
  'naman finlease',
  'naman finl',
  'brandloom consulting',
  'aint sterling software',
  'works llp',
  'fintech cloud',
  'dreampurse technologies',
  'idfbn fintech',
  'digitos sal',
  'salary adda',
  'salary naman finlease',
  'salary stering software',
  'salary sterling software',
  'salary pay',
  'salary payroll'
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

function isLikelyNonSalaryCredit(text = '') {
  const normalized = String(text || '').toLowerCase()
  const nonSalaryPatterns = [
    /\bcash\b/,
    /\batm\b/,
    /\bupi\b/,
    /\bimps\b/,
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
        && !isLikelyNonSalaryCredit([counterParty, narration, classification, purpose].join(' '))
        && hasExplicitSalaryKeyword(combinedText)
    })
    .sort((a, b) => parseFlexibleTimestamp(b.transactionTimestamp).getTime() - parseFlexibleTimestamp(a.transactionTimestamp).getTime())

  if (explicitSalaryCredits.length < 3) return null

  const latestThree = explicitSalaryCredits.slice(0, 3)
  const latest = latestThree[0] || null
  const monthlySalary = median(latestThree.map((txn) => txn.amount))
  if (monthlySalary == null) return null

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
    .filter((txn) => txn.amount >= MIN_SALARY_CREDIT_AMOUNT)
    .filter((txn) => !isLikelyNonSalaryCredit(`${txn.counterParty} ${txn.narration} ${txn.classification}`))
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

function analyzeAaSalaryTransactions(transactions = [], options = {}) {
  const {
    preferredWindowMonths = [3, 5],
    maxVarianceRatio = 0.2
  } = options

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

  const candidateTransactions = normalizedTransactions.filter((txn) => {
    if (txn.amount < MIN_SALARY_CREDIT_AMOUNT) return false
    if (isLikelyNonSalaryCredit(`${txn.counterParty} ${txn.narration} ${txn.classification}`)) return false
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

  const fallback = buildExplicitSalaryFallback(normalizedTransactions)
  if (!bestGroup) return fallback

  const latest = [...bestGroup.items].sort((a, b) => b.transactionDate.getTime() - a.transactionDate.getTime())[0] || null
  const detectionModePrefix = bestGroup.windowMonths >= 5 ? 'AA_5M' : 'AA_3M'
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
    confidence
  }
}

module.exports = {
  analyzeAaSalaryTransactions,
  buildSalaryEvidence
}
