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

function findStableConsecutiveMonthlyWindow(items = [], windowMonths = 3, maxVarianceRatio = 0.1) {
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
    if (amountVarianceRatio(amounts) > maxVarianceRatio) continue

    const candidate = {
      entries: windowItems,
      monthsCount: windowItems.length,
      windowMonths,
      averageAmount: Number((amounts.reduce((sum, value) => sum + value, 0) / amounts.length).toFixed(2)),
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

function findSalaryAnchorCandidate(items = [], minimumAmount = 50000) {
  const candidates = items.filter((txn) => {
    if (!txn || txn.amount == null || txn.amount < minimumAmount) return false
    if (!txn.transactionDate) return false
    if (isLikelyNonSalaryCredit(`${txn.counterParty || ''} ${txn.narration || ''} ${txn.classification || ''}`)) return false

    // Prefer clearly salary-like or employer-like credits. This keeps the
    // anchor override focused on obvious salary credits and away from generic
    // self-transfers, refunds, or charges.
    return hasExplicitSalaryKeyword(txn.combinedText) || looksLikeCompanySource(txn.sourceLabel)
  })

  if (!candidates.length) return null

  return [...candidates].sort((a, b) => {
    if (b.amount !== a.amount) return b.amount - a.amount
    return b.transactionDate.getTime() - a.transactionDate.getTime()
  })[0] || null
}

function findBestStableMonthlyWindow(items = [], preferredWindowMonths = [5, 3], maxVarianceRatio = 0.1) {
  const monthsToTry = Array.isArray(preferredWindowMonths) && preferredWindowMonths.length
    ? preferredWindowMonths
    : [5, 3]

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
    'group', 'infra', 'developers', 'motors', 'manufacturing', 'holdings',
    'international', 'retail', 'telecom', 'foods', 'hospital', 'healthcare',
    'engineering', 'innovision'
  ]
  return companyTerms.some((term) => normalized.includes(term))
}

function hasExplicitSalaryKeyword(text = '') {
  const normalized = String(text || '').toLowerCase()
  return ['salary', 'salary credit', 'payroll', 'sal credit', 'wages', 'stipend', 'neft'].some((term) => normalized.includes(term))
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

function getSourceLabel(txn = {}) {
  return String(txn.counterParty || txn.narration || txn.classification || txn.purpose || '').trim()
}

function analyzeAaSalaryTransactions(transactions = [], options = {}) {
  const {
    preferredWindowMonths = [5, 3],
    maxVarianceRatio = 0.1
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

  const salaryAnchorCandidate = findSalaryAnchorCandidate(normalizedTransactions)

  const candidateTransactions = normalizedTransactions.filter((txn) => {
    if (isLikelyNonSalaryCredit(`${txn.counterParty} ${txn.narration} ${txn.classification}`)) return false
    return hasExplicitSalaryKeyword(txn.combinedText) || looksLikeCompanySource(txn.sourceLabel) || Boolean(normalizeSalarySourceText(txn.sourceLabel))
  })

  const groupedBySource = new Map()
  for (const txn of candidateTransactions) {
    const sourceKey = hasExplicitSalaryKeyword(txn.combinedText)
      ? 'salary'
      : normalizeSalarySourceText(txn.sourceLabel)
      || normalizeSalarySourceText(txn.counterParty)
      || normalizeSalarySourceText(txn.narration)
      || normalizeSalarySourceText(txn.classification)
      || ''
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

  if (
    salaryAnchorCandidate
    && (
      !bestGroup
      || salaryAnchorCandidate.amount >= Math.max(50000, (bestGroup.averageAmount || 0) * 2)
      || (salaryAnchorCandidate.amount >= 100000 && bestGroup.windowMonths < 5)
    )
  ) {
    const detectionModePrefix = 'AA_ANCHOR'
    const detectionMode = hasExplicitSalaryKeyword(salaryAnchorCandidate.combinedText)
      ? `${detectionModePrefix}_SALARY_KEYWORD`
      : looksLikeCompanySource(salaryAnchorCandidate.sourceLabel)
        ? `${detectionModePrefix}_COMPANY_PATTERN`
        : `${detectionModePrefix}_FIXED_CREDIT_PATTERN`

    return {
      monthlySalary: salaryAnchorCandidate.amount,
      totalSalary: salaryAnchorCandidate.amount,
      salarySource: 'ACCOUNT_AGGREGATOR',
      salaryDetectionMode: detectionMode,
      salaryCreditCountLast3Months: 1,
      salaryCreditCountLastWindowMonths: 1,
      salaryWindowMonths: 1,
      matchedMonthCount: 1,
      inferredEmployerName: salaryAnchorCandidate.sourceLabel || null,
      latestSalaryAmount: salaryAnchorCandidate.amount,
      latestSalaryDate: salaryAnchorCandidate.transactionTimestamp || null,
      latestSalaryNarration: salaryAnchorCandidate.narration || salaryAnchorCandidate.counterParty || null,
      confidence: 'HIGH'
    }
  }

  if (!bestGroup) return null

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
  analyzeAaSalaryTransactions
}
