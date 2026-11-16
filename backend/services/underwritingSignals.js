/**
 * Underwriting signal helpers used by the eligibility route.
 *
 * Purpose:
 * - infer a likely monthly salary from CAMS transactions
 * - derive supplemental AA signals used by dynamic amount methods
 * - expose a stronger set of CRIF-derived underwriting fields
 * - keep heuristics out of route files so the flow stays readable
 */
const { analyzeAaSalaryDetailed, SALARY_RECENCY_DAYS } = require('../businessRules/salaryRuleEngine')
const { derivePaydayRepaymentSignals } = require('./paydaySignals')

const SMALL_CREDIT_LENDER_KEYWORDS = [
  'salary advance',
  'payday',
  'earlysalary',
  'fibe',
  'moneyview',
  'money view',
  'kreditbee',
  'navi',
  'mpokket',
  'cashe',
  'kissht',
  'stashfin',
  'truebalance',
  'true balance',
  'paytm postpaid',
  'lazypay',
  'lazy pay',
  'slice',
  'simpl',
  'zestmoney',
  'krazybee',
  'bharatpe',
  'loan'
]

function parseJsonObjectSafely(value) {
  if (!value) return null
  if (typeof value === 'object') return value
  try {
    return JSON.parse(value)
  } catch (_error) {
    return null
  }
}

function toNumber(value) {
  if (value === null || typeof value === 'undefined' || value === '') return null
  const parsed = Number(String(value).replace(/[^\d.-]/g, ''))
  return Number.isFinite(parsed) ? parsed : null
}

function parseFlexibleDate(value) {
  if (!value) return null
  const raw = String(value).trim()
  if (!raw) return null

  const direct = new Date(raw)
  if (!Number.isNaN(direct.getTime())) return direct

  const dashMatch = raw.match(/^(\d{2})-(\d{2})-(\d{4})$/)
  if (dashMatch) {
    const parsed = new Date(`${dashMatch[3]}-${dashMatch[2]}-${dashMatch[1]}T00:00:00Z`)
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }

  const slashMatch = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/)
  if (slashMatch) {
    const parsed = new Date(`${slashMatch[3]}-${slashMatch[2]}-${slashMatch[1]}T00:00:00Z`)
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }

  return null
}

function diffDays(laterDate, earlierDate) {
  if (!laterDate || !earlierDate) return null
  const ms = laterDate.getTime() - earlierDate.getTime()
  return Number.isFinite(ms) ? Math.round(ms / (1000 * 60 * 60 * 24)) : null
}

function collectNestedTransactions(node) {
  if (!node || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap((item) => collectNestedTransactions(item))

  const directTransactions = []
  if (Array.isArray(node.Transaction)) directTransactions.push(...node.Transaction)
  if (node.Transaction && typeof node.Transaction === 'object') directTransactions.push(node.Transaction)
  if (Array.isArray(node.transactions)) directTransactions.push(...node.transactions)
  if (node.transactions && typeof node.transactions === 'object') directTransactions.push(node.transactions)

  const nested = Object.values(node).flatMap((value) => collectNestedTransactions(value))
  return [...directTransactions, ...nested]
}

function inferTransactionType(txn = {}, defaultTxnType = 'CREDIT') {
  const candidate = String(
    txn.type
    || txn.txnType
    || txn.creditDebitIndicator
    || txn.credit_debit_indicator
    || txn.drCr
    || txn.dr_cr
    || txn.direction
    || defaultTxnType
  ).trim().toUpperCase()

  if (!candidate) return defaultTxnType
  if (candidate.includes('CREDIT') || candidate === 'CR' || candidate === 'CRD' || candidate === 'C') return 'CREDIT'
  if (candidate.includes('DEBIT') || candidate === 'DR' || candidate === 'DBT' || candidate === 'D') return 'DEBIT'
  return candidate
}

function normalizeTransactionRecord(txn = {}, defaultTxnType = 'CREDIT') {
  const amount = toNumber(
    txn.amount
    ?? txn.Amount
    ?? txn.txnAmount
    ?? txn.transactionAmount
    ?? txn.creditAmount
    ?? txn.debitAmount
    ?? txn.value
  )
  const transactionTimestamp = txn.transactionTimestamp
    || txn.transactionDateTime
    || txn.valueDate
    || txn.bookingDate
    || txn.date
    || txn.txnDate
    || txn.postingDate
    || null
  return {
    transactionTimestamp,
    txnType: inferTransactionType(txn, defaultTxnType),
    amount,
    classification: txn.classification || txn.category || txn.type || null,
    counterParty: txn.counterParty || txn.counterparty || txn.counter_party || txn.remitter || txn.payee || null,
    narration: txn.narration || txn.description || txn.remark || txn.details || txn.memo || null,
    purpose: txn.purpose || txn.category || txn.description || null
  }
}

function normalizeProcessedDataTransactionsFromPayload(payload = {}) {
  const txnData = parseJsonObjectSafely(payload?.dataDetail?.txnData)
  const entities = Array.isArray(txnData?.data?.entity) ? txnData.data.entity : []
  const transactions = []

  for (const entity of entities) {
    if (!entity || typeof entity !== 'object') continue

    const buckets = [
      { bucket: entity.expense, defaultTxnType: 'DEBIT' },
      { bucket: entity.inflow, defaultTxnType: 'CREDIT' }
    ]

    for (const { bucket, defaultTxnType } of buckets) {
      if (!bucket || typeof bucket !== 'object') continue

      for (const [categoryName, categoryValue] of Object.entries(bucket)) {
        if (!categoryValue || typeof categoryValue !== 'object') continue
        const bucketTransactions = Array.isArray(categoryValue.transactions)
          ? categoryValue.transactions
          : []

        for (const txn of bucketTransactions) {
          if (!txn || typeof txn !== 'object') continue
          transactions.push({
            transactionTimestamp: txn.transactionTimestamp || txn.transactionDateTime || txn.valueDate || txn.date || null,
            txnType: inferTransactionType(txn, defaultTxnType),
            amount: toNumber(txn.amount ?? txn.Amount ?? txn.value ?? null),
            classification: txn.classification || categoryName || null,
            counterParty: txn.counterParty || null,
            narration: txn.narration || null,
            purpose: txn.purpose || categoryName || null
          })
        }
      }
    }
  }

  return transactions
}

function normalizePushDataTransactionsFromPayload(payload = {}) {
  const jsonData = parseJsonObjectSafely(payload?.dataDetail?.jsonData)
  const accountNode = jsonData?.Account || jsonData?.account || jsonData || null
  const transactionRoot = accountNode?.Transactions || accountNode?.transactions || accountNode

  const transactions = collectNestedTransactions(transactionRoot).map((txn) => normalizeTransactionRecord(txn, 'CREDIT'))

  return transactions.filter((txn) => txn.amount != null && txn.amount > 0)
}

function normalizeCamsTransactionsFromPayload(payload = {}) {
  const purpose = String(payload?.purpose || '').trim()
  const processedTransactions = normalizeProcessedDataTransactionsFromPayload(payload)
  const pushTransactions = normalizePushDataTransactionsFromPayload(payload)

  if (purpose === 'Processed_Data') {
    return processedTransactions.length ? processedTransactions : pushTransactions
  }

  if (purpose === 'Push_Data') {
    return pushTransactions.length ? pushTransactions : processedTransactions
  }

  return processedTransactions.length ? processedTransactions : pushTransactions
}

function normalizeAaTransactions(transactions = []) {
  return transactions
    .map((txn) => {
      const amount = toNumber(txn.amount)
      const transactionDate = parseFlexibleDate(txn.transactionTimestamp)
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
    .filter((txn) => txn.txnType === 'CREDIT')
    .filter((txn) => txn.amount != null && txn.amount > 0 && txn.transactionDate)
}

function buildAaSmallCreditSignals(transactions = []) {
  const normalized = normalizeAaTransactions(transactions)
  if (!normalized.length) {
    return {
      averageEligibleAaCreditsLast6Months: null
    }
  }

  const sixMonthsAgo = new Date()
  sixMonthsAgo.setUTCMonth(sixMonthsAgo.getUTCMonth() - 6)

  const eligibleCredits = normalized.filter((txn) => {
    if (txn.transactionDate < sixMonthsAgo) return false
    if (!(txn.amount < 50000)) return false

    const text = txn.combinedText
    if (!text) return false
    if (text.includes('salary') || text.includes('payroll')) return false
    if (text.includes('refund') || text.includes('reversal') || text.includes('interest') || text.includes('cashback')) return false
    if (text.includes('self') || text.includes('own account') || text.includes('transfer')) return false

    return SMALL_CREDIT_LENDER_KEYWORDS.some((keyword) => text.includes(keyword))
  })

  if (!eligibleCredits.length) {
    return {
      averageEligibleAaCreditsLast6Months: null
    }
  }

  const average = eligibleCredits.reduce((sum, item) => sum + item.amount, 0) / eligibleCredits.length
  return {
    averageEligibleAaCreditsLast6Months: Number(average.toFixed(2))
  }
}

function buildAaBounceSignals(transactions = []) {
  const normalized = transactions
    .map((txn) => ({
      transactionDate: parseFlexibleDate(txn.transactionTimestamp),
      combinedText: [
        String(txn.narration || '').trim(),
        String(txn.counterParty || '').trim(),
        String(txn.classification || '').trim(),
        String(txn.purpose || '').trim()
      ].join(' ').toLowerCase()
    }))
    .filter((txn) => txn.transactionDate && txn.combinedText)

  if (!normalized.length) {
    return {
      aaBounceCountLast1Month: 0,
      aaBounceCountLast3Months: 0,
      // Do not translate "no AA rows" to six months of clean EMI history. That
      // would turn unavailable data into an automatic approval signal.
      aaEmiBounceCountLast6Months: null
    }
  }

  const oneMonthAgo = new Date()
  oneMonthAgo.setUTCMonth(oneMonthAgo.getUTCMonth() - 1)
  const threeMonthsAgo = new Date()
  threeMonthsAgo.setUTCMonth(threeMonthsAgo.getUTCMonth() - 3)
  const sixMonthsAgo = new Date()
  sixMonthsAgo.setUTCMonth(sixMonthsAgo.getUTCMonth() - 6)
  const bounceKeywords = [
    'bounce',
    'bounced',
    'return',
    'returned',
    'dishonour',
    'dishonor',
    'insufficient funds',
    'rtn',
    'ecs return',
    'nach return',
    'return charge'
  ]
  const emiOrMandateKeywords = [
    ' emi',
    'emi ',
    'nach',
    'ecs',
    'ach',
    'e-mandate',
    'emandate',
    'mandate',
    'auto debit',
    'autodebit',
    'autopay',
    'loan repayment'
  ]

  const bouncedTransactions = normalized.filter((txn) => bounceKeywords.some((keyword) => txn.combinedText.includes(keyword)))
  // Only count a returned EMI / mandate debit for the new underwriting rule.
  // Generic transfer, cheque or charge narrations may contain the word "return"
  // but do not prove that a loan instalment was missed.
  const emiBounceTransactions = bouncedTransactions.filter((txn) => (
    emiOrMandateKeywords.some((keyword) => txn.combinedText.includes(keyword))
  ))
  // A six-month rule is valid only when the AA statement actually reaches six
  // months back. Recent-only data must stay missing, never be reported as zero.
  const hasSixMonthHistory = normalized.some((txn) => txn.transactionDate <= sixMonthsAgo)
  return {
    aaBounceCountLast1Month: bouncedTransactions.filter((txn) => txn.transactionDate >= oneMonthAgo).length,
    aaBounceCountLast3Months: bouncedTransactions.filter((txn) => txn.transactionDate >= threeMonthsAgo).length,
    aaEmiBounceCountLast6Months: hasSixMonthHistory
      ? emiBounceTransactions.filter((txn) => txn.transactionDate >= sixMonthsAgo).length
      : null
  }
}

// The hint carries what the customer declared (employer, bracket) plus what the engine needs to
// read the statement correctly: their name (self-transfers) and the AA fetch date (recency).
function buildSalaryEngineOptions(hint = null) {
  return {
    hintCompanyName: hint?.companyName || hint?.hintCompanyName || null,
    hintSalaryBracket: hint?.salaryBracket || hint?.hintSalaryBracket || null,
    customerName: hint?.customerName || null,
    referenceDate: hint?.referenceDate || null
  }
}

function buildAaCompositeSignal(transactions = [], fallbackProfile = null, hint = null) {
  const detailed = analyzeAaSalaryDetailed(transactions, buildSalaryEngineOptions(hint))
  const supplementalSignals = buildAaSmallCreditSignals(transactions)
  const bounceSignals = buildAaBounceSignals(transactions)
  const reviewContext = {
    salaryRejectionReason: detailed.rejectionReason,
    aaDataCoverage: detailed.dataCoverage,
    aaSalaryCandidates: detailed.candidates,
    aaOtherRecurringIncome: detailed.otherRecurringIncome,
    aaStaleSalary: detailed.staleSalary
  }

  if (detailed.salary) {
    return {
      ...detailed.salary,
      ...reviewContext,
      ...supplementalSignals,
      ...bounceSignals
    }
  }

  // A stored profile is only reused when it was itself a recurring, recent salary — never to
  // revive a figure from a statement that has since gone stale.
  const fallbackSalaryAmount = toNumber(fallbackProfile?.salary_amount ?? fallbackProfile?.salaryAmount)
  const fallbackSalaryCreditCount = Number(fallbackProfile?.salary_credit_count ?? fallbackProfile?.salaryCreditCount ?? 0)
  const fallbackLatestDate = parseFlexibleDate(fallbackProfile?.latest_salary_date || fallbackProfile?.latestSalaryDate || null)
  const fallbackIsRecent = fallbackLatestDate
    ? (Date.now() - fallbackLatestDate.getTime()) / (24 * 60 * 60 * 1000) <= SALARY_RECENCY_DAYS
    : false
  if (!transactions.length && fallbackSalaryAmount != null && fallbackSalaryCreditCount >= 2 && fallbackIsRecent) {
    return {
      monthlySalary: fallbackSalaryAmount,
      totalSalary: fallbackSalaryAmount,
      salarySource: 'ACCOUNT_AGGREGATOR',
      salaryDetectionMode: fallbackProfile.salary_detection_mode || fallbackProfile.salaryDetectionMode || `AA_PROFILE_STABLE_${Math.min(fallbackSalaryCreditCount, 6)}M`,
      salaryCreditCountLast3Months: Math.min(fallbackSalaryCreditCount, 3),
      salaryCreditCountLastWindowMonths: fallbackSalaryCreditCount,
      salaryWindowMonths: Number(fallbackProfile.salary_window_months ?? fallbackProfile.salaryWindowMonths ?? fallbackSalaryCreditCount) || fallbackSalaryCreditCount,
      matchedMonthCount: fallbackSalaryCreditCount,
      inferredEmployerName: null,
      latestSalaryAmount: toNumber(fallbackProfile.latest_salary_amount ?? fallbackProfile.latestSalaryAmount),
      latestSalaryDate: fallbackProfile.latest_salary_date || fallbackProfile.latestSalaryDate || null,
      latestSalaryNarration: fallbackProfile.latest_salary_narration || fallbackProfile.latestSalaryNarration || null,
      meanSalaryCreditDayOfMonth: fallbackLatestDate ? fallbackLatestDate.getDate() : null,
      confidence: 'LOW',
      ...reviewContext,
      ...supplementalSignals,
      ...bounceSignals
    }
  }

  const strongest = detailed.candidates.find((candidate) => candidate.evidenceLevel !== 'NAMED_SOURCE') || detailed.staleSalary || null
  return {
    monthlySalary: null,
    totalSalary: null,
    salarySource: null,
    salaryDetectionMode: null,
    salaryCreditCountLast3Months: 0,
    salaryCreditCountLastWindowMonths: 0,
    salaryWindowMonths: 0,
    matchedMonthCount: 0,
    inferredEmployerName: strongest?.payer || null,
    latestSalaryAmount: strongest?.events?.[0]?.amount ?? null,
    latestSalaryDate: strongest?.latestDate || null,
    latestSalaryNarration: strongest?.events?.[0]?.narration || null,
    salaryLikeCreditCount: strongest ? Number(strongest.eventCount || 0) : 0,
    confidence: 'LOW',
    ...reviewContext,
    ...supplementalSignals,
    ...bounceSignals
  }
}

async function getRawProcessedDataSalarySignal({
  mobileNumber,
  panNumber,
  queryWebhookDb,
  parseJsonObject,
  hint = null
} = {}) {
  const normalizedMobile = String(mobileNumber || '').trim()
  const normalizedPan = String(panNumber || '').trim().toUpperCase()
  if ((!normalizedMobile && !normalizedPan) || typeof queryWebhookDb !== 'function') return null

  try {
    const searchTerms = []
    if (normalizedMobile) searchTerms.push(normalizedMobile)
    if (normalizedPan) searchTerms.push(normalizedPan)
    if (!searchTerms.length) return null

    // Match the webhook's own customer id, not any payload that happens to contain the digits
    // (another customer's narration can carry this mobile number). aa_customer_id and aa_purpose
    // are indexed generated columns over the payload; the old JSON_EXTRACT / payload LIKE
    // predicates read every multi-megabyte statement row and took 30 s per query in production.
    // PAN is only inside the payload, so it is used only when no mobile was given.
    const identityWhere = normalizedMobile
      ? 'aa_customer_id LIKE ?'
      : "UPPER(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.pan'))) = ?"
    const identityParams = [normalizedMobile ? `${normalizedMobile}@%` : normalizedPan]
    const sources = [
      {
        label: 'general_webhook_logs_processed',
        sql: `SELECT id, payload, event_type, created_at
              FROM general_webhook_logs
              WHERE (aa_purpose = 'Processed_Data' OR event_type = 'Processed_Data')
                AND ${identityWhere}
              ORDER BY created_at DESC, id DESC
              LIMIT 5`
      },
      {
        label: 'general_webhook_logs_push',
        sql: `SELECT id, payload, event_type, created_at
              FROM general_webhook_logs
              WHERE (aa_purpose = 'Push_Data' OR event_type = 'Push_Data')
                AND ${identityWhere}
              ORDER BY created_at DESC, id DESC
              LIMIT 5`
      }
    ]

    for (const source of sources) {
      if (!source.sql) continue
      const rows = await queryWebhookDb(
        source.sql,
        identityParams
      )

      for (const row of rows || []) {
        const payload = typeof parseJsonObject === 'function'
          ? (parseJsonObject(row.payload) || row.payload)
          : parseJsonObjectSafely(row.payload)
        if (!payload || typeof payload !== 'object') continue

        const transactions = normalizeCamsTransactionsFromPayload(payload)
        const signal = buildAaCompositeSignal(transactions, null, {
          ...(hint || {}),
          referenceDate: hint?.referenceDate || row.created_at || null
        })
        if (
          signal.monthlySalary != null
          || signal.averageEligibleAaCreditsLast6Months != null
          || Number(signal.salaryLikeCreditCount || 0) > 0
        ) {
          const purpose = String(payload?.purpose || '').trim().toUpperCase()
          return {
            ...signal,
            salaryDetectionMode: signal.salaryDetectionMode
              ? `${signal.salaryDetectionMode}_${purpose === 'PUSH_DATA' ? 'RAW_PUSH_WEBHOOK' : 'RAW_WEBHOOK'}`
              : null,
            confidence: signal.confidence === 'HIGH' ? 'HIGH' : (signal.monthlySalary != null ? 'MEDIUM' : 'LOW')
          }
        }
      }
    }
  } catch (error) {
    console.error('CAMS Raw Salary Signal Lookup Error:', error.message)
  }

  return null
}

async function getRecentCamsSalarySignal({
  mobileNumber,
  panNumber,
  latestCamsProfile = null,
  queryWebhookDb,
  getLatestCamsSalaryProfile,
  parseJsonObject,
  buildCamsProcessedDataModel,
  buildCamsSalaryProfile,
  waitForMs = 0,
  pollIntervalMs = 1500,
  hint = null
} = {}) {
  const startedAt = Date.now()
  const maxWaitMs = Math.max(0, Number(waitForMs) || 0)
  const retryDelayMs = Math.max(250, Number(pollIntervalMs) || 1500)
  let profile = latestCamsProfile || null
  let fallbackSignal = null

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  do {
    profile = profile || await getLatestCamsSalaryProfile({
      mobileNumber,
      panNumber,
      queryWebhookDb,
      parseJsonObject,
      buildCamsProcessedDataModel,
      buildCamsSalaryProfile
    })
    const batchId = Number(profile?.batch_id || 0)

    if (batchId) {
      try {
        // The whole statement, not the newest N rows: a heavy UPI user can push 1,000 rows in ten
        // weeks, which used to hide every salary credit older than that.
        const rows = await queryWebhookDb(
          `SELECT t.transaction_timestamp, t.txn_type, t.amount, t.classification, t.counter_party, t.narration,
                  t.purpose, t.txn_mode, t.instrument
           FROM cams_processed_transactions t
           INNER JOIN cams_processed_accounts a ON a.id = t.account_id
           WHERE a.batch_id = ?
           ORDER BY t.transaction_timestamp DESC, t.id DESC`,
          [batchId]
        )
        const batchRows = await queryWebhookDb('SELECT created_at FROM cams_processed_data_batches WHERE id = ? LIMIT 1', [batchId])

        const transactions = (rows || []).map((row) => ({
          transactionTimestamp: row.transaction_timestamp || null,
          txnType: row.txn_type || null,
          amount: row.amount,
          classification: row.classification || null,
          counterParty: row.counter_party || null,
          narration: row.narration || null,
          purpose: row.purpose || null,
          txnMode: row.txn_mode || null,
          instrument: row.instrument || null
        }))
        const inferredFromBatch = buildAaCompositeSignal(transactions, null, {
          ...(hint || {}),
          referenceDate: hint?.referenceDate || batchRows?.[0]?.created_at || profile?.created_at || null
        })

        // With the statement in hand the answer is final, whether or not a salary was found;
        // waiting or re-reading the raw webhook cannot change it.
        if (transactions.length) {
          return inferredFromBatch
        }
      } catch (error) {
        console.error('CAMS Salary Signal Lookup Error:', error.message)
      }
    }

    const rawWebhookSignal = await getRawProcessedDataSalarySignal({
      mobileNumber,
      panNumber,
      queryWebhookDb,
      parseJsonObject,
      hint
    })
    if (rawWebhookSignal) return rawWebhookSignal

    fallbackSignal = buildAaCompositeSignal([], profile, hint)
    if (fallbackSignal?.monthlySalary != null || fallbackSignal?.averageEligibleAaCreditsLast6Months != null) {
      return fallbackSignal
    }

    profile = null
    const elapsedMs = Date.now() - startedAt
    if (elapsedMs >= maxWaitMs) break
    await sleep(Math.min(retryDelayMs, maxWaitMs - elapsedMs))
  } while (Date.now() - startedAt < maxWaitMs)

  return fallbackSignal || buildAaCompositeSignal([], profile, hint)
}

function hasStatusKeyword(statusText, keywords) {
  const normalized = String(statusText || '').trim().toLowerCase()
  return keywords.some((keyword) => normalized.includes(keyword))
}

function getTradelineEventDate(tradeline) {
  return parseFlexibleDate(tradeline?.closedDate || tradeline?.disbursedDate || null)
}

function isWithinMonths(date, months, referenceDate = new Date()) {
  if (!date) return false
  const cutoff = new Date(referenceDate)
  cutoff.setUTCMonth(cutoff.getUTCMonth() - months)
  return date >= cutoff
}

function classifyTradelineType(typeText = '') {
  const normalized = String(typeText || '').toLowerCase()
  if (normalized.includes('home') || normalized.includes('housing') || normalized.includes('mortgage') || normalized.includes('lap') || normalized.includes('property')) {
    return 'HOME_LOAN'
  }
  if (normalized.includes('car') || normalized.includes('vehicle') || normalized.includes('auto') || normalized.includes('bike') || normalized.includes('two wheeler')) {
    return 'CAR_LOAN'
  }
  if (normalized.includes('personal') || normalized.includes('payday') || normalized.includes('consumer') || normalized.includes('salary advance')) {
    return 'PERSONAL_LOAN'
  }
  return 'OTHER_LOAN'
}

// PR_001 asks for a personal loan "live or closed" inside the last 3 months, so
// an active loan disbursed in the window qualifies just as much as a closed one.
// Kept separate from the payday-salary heuristic below, which deliberately only
// looks at short-tenure closed loans and must not narrow this signal.
function deriveRecentPersonalLoanAmountLast3Months(tradelines = []) {
  const amounts = (Array.isArray(tradelines) ? tradelines : [])
    .filter((tradeline) => classifyTradelineType(tradeline?.typeText) === 'PERSONAL_LOAN')
    .filter((tradeline) => isWithinMonths(parseFlexibleDate(tradeline?.disbursedDate), 3)
      || isWithinMonths(parseFlexibleDate(tradeline?.closedDate), 3))
    .map((tradeline) => toNumber(tradeline?.amount))
    .filter((amount) => amount !== null && amount > 0)

  if (!amounts.length) return null
  return Math.max(...amounts)
}

function derivePaydayLoanSignals(tradelines = []) {
  const normalizedTradelines = Array.isArray(tradelines) ? tradelines : []
  const paydayCandidates = normalizedTradelines
    .map((tradeline) => {
      const typeText = String(tradeline?.typeText || '').toLowerCase()
      const amount = toNumber(tradeline?.amount)
      const disbursedDate = parseFlexibleDate(tradeline?.disbursedDate)
      const closedDate = parseFlexibleDate(tradeline?.closedDate)
      const tenureDays = diffDays(closedDate, disbursedDate)
      return {
        typeText,
        amount,
        disbursedDate,
        closedDate,
        tenureDays
      }
    })
    .filter((tradeline) => tradeline.amount != null && tradeline.amount > 0 && tradeline.amount <= 100000)
    .filter((tradeline) => tradeline.disbursedDate && tradeline.closedDate)
    .filter((tradeline) => tradeline.tenureDays != null && tradeline.tenureDays >= 0 && tradeline.tenureDays <= 45)
    .filter((tradeline) => tradeline.typeText.includes('personal') || tradeline.typeText.includes('payday') || tradeline.typeText.includes('consumer') || tradeline.typeText.includes('loan'))
    .sort((a, b) => b.disbursedDate.getTime() - a.disbursedDate.getTime())

  if (paydayCandidates.length < 3) {
    return {
      estimatedSalaryFromBureau: null,
      bureauEstimatedLoanAmount: null
    }
  }

  const lastThree = paydayCandidates.slice(0, 3)
  const hasRequiredGap = lastThree.every((item, index) => {
    if (index === lastThree.length - 1) return true
    const next = lastThree[index + 1]
    const gap = diffDays(item.disbursedDate, next.disbursedDate)
    return gap != null && gap >= 45
  })

  if (!hasRequiredGap) {
    return {
      estimatedSalaryFromBureau: null,
      bureauEstimatedLoanAmount: null
    }
  }

  const averageLoanAmount = lastThree.reduce((sum, item) => sum + item.amount, 0) / lastThree.length
  const inferredSalary = averageLoanAmount / 0.4
  const inferredSalaryRounded = Number(inferredSalary.toFixed(2))
  const loanAmountRounded = Number(averageLoanAmount.toFixed(2))

  if (!(inferredSalaryRounded >= 25000)) {
    return {
      estimatedSalaryFromBureau: inferredSalaryRounded,
      bureauEstimatedLoanAmount: null
    }
  }

  return {
    estimatedSalaryFromBureau: inferredSalaryRounded,
    bureauEstimatedLoanAmount: loanAmountRounded
  }
}

function deriveSecuredLoanSalarySignals(tradelines = []) {
  const securedCandidates = (Array.isArray(tradelines) ? tradelines : [])
    .filter((tradeline) => !tradeline?.isClosed)
    .map((tradeline) => {
      const loanType = classifyTradelineType(tradeline?.typeText)
      if (!['HOME_LOAN', 'CAR_LOAN'].includes(loanType)) return null

      const sanctionedAmount = toNumber(tradeline?.amount)
      const fallbackAmount = toNumber(tradeline?.currentBalance)
      const principalAmount = sanctionedAmount ?? fallbackAmount
      if (principalAmount == null || principalAmount <= 0) return null

      const salaryMultiple = loanType === 'HOME_LOAN' ? 100 : 10
      const inferredSalary = principalAmount / salaryMultiple
      if (!(inferredSalary > 0)) return null

      return {
        loanType,
        principalAmount,
        inferredSalary: Number(inferredSalary.toFixed(2)),
        inferredLoanAmount: Number((inferredSalary * 0.4).toFixed(2))
      }
    })
    .filter(Boolean)

  if (!securedCandidates.length) {
    return {
      estimatedSalaryFromBureau: null,
      bureauEstimatedLoanAmount: null
    }
  }

  const bestCandidate = securedCandidates.sort((left, right) => right.inferredSalary - left.inferredSalary)[0]
  return {
    estimatedSalaryFromBureau: bestCandidate.inferredSalary,
    bureauEstimatedLoanAmount: bestCandidate.inferredLoanAmount
  }
}

function deriveSummaryBackedSecuredLoanSalarySignals(creditReport = {}) {
  const maxAutoOrPersonalLoanAmount = toNumber(creditReport?.maxAutoOrPersonalLoanAmount)
  const hasCarLoan = Boolean(creditReport?.hasCarLoan)

  if (!hasCarLoan || maxAutoOrPersonalLoanAmount == null || maxAutoOrPersonalLoanAmount <= 0) {
    return {
      estimatedSalaryFromBureau: null,
      bureauEstimatedLoanAmount: null
    }
  }

  const inferredSalary = Number((maxAutoOrPersonalLoanAmount / 10).toFixed(2))
  if (!(inferredSalary > 0)) {
    return {
      estimatedSalaryFromBureau: null,
      bureauEstimatedLoanAmount: null
    }
  }

  return {
    estimatedSalaryFromBureau: inferredSalary,
    bureauEstimatedLoanAmount: Number((inferredSalary * 0.4).toFixed(2))
  }
}

function deriveActiveLoanAmountSignal(tradelines = []) {
  const activeTradelines = (Array.isArray(tradelines) ? tradelines : [])
    .filter((tradeline) => !tradeline?.isClosed)
    .map((tradeline) => {
      const loanType = classifyTradelineType(tradeline?.typeText)
      const amount = toNumber(tradeline?.currentBalance ?? tradeline?.amount)
      if (amount == null || amount <= 0) return null

      const isSmallTicket = amount < 50000

      if (loanType === 'HOME_LOAN') {
        const emiPercent = 0.0075
        const debtToIncomeRatio = 0.65
        const estimatedEmi = amount * emiPercent
        const estimatedIncome = estimatedEmi / debtToIncomeRatio
        return {
          loanType,
          eligibleAmount: estimatedIncome * 0.4,
          estimatedEmi,
          estimatedIncome
        }
      }

      if (loanType === 'CAR_LOAN') {
        const emiPercent = isSmallTicket ? 0.025 : 0.015
        const debtToIncomeRatio = 0.65
        return {
          loanType,
          eligibleAmount: ((amount * emiPercent) / debtToIncomeRatio) * 0.4,
          estimatedEmi: amount * emiPercent,
          estimatedIncome: (amount * emiPercent) / debtToIncomeRatio
        }
      }

      if (loanType === 'PERSONAL_LOAN') {
        const emiPercent = isSmallTicket ? 0.05 : 0.03
        const debtToIncomeRatio = 0.55
        return {
          loanType,
          eligibleAmount: ((amount * emiPercent) / debtToIncomeRatio) * 0.4,
          estimatedEmi: amount * emiPercent,
          estimatedIncome: (amount * emiPercent) / debtToIncomeRatio
        }
      }

      return null
    })
    .filter(Boolean)
    .filter((item) => item.eligibleAmount > 0)

  if (!activeTradelines.length) return null
  return Number(Math.min(...activeTradelines.map((item) => item.eligibleAmount)).toFixed(2))
}

function isExplicitDpdSource(source) {
  const key = String(source || '').trim().toUpperCase()
  if (!key) return false
  // Keep DPD limited to explicit day-past-due / history style sources.
  return /(MAX[-\s]?DPD|DPD|PAST DUE|DAYS PAST DUE|HISTORY|DELINQ|WORST DPD)/i.test(key)
}

function deriveMaxDpdLast3Months(creditReport = {}, normalizedTradelines = []) {
  const tradelines = Array.isArray(normalizedTradelines) ? normalizedTradelines : []
  // A settled account cannot be delinquent today. DPD is meant to describe how the
  // applicant is servicing debt right now, so only live accounts feed it — a loan
  // that was late before it closed is history, not current risk.
  const tradelineDpds = tradelines
    .filter((tradeline) => !tradeline?.isClosed)
    .filter((tradeline) => isExplicitDpdSource(tradeline?.dpdSource))
    .map((tradeline) => toNumber(tradeline?.maxDpdLast3Months))
    .filter((value) => value !== null)

  if (tradelineDpds.length) {
    return Math.max(...tradelineDpds)
  }

  const performAttributes = Array.isArray(creditReport?.accountSummary?.['PERFORM-ATTRIBUTES'])
    ? creditReport.accountSummary['PERFORM-ATTRIBUTES']
    : []
  const attrMap = {}
  for (const item of performAttributes) {
    const key = String(item?.['ATTR-NAME'] || '').trim().toUpperCase()
    if (!key) continue
    attrMap[key] = item?.['ATTR-VALUE']
  }

  const directAttributeKeys = [
    'MAX-DPD-LAST-3-MONTHS',
    'MAX-DPD-IN-LAST-3-MONTHS',
    'MAX DAYS PAST DUE IN LAST 3 MONTHS'
  ]
  for (const key of directAttributeKeys) {
    const numeric = toNumber(attrMap[key])
    if (numeric !== null) return numeric
  }

  // Bureau history was read and nothing inside the lookback window carried a
  // delinquency, so the applicant is clean for the last 3 months. Longer-range
  // counters (6M/12M delinquency) deliberately do not feed a 3-month signal.
  if (tradelines.length) {
    return 0
  }

  if (creditReport?.goodRepaymentHistoryRecently === true) {
    return 0
  }

  return null
}

// CRIF does not ship a month-by-month overdue-AMOUNT history the way it does for DPD
// (DPD comes pre-aggregated per tradeline as maxDpdLast3Months; there is no equivalent
// "overdue amount in the last 3 months" bureau field). So a real 3-month window here
// means: sum the current overdue amount only from tradelines that were genuinely
// delinquent within the last 3 months (maxDpdLast3Months > 0, already date-windowed by
// extractRecentDpdSignals) — not the account-summary's all-time current-overdue total,
// and not a closed account's stale balance (mirrors deriveMaxDpdLast3Months's same
// live-accounts-only reasoning).
function deriveOverdueAmountLast3MonthsFromTradelines(creditReport = {}, normalizedTradelines = []) {
  const tradelines = Array.isArray(normalizedTradelines) ? normalizedTradelines : []
  const recentlyDelinquentTradelines = tradelines
    .filter((tradeline) => !tradeline?.isClosed)
    .filter((tradeline) => Number(toNumber(tradeline?.maxDpdLast3Months)) > 0)

  if (recentlyDelinquentTradelines.length) {
    return recentlyDelinquentTradelines.reduce((sum, tradeline) => {
      const overdue = toNumber(tradeline?.overdueAmount) ?? toNumber(tradeline?.currentBalance) ?? 0
      return sum + Math.max(0, overdue)
    }, 0)
  }

  // Bureau history was read and no live tradeline was delinquent in the last 3
  // months, so overdue-in-window is genuinely zero — same reasoning as the DPD signal.
  if (tradelines.length) {
    return 0
  }

  if (creditReport?.noCurrentOverdue === true || creditReport?.goodRepaymentHistoryRecently === true) {
    return 0
  }

  return null
}

// CRIF's PERFORM-ATTRIBUTES block as a plain map, numbers parsed ("1,21,375" -> 121375).
function getPerformAttributeMap(creditReport = {}) {
  const items = Array.isArray(creditReport?.accountSummary?.['PERFORM-ATTRIBUTES'])
    ? creditReport.accountSummary['PERFORM-ATTRIBUTES']
    : []
  const map = {}
  for (const item of items) {
    const key = String(item?.['ATTR-NAME'] || '').trim().toUpperCase()
    if (key) map[key] = item?.['ATTR-VALUE']
  }
  return map
}

const WRITE_OFF_STATUS_KEYWORDS = ['written off', 'written-off', 'write off', 'write-off', 'post write off', 'post-written off', 'loss']

// Bureau-file hygiene counters the v3 global rules read. Each comes from the CRIF summary
// attributes the admin panel already shows (so the BRE sees the same numbers an underwriter
// sees) with a tradeline-based fallback; null when the report carries neither, which the
// rules treat as "skip", never as clean.
function deriveBureauHygieneSignals(creditReport = {}, normalizedTradelines = []) {
  const attrs = getPerformAttributeMap(creditReport)
  const primarySummary = creditReport?.accountSummary?.['PRIMARY-ACCOUNTS-SUMMARY'] || {}
  const hasTradelines = normalizedTradelines.length > 0
  const liveTradelines = normalizedTradelines.filter((tradeline) => !tradeline?.isClosed)

  const writtenOffFromAttr = toNumber(attrs['ALL-TYPES-TRADES-WRITTEN-OFF'])
  const writtenOffFromTradelines = normalizedTradelines.filter((tradeline) => hasStatusKeyword(tradeline?.accountStatus, WRITE_OFF_STATUS_KEYWORDS)).length
  const writtenOffAccountsCount = writtenOffFromAttr !== null
    ? writtenOffFromAttr
    : (hasTradelines ? writtenOffFromTradelines : null)

  // CRIF codes a written-off / loss bucket as 900 or 999 in the worst-DPD attributes.
  const worstDpdCandidates = [
    toNumber(attrs['TOTAL-UNSECURED-WORST-DPD-BUCKET-IN-LAST-2-YEARS']),
    toNumber(attrs['TOTAL-SECURED-WORST-DPD-BUCKET-IN-LAST-2-YEARS']),
    toNumber(attrs['TOTAL-CC-WORST-DPD-BUCKET-IN-LAST-2-YEARS'])
  ].filter((value) => value !== null)
  const worstDpdLast24Months = worstDpdCandidates.length ? Math.max(...worstDpdCandidates) : null

  const overdueFromSummary = toNumber(primarySummary?.['OVERDUE-ACCOUNTS'])
  const overdueFromAttrs = [
    toNumber(attrs['TOTAL-UNSECURED-OVER-DUE-ACCOUNTS']),
    toNumber(attrs['TOTAL-SECURED-OVER-DUE-ACCOUNTS']),
    toNumber(attrs['TOTAL-CC-OVER-DUE-ACCOUNTS'])
  ].filter((value) => value !== null)
  const overdueAccountsCount = overdueFromSummary !== null
    ? overdueFromSummary
    : (overdueFromAttrs.length
      ? overdueFromAttrs.reduce((sum, value) => sum + value, 0)
      : (hasTradelines ? liveTradelines.filter((tradeline) => (toNumber(tradeline?.overdueAmount) || 0) > 0).length : null))

  const delinquentLoansLast12Months = toNumber(attrs['NUMBER-OF-LOANS-DELINQUENT-IN-LAST-12-MONTHS'])
  const enquiriesLast6Months = toNumber(attrs['INQUIRIES-IN-LAST-SIX-MONTHS'])
  const newAccountsFromAttr = toNumber(attrs['NEW-ACCOUNTS-IN-LAST-SIX-MONTHS'])
  const newAccountsLast6Months = newAccountsFromAttr !== null
    ? newAccountsFromAttr
    : (hasTradelines
      ? normalizedTradelines.filter((tradeline) => isWithinMonths(parseFlexibleDate(tradeline?.disbursedDate), 6)).length
      : null)

  // Self-employed applicants who are stacking loans. Occupation comes from the bureau's own file (CRIF
  // EMPLOYMENT-DETAILS), not what the customer typed. Not self-employed (or occupation unknown, e.g. a report
  // cached before this field existed) -> 0, so the rule passes; a missing counter stays null -> rule skipped.
  const bureauOccupation = String(creditReport?.bureauOccupation || '').trim().toUpperCase()
  const isSelfEmployed = /SELF/.test(bureauOccupation)
  const selfEmployedEnquiriesLast6Months = isSelfEmployed ? enquiriesLast6Months : (enquiriesLast6Months === null ? null : 0)
  const selfEmployedNewAccountsLast6Months = isSelfEmployed ? newAccountsLast6Months : (newAccountsLast6Months === null ? null : 0)

  return {
    writtenOffAccountsCount,
    worstDpdLast24Months,
    overdueAccountsCount,
    delinquentLoansLast12Months,
    enquiriesLast6Months,
    newAccountsLast6Months,
    bureauOccupation: bureauOccupation || null,
    selfEmployedEnquiriesLast6Months,
    selfEmployedNewAccountsLast6Months
  }
}

function deriveCrifUnderwritingSignals(creditReport = {}) {
  const normalizedTradelines = Array.isArray(creditReport?.normalizedTradelines) ? creditReport.normalizedTradelines : []
  const bureauHygiene = deriveBureauHygieneSignals(creditReport, normalizedTradelines)
  const activeLoansCount = Number.isFinite(Number(creditReport?.activeLoansCount))
    ? Number(creditReport.activeLoansCount)
    : normalizedTradelines.filter((tradeline) => !tradeline?.isClosed).length

  const paydaySignals = derivePaydayLoanSignals(normalizedTradelines)
  const securedLoanSignals = deriveSecuredLoanSalarySignals(normalizedTradelines)
  const summaryBackedSecuredLoanSignals = deriveSummaryBackedSecuredLoanSalarySignals(creditReport)
  const totalBorrowingLast24Months = normalizedTradelines
    .map((tradeline) => ({
      amount: toNumber(tradeline?.amount),
      eventDate: getTradelineEventDate(tradeline)
    }))
    .filter((item) => item.amount != null && item.amount > 0 && isWithinMonths(item.eventDate, 24))
    .reduce((sum, item) => sum + item.amount, 0) || null

  const primarySummary = creditReport?.accountSummary?.['PRIMARY-ACCOUNTS-SUMMARY'] || {}
  const currentOverdueAmount = toNumber(primarySummary?.['TOTAL-AMT-OVERDUE'])
  // Real 3-month window (see deriveOverdueAmountLast3MonthsFromTradelines) — only counts
  // overdue amount from tradelines genuinely delinquent in the last 3 months, not the
  // account-summary's all-time current-overdue total.
  const overdueAmountLast3Months = deriveOverdueAmountLast3MonthsFromTradelines(creditReport, normalizedTradelines)
  // Kept as the old all-time current-overdue snapshot — still used for display/audit
  // text elsewhere and not fed into any 3-month rule.
  const overdueAmountLast6Months = currentOverdueAmount == null ? (creditReport?.noCurrentOverdue === true ? 0 : null) : currentOverdueAmount

  const settlementLast3Months = normalizedTradelines.filter((tradeline) => {
    const eventDate = getTradelineEventDate(tradeline)
    return isWithinMonths(eventDate, 3) && hasStatusKeyword(tradeline?.accountStatus, ['settled', 'settlement'])
  }).length

  const settlementLast3Years = normalizedTradelines.filter((tradeline) => {
    const eventDate = getTradelineEventDate(tradeline)
    return isWithinMonths(eventDate, 36) && hasStatusKeyword(tradeline?.accountStatus, ['settled', 'settlement'])
  }).length

  const defaultLast3Months = normalizedTradelines.filter((tradeline) => {
    const eventDate = getTradelineEventDate(tradeline)
    return isWithinMonths(eventDate, 3) && hasStatusKeyword(tradeline?.accountStatus, ['default', 'suit filed'])
  }).length

  const writeOffLast3Months = normalizedTradelines.filter((tradeline) => {
    const eventDate = getTradelineEventDate(tradeline)
    return isWithinMonths(eventDate, 3) && hasStatusKeyword(tradeline?.accountStatus, ['written off', 'written-off', 'post write off', 'post-written off'])
  }).length

  const maxDpdLast3Months = deriveMaxDpdLast3Months(creditReport, normalizedTradelines)
  const recentPersonalLoanAmountLast3Months = deriveRecentPersonalLoanAmountLast3Months(normalizedTradelines)
  const activeLoanBasedAmount = deriveActiveLoanAmountSignal(normalizedTradelines)
  const hasBureauLoanSignal = Boolean(
    creditReport?.hasHomeLoan
    || creditReport?.hasCarLoan
    || creditReport?.hasOtherLoan
    || activeLoansCount > 0
    || totalBorrowingLast24Months !== null
    || recentPersonalLoanAmountLast3Months !== null
  )

  const paydayEstimatedSalary = toNumber(paydaySignals.estimatedSalaryFromBureau)
  const securedEstimatedSalary = toNumber(securedLoanSignals.estimatedSalaryFromBureau)
  const summaryBackedSecuredEstimatedSalary = toNumber(summaryBackedSecuredLoanSignals.estimatedSalaryFromBureau)
  const preferredSecuredSignals = securedEstimatedSalary !== null
    ? securedLoanSignals
    : summaryBackedSecuredLoanSignals
  const preferredSecuredEstimatedSalary = securedEstimatedSalary !== null
    ? securedEstimatedSalary
    : summaryBackedSecuredEstimatedSalary
  const useSecuredLoanSignals = preferredSecuredEstimatedSalary !== null
    && (paydayEstimatedSalary === null || preferredSecuredEstimatedSalary > paydayEstimatedSalary)
  const estimatedSalaryFromBureau = useSecuredLoanSignals
    ? preferredSecuredSignals.estimatedSalaryFromBureau
    : paydaySignals.estimatedSalaryFromBureau
  const bureauEstimatedLoanAmount = useSecuredLoanSignals
    ? preferredSecuredSignals.bureauEstimatedLoanAmount
    : paydaySignals.bureauEstimatedLoanAmount

  return {
    cibilScore: creditReport?.creditScore ?? null,
    overdueAmountLast3Months,
    overdueAmountLast6Months,
    settlementLast3Months,
    settlementLast3Years,
    defaultLast3Months,
    writeOffLast3Months,
    estimatedSalaryFromBureau,
    bureauEstimatedLoanAmount,
    totalBorrowingLast24Months,
    recentPersonalLoanAmountLast3Months,
    activeLoansCount,
    hasHomeLoan: Boolean(creditReport?.hasHomeLoan),
    hasCarLoan: Boolean(creditReport?.hasCarLoan),
    hasOtherLoan: Boolean(creditReport?.hasOtherLoan),
    detectedLoanTypes: Array.isArray(creditReport?.detectedLoanTypes) ? creditReport.detectedLoanTypes : [],
    hasBureauLoanSignal,
    maxDpdLast3Months,
    netSurplusIncomeEstimateAmount: activeLoanBasedAmount,
    ...bureauHygiene,
    // Why the bureau gave no score (null when it scored or returned no score block). See services/crifScoreStatus.js.
    bureauNotScoredCode: creditReport?.notScoredCode || null,
    // Repayment record of the small, short loans (payday). Needs the raw tradelines (creditReport.rawTradelines);
    // without them every field is null and the payday ladder reports "no data".
    ...derivePaydayRepaymentSignals(creditReport?.rawTradelines)
  }
}

module.exports = {
  deriveBureauHygieneSignals,
  getRecentCamsSalarySignal,
  deriveCrifUnderwritingSignals,
  deriveAaEmiBounceSignals: buildAaBounceSignals
}
