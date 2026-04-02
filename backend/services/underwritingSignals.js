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
const { analyzeAaSalaryTransactions } = require('../businessRules/salaryRuleEngine')

function parseJsonObjectSafely(value) {
  if (!value) return null
  if (typeof value === 'object') return value
  try {
    return JSON.parse(value)
  } catch (_error) {
    return null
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
            transactionTimestamp: txn.transactionTimestamp || null,
            txnType: String(txn.type || defaultTxnType).trim().toUpperCase() || defaultTxnType,
            amount: txn.amount,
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

async function getRawProcessedDataSalarySignal({
  mobileNumber,
  panNumber,
  queryWebhookDb,
  parseJsonObject
} = {}) {
  const normalizedMobile = String(mobileNumber || '').trim()
  const normalizedPan = String(panNumber || '').trim().toUpperCase()
  if ((!normalizedMobile && !normalizedPan) || typeof queryWebhookDb !== 'function') return null

  const conditions = [`JSON_UNQUOTE(JSON_EXTRACT(payload, '$.purpose')) = 'Processed_Data'`]
  const params = []
  const identityClauses = []

  if (normalizedMobile) {
    identityClauses.push(`JSON_UNQUOTE(JSON_EXTRACT(payload, '$.customerId')) LIKE ?`)
    params.push(`${normalizedMobile}@%`)
  }
  if (normalizedPan) {
    identityClauses.push(`UPPER(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.pan'))) = ?`)
    params.push(normalizedPan)
  }

  if (!identityClauses.length) return null
  conditions.push(`(${identityClauses.join(' OR ')})`)

  try {
    const rows = await queryWebhookDb(
      `SELECT id, payload
       FROM general_webhook_logs
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC, id DESC
       LIMIT 5`,
      params
    )

    for (const row of rows || []) {
      const payload = typeof parseJsonObject === 'function'
        ? (parseJsonObject(row.payload) || row.payload)
        : parseJsonObjectSafely(row.payload)
      if (!payload || typeof payload !== 'object') continue

      const transactions = normalizeProcessedDataTransactionsFromPayload(payload)
      const inferredSalary = analyzeAaSalaryTransactions(transactions)
      if (inferredSalary) {
        return {
          ...inferredSalary,
          salaryDetectionMode: `${inferredSalary.salaryDetectionMode}_RAW_WEBHOOK`,
          confidence: inferredSalary.confidence === 'HIGH' ? 'HIGH' : 'MEDIUM'
        }
      }
    }
  } catch (error) {
    console.error('CAMS Raw Salary Signal Lookup Error:', error.message)
  }

  return null
}

/**
 * Inspect recent AA/CAMS credits and estimate a salary when we find a stable
 * employer-like incoming pattern across at least 3 recent months within a
 * rolling 6-month lookback.
 */
function buildSalaryInferenceFromTransactions(transactions = [], fallbackProfile = null) {
  const inferredSalary = analyzeAaSalaryTransactions(transactions)
  if (inferredSalary) return inferredSalary

  if (fallbackProfile?.salary_amount != null && Number(fallbackProfile.salary_credit_count || 0) >= 3) {
    return {
      monthlySalary: Number(fallbackProfile.salary_amount),
      totalSalary: Number(fallbackProfile.salary_amount),
      salarySource: 'ACCOUNT_AGGREGATOR',
      salaryDetectionMode: 'AA_PROFILE_STABLE_3M',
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
  getLatestCamsSalaryProfile,
  parseJsonObject
} = {}) {
  const profile = latestCamsProfile || await getLatestCamsSalaryProfile({ mobileNumber, panNumber })
  const batchId = Number(profile?.batch_id || 0)

  if (batchId) {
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

      const inferredFromBatch = buildSalaryInferenceFromTransactions((rows || []).map((row) => ({
        transactionTimestamp: row.transaction_timestamp || null,
        txnType: row.txn_type || null,
        amount: row.amount,
        classification: row.classification || null,
        counterParty: row.counter_party || null,
        narration: row.narration || null,
        purpose: row.purpose || null
      })), null)

      if (inferredFromBatch?.monthlySalary != null) {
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
    parseJsonObject
  })
  if (rawWebhookSignal) return rawWebhookSignal

  return buildSalaryInferenceFromTransactions([], profile)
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
