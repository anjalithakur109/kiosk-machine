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
    now = new Date(),
    lookbackMonths = 6,
    minDistinctMonths = 3,
    maxVarianceRatio = 0.1
  } = options

  const lookbackStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (lookbackMonths - 1), 1, 0, 0, 0))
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
    .filter((txn) => txn.amount != null && txn.amount > 0 && txn.transactionDate && txn.transactionDate >= lookbackStart)

  const candidateTransactions = normalizedTransactions.filter((txn) => {
    if (isLikelyNonSalaryCredit(`${txn.counterParty} ${txn.narration} ${txn.classification}`)) return false
    return hasExplicitSalaryKeyword(txn.combinedText) || looksLikeCompanySource(txn.sourceLabel)
  })

  const groupedBySource = new Map()
  for (const txn of candidateTransactions) {
    const sourceKey = normalizeSalarySourceText(txn.sourceLabel)
    if (!sourceKey) continue
    const current = groupedBySource.get(sourceKey) || []
    current.push(txn)
    groupedBySource.set(sourceKey, current)
  }

  let bestGroup = null
  for (const [sourceKey, items] of groupedBySource.entries()) {
    const months = new Set(items.map((item) => getUtcMonthKey(item.transactionDate)).filter(Boolean))
    if (months.size < minDistinctMonths) continue

    const amounts = items.map((item) => item.amount).filter((value) => value != null)
    const hasStableMonthlyCredits = amountVarianceRatio(amounts) <= maxVarianceRatio
    if (!hasStableMonthlyCredits) continue

    const hasSalaryKeyword = items.some((item) => hasExplicitSalaryKeyword(item.combinedText))
    const hasCompanyLikeSource = looksLikeCompanySource(sourceKey)
    if (!hasSalaryKeyword && !hasCompanyLikeSource) continue

    const candidate = {
      sourceKey,
      items,
      monthsCount: months.size,
      averageAmount: Number((amounts.reduce((sum, value) => sum + value, 0) / amounts.length).toFixed(2)),
      hasSalaryKeyword,
      hasCompanyLikeSource,
      hasStableMonthlyCredits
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

  if (!bestGroup) return null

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

module.exports = {
  analyzeAaSalaryTransactions
}
