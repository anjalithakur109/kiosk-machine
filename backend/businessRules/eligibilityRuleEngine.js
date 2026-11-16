const { evaluateOfferFromCreditReport, computeAgeYears } = require('./offerRuleEngine')
const FINNCUBE_RULE_SCHEMA_V2 = require('./finncubeRuleEngine.v2.json')
const FINNCUBE_RULE_SCHEMA_V3 = require('./finncubeRuleEngine.v3.json')

const ENGINE_VERSIONS = Object.freeze({
  LEGACY_V1: 'legacy_v1',
  FINNCUBE_V2: 'finncube_v2',
  FINNCUBE_V3: 'finncube_v3'
})

const FINNCUBE_SCHEMAS = Object.freeze({
  [ENGINE_VERSIONS.FINNCUBE_V2]: FINNCUBE_RULE_SCHEMA_V2,
  [ENGINE_VERSIONS.FINNCUBE_V3]: FINNCUBE_RULE_SCHEMA_V3
})

function envString(name, fallback) {
  const value = process.env[name]
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

function envBoolean(name, fallback) {
  const value = process.env[name]
  if (value === null || typeof value === 'undefined' || value === '') return fallback
  return String(value).trim().toLowerCase() === 'true'
}

// v3 is the active engine since 2026-10-16; v2 keeps running as the shadow so the audit log
// shows both decisions. BRE_ENGINE_VERSION=finncube_v2 switches back without a deploy.
const DEFAULT_ACTIVE_ENGINE_VERSION = envString('BRE_ENGINE_VERSION', ENGINE_VERSIONS.FINNCUBE_V3)
const DEFAULT_SHADOW_ENGINE_VERSION = envString('BRE_SHADOW_ENGINE_VERSION', ENGINE_VERSIONS.FINNCUBE_V2)
const DEFAULT_FALLBACK_TO_LEGACY = envBoolean('BRE_V2_FALLBACK_TO_LEGACY', true)
const MIN_VERIFIED_SALARY = 20000
const HOLD_INCOME_PROOF_STATUS = 'HOLD_INCOME_PROOF'

function getFriendlyDecisionReason(decision = {}) {
  const ruleCode = String(decision?.ruleCode || '').trim().toUpperCase()
  const decisionStatus = String(decision?.decisionStatus || '').trim().toUpperCase()

  if (ruleCode === 'PR_INCOME_PATH') {
    return 'We could not confirm enough regular income from the available records to show your final loan offer right now.'
  }

  if (ruleCode === 'NTC_INCOME_PATH') {
    return 'We could not verify regular income from the available records, so we are unable to show your final loan offer right now.'
  }

  if (ruleCode === 'AGE_ABOVE_LIMIT') {
    return 'We are unable to continue because the applicant age is outside the allowed limit.'
  }

  if (ruleCode === 'SP_001') {
    return 'We could not approve this offer band because the verified income did not meet the minimum salary requirement.'
  }

  if (ruleCode === 'SP_002') {
    return 'We found an active loan in the bureau report, so this offer band is not eligible right now.'
  }

  if (ruleCode === 'SP_003') {
    return 'We could not approve this offer band because the bureau report shows a recent settlement history.'
  }

  if (ruleCode === 'SP_004') {
    return 'We could not confirm the required income from the available AA or CRIF records for this offer band.'
  }

  if (ruleCode === 'SP_005') {
    return 'Insufficient salary history. Minimum 2 months of continuous salary credits are required to establish job stability.'
  }

  if (ruleCode === 'INCOME_PROOF_REQUIRED' || decisionStatus === HOLD_INCOME_PROOF_STATUS) {
    return 'We could not verify a salary from the bank data shared. Upload a salary slip or link the account where your salary is credited to continue.'
  }

  if (ruleCode === 'THIN_SALARY_REVIEW') {
    return 'Only one salary credit was found in the linked account, so our team will review your application manually.'
  }

  if (ruleCode === 'BUREAU_INCOME_REVIEW') {
    return 'Your income was estimated from the bureau report, so our team will review your application manually.'
  }

  if (ruleCode === 'AGE_OUT_OF_RANGE') {
    return 'We are unable to continue because the applicant age is outside the allowed limit.'
  }

  if (ruleCode === 'PRIOR_LOAN_DPD_30') {
    return 'A previous Finncube loan ran more than 30 days past due in the last 6 months, so a new loan cannot be offered yet.'
  }

  if (ruleCode === 'DPD_3M_OVER_60' || ruleCode === 'LOSS_BUCKET_24M' || ruleCode === 'WRITE_OFF_2_PLUS' || ruleCode === 'OVERDUE_ACCOUNTS_OVER_5') {
    return 'Your bureau report shows serious repayment problems on existing loans (written-off, heavily overdue or long-delinquent accounts), so we cannot offer a loan right now.'
  }

  if (['DPD_3M_21_60', 'WRITE_OFF_ANY', 'WORST_DPD_24M_OVER_90', 'OVERDUE_ACCOUNTS_OVER_2', 'DELINQUENT_12M_OVER_5', 'ENQUIRIES_6M_10_PLUS', 'NEW_ACCOUNTS_6M_10_PLUS'].includes(ruleCode)) {
    return 'Your bureau report shows recent repayment stress or heavy credit activity, so our team will review your application manually.'
  }

  if (decisionStatus === 'INSUFFICIENT_DATA') {
    return 'We need a little more verified information before we can show your final loan offer.'
  }

  if (decisionStatus === 'MANUAL_REVIEW') {
    return 'Your application needs a manual underwriting review before a final offer can be shown.'
  }

  if (decision?.approved) {
    return 'Your offer has been prepared based on the verified information available with us.'
  }

  return 'We could not approve an offer after reviewing the available information.'
}

function attachDisplayReason(decision) {
  if (!decision || typeof decision !== 'object') return decision
  return {
    ...decision,
    displayReason: decision.displayReason || getFriendlyDecisionReason(decision)
  }
}

function toNumber(value) {
  if (value === null || typeof value === 'undefined' || value === '') return null
  const numeric = Number(String(value).replace(/[^\d.-]/g, ''))
  return Number.isFinite(numeric) ? numeric : null
}

function isMissing(value) {
  if (value === null || typeof value === 'undefined') return true
  if (typeof value === 'string') return value.trim() === ''
  if (typeof value === 'number') return !Number.isFinite(value)
  return false
}

function roundDownToNearest(amount, nearest) {
  const numericAmount = toNumber(amount)
  const numericNearest = toNumber(nearest)
  if (!Number.isFinite(numericAmount) || !Number.isFinite(numericNearest) || numericNearest <= 0) return 0
  return Math.floor(numericAmount / numericNearest) * numericNearest
}

function applyLoanAmountConstraints(amount, approvalPolicy = {}, schema = {}) {
  const roundedAmount = roundDownToNearest(amount, schema?.globalPolicies?.roundingPolicy?.nearest || 1000)
  const minimumAmount = toNumber(approvalPolicy.minLoanAmount)

  if (minimumAmount === null) {
    return roundedAmount
  }

  return Math.max(roundedAmount, minimumAmount)
}

function getFieldValue(payload, field) {
  if (!field) return null
  return String(field)
    .split('.')
    .reduce((current, key) => (current && typeof current === 'object' ? current[key] : null), payload)
}

function compareValues(actual, operator, expected) {
  if (operator === 'IN') {
    const actualValue = String(actual || '').trim().toUpperCase()
    const expectedValues = Array.isArray(expected) ? expected.map((item) => String(item || '').trim().toUpperCase()) : []
    return expectedValues.includes(actualValue)
  }

  if (operator === 'BETWEEN') {
    const numericValue = toNumber(actual)
    const bounds = Array.isArray(expected) ? expected.map(toNumber) : []
    if (numericValue === null || bounds.length !== 2 || bounds.some((bound) => bound === null)) return false
    return numericValue >= bounds[0] && numericValue <= bounds[1]
  }

  const numericActual = toNumber(actual)
  const numericExpected = toNumber(expected)
  if (numericActual === null || numericExpected === null) {
    if (operator === '==') return String(actual) === String(expected)
    return false
  }

  if (operator === '==') return numericActual === numericExpected
  if (operator === '>=') return numericActual >= numericExpected
  if (operator === '>') return numericActual > numericExpected
  if (operator === '<=') return numericActual <= numericExpected
  if (operator === '<') return numericActual < numericExpected
  return false
}

function normalizeMissingDataBehavior(value, fallback = 'INSUFFICIENT_DATA') {
  const normalized = String(value || fallback).trim().toUpperCase()
  if (normalized === 'SKIP_METHOD') return 'SKIP_METHOD'
  if (normalized === 'SKIP_RULE') return 'SKIP_RULE'
  if (normalized === 'DECLINE') return 'DECLINE'
  return 'INSUFFICIENT_DATA'
}

function describeRuleFailure(rule, actualValue) {
  const ruleCode = String(rule?.code || '').trim().toUpperCase()
  const operator = String(rule?.operator || '').trim().toUpperCase()
  const expectedValue = rule?.value
  const fieldLabel = String(rule?.field || 'field').trim()

  if (ruleCode === 'SP_002') {
    const activeLoansCount = toNumber(actualValue)
    const resolvedCount = Number.isFinite(activeLoansCount) ? activeLoansCount : actualValue
    return `Active loans found in bureau report: ${resolvedCount}. This offer band requires no active loans.`
  }

  if (ruleCode === 'SP_004') {
    return 'Salary could not be verified from the available AA or CRIF income records for this offer band.'
  }

  if (operator === '==') {
    return `Rule ${rule?.code || fieldLabel} failed because ${fieldLabel} was ${actualValue}, expected ${expectedValue}.`
  }

  if (['>=', '>', '<=', '<'].includes(operator)) {
    return `Rule ${rule?.code || fieldLabel} failed because ${fieldLabel} was ${actualValue}, required ${operator} ${expectedValue}.`
  }

  if (operator === 'IN') {
    const expectedItems = Array.isArray(expectedValue) ? expectedValue.join(', ') : String(expectedValue || '')
    return `Rule ${rule?.code || fieldLabel} failed because ${fieldLabel} was ${actualValue}, expected one of: ${expectedItems}.`
  }

  return rule?.description || `Rule ${rule?.code || fieldLabel} failed`
}

function evaluateRule(rule, snapshot, fallbackMissingDataBehavior) {
  const actualValue = getFieldValue(snapshot, rule.field)
  const missingDataBehavior = normalizeMissingDataBehavior(rule.missingDataBehavior, fallbackMissingDataBehavior)
  const baseReason = {
    code: rule.code,
    message: rule.description || `Rule ${rule.code} failed`,
    field: rule.field || null
  }

  if (isMissing(actualValue)) {
    if (missingDataBehavior === 'SKIP_RULE') {
      return {
        passed: true,
        outcome: 'SKIP_RULE',
        reason: {
          ...baseReason,
          category: 'SKIPPED',
          message: `${baseReason.message} Skipped, missing field: ${rule.field || 'unknown'}`
        }
      }
    }

    return {
      passed: false,
      outcome: missingDataBehavior,
      reason: {
        ...baseReason,
        category: 'INSUFFICIENT_DATA',
        message: `${baseReason.message} Missing field: ${rule.field || 'unknown'}`
      }
    }
  }

  if (compareValues(actualValue, rule.operator, rule.value)) {
    return {
      passed: true,
      outcome: 'PASS',
      reason: {
        ...baseReason,
        category: 'MATCH'
      }
    }
  }

  const failureBehavior = String(rule?.failureBehavior || 'DECLINE').trim().toUpperCase()
  const requiresManualReview = failureBehavior === 'MANUAL_REVIEW'
  return {
    passed: false,
    outcome: requiresManualReview ? 'MANUAL_REVIEW' : 'DECLINE',
    reason: {
      ...baseReason,
      category: requiresManualReview ? 'MANUAL_REVIEW' : 'RULE_FAIL',
      message: describeRuleFailure(rule, actualValue)
    }
  }
}

function matchesScoreBand(score, scoreBand) {
  const numericScore = toNumber(score)
  const type = String(scoreBand?.type || '').trim().toUpperCase()

  if (type === 'NO_HIT_OR_NEW_TO_CREDIT') {
    return numericScore === null || numericScore <= 0
  }
  if (numericScore === null) return false
  if (type === 'CIBIL_RANGE') {
    return numericScore >= Number(scoreBand.min) && numericScore <= Number(scoreBand.max)
  }
  if (type === 'CIBIL_GT') {
    return numericScore > Number(scoreBand.minExclusive)
  }
  return false
}

function findMatchedSegment(schema, snapshot) {
  return (schema?.segments || []).find((segment) => matchesScoreBand(snapshot.cibilScore, segment.scoreBand)) || null
}

function evaluateAmountMethod(method, snapshot, schema) {
  const fallbackMissingDataBehavior = schema?.globalPolicies?.defaultMissingDataBehavior || 'INSUFFICIENT_DATA'
  const methodRules = Array.isArray(method.eligibilityRules) ? method.eligibilityRules : []
  const ruleFailures = []

  for (const rule of methodRules) {
    const evaluation = evaluateRule(rule, snapshot, fallbackMissingDataBehavior)
    if (!evaluation.passed) {
      ruleFailures.push(evaluation.reason)
      return {
        eligible: false,
        skipped: true,
        methodCode: method.code,
        reasons: ruleFailures
      }
    }
  }

  const fieldValue = getFieldValue(snapshot, method.field)
  const numericFieldValue = toNumber(fieldValue)
  if (numericFieldValue === null) {
    return {
      eligible: false,
      skipped: true,
      methodCode: method.code,
      reasons: [{
        code: method.code,
        message: `Amount method ${method.code} skipped because ${method.field} is missing`,
        field: method.field || null,
        category: 'METHOD_SKIP'
      }]
    }
  }

  if (Number.isFinite(Number(method.minFieldValue)) && numericFieldValue < Number(method.minFieldValue)) {
    return {
      eligible: false,
      skipped: true,
      methodCode: method.code,
      reasons: [{
        code: method.code,
        message: `Amount method ${method.code} skipped because ${method.field} is below minimum threshold`,
        field: method.field || null,
        category: 'METHOD_SKIP'
      }]
    }
  }

  let amount = numericFieldValue
  if (String(method.type || '').trim().toUpperCase() === 'PERCENT_OF_FIELD') {
    amount = numericFieldValue * Number(method.multiplier || 0)
  }
  if (Number.isFinite(Number(method.cap))) {
    amount = Math.min(amount, Number(method.cap))
  }

  if (!(amount > 0)) {
    return {
      eligible: false,
      skipped: true,
      methodCode: method.code,
      reasons: [{
        code: method.code,
        message: `Amount method ${method.code} returned a non-positive amount`,
        field: method.field || null,
        category: 'METHOD_SKIP'
      }]
    }
  }

  return {
    eligible: true,
    skipped: false,
    methodCode: method.code,
    amount,
    reasons: [{
      code: method.code,
      message: `Amount method ${method.code} produced an eligible amount`,
      field: method.field || null,
      category: 'MATCH'
    }]
  }
}

function resolveApprovedAmount(segment, snapshot, schema) {
  const approvalPolicy = segment?.approvalPolicy || {}
  const type = String(approvalPolicy.type || '').trim().toUpperCase()
  const selection = String(approvalPolicy.selection || 'LOWEST_POSITIVE_ELIGIBLE_AMOUNT').trim().toUpperCase()
  const roundingNearest = schema?.globalPolicies?.roundingPolicy?.nearest || 1000

  if (type === 'FIXED_AMOUNT') {
    return {
      amount: applyLoanAmountConstraints(approvalPolicy.loanAmount, approvalPolicy, schema),
      calculation: 'FIXED_AMOUNT'
    }
  }

  if (type === 'SALARY_LINKED_CAPPED') {
    const salaryValue = toNumber(getFieldValue(snapshot, approvalPolicy.salaryField))
    if (salaryValue === null) {
      return {
        amount: null,
        calculation: 'SALARY_LINKED_CAPPED',
        reasons: [{
          code: 'AMOUNT_INPUT_MISSING',
          message: `Salary field ${approvalPolicy.salaryField} is required for amount calculation`,
          field: approvalPolicy.salaryField,
          category: 'INSUFFICIENT_DATA'
        }]
      }
    }
    const configuredCap = toNumber(approvalPolicy.maxLoanAmount)
    const rawAmount = configuredCap === null
      ? salaryValue * Number(approvalPolicy.multiplier || 0)
      : Math.min(salaryValue * Number(approvalPolicy.multiplier || 0), configuredCap)
    return {
      amount: applyLoanAmountConstraints(rawAmount, approvalPolicy, schema),
      calculation: 'SALARY_LINKED_CAPPED'
    }
  }

  if (type === 'MULTI_METHOD_DYNAMIC') {
    const methods = Array.isArray(segment.amountMethods) ? segment.amountMethods : []
    const methodOutcomes = methods.map((method) => evaluateAmountMethod(method, snapshot, schema))
    const eligibleSalaryAmounts = methods
      .map((method, index) => ({
        method,
        outcome: methodOutcomes[index]
      }))
      .filter(({ method, outcome }) => {
        if (!outcome?.eligible || !Number.isFinite(Number(outcome.amount))) return false
        const field = String(method?.field || '').trim().toLowerCase()
        return field === 'monthlysalary' || field === 'totalsalary'
      })
      .map(({ outcome }) => Number(outcome.amount))

    if (selection === 'PREFER_SALARY_ELIGIBLE_AMOUNT' && eligibleSalaryAmounts.length) {
      return {
        amount: applyLoanAmountConstraints(eligibleSalaryAmounts[0], approvalPolicy, schema),
        calculation: 'MULTI_METHOD_DYNAMIC',
        reasons: methodOutcomes.flatMap((item) => item.reasons || [])
      }
    }

    const eligibleAmounts = methodOutcomes
      .filter((item) => item.eligible && Number.isFinite(Number(item.amount)))
      .map((item) => Number(item.amount))

    if (!eligibleAmounts.length) {
      const reasons = methodOutcomes.flatMap((item) => item.reasons || [])
      return {
        amount: null,
        calculation: 'MULTI_METHOD_DYNAMIC',
        reasons: reasons.length ? reasons : [{
          code: 'NO_AMOUNT_METHOD_ELIGIBLE',
          message: 'No dynamic amount methods produced an eligible amount',
          field: null,
          category: 'INSUFFICIENT_DATA'
        }]
      }
    }

    let selectedAmount
    if (selection === 'AVERAGE_POSITIVE_ELIGIBLE_AMOUNT') {
      selectedAmount = eligibleAmounts.reduce((sum, amount) => sum + amount, 0) / eligibleAmounts.length
    } else {
      selectedAmount = Math.min(...eligibleAmounts)
    }
    const rawAmount = Math.min(
      selectedAmount,
      Number(approvalPolicy.maxLoanAmount || Number.MAX_SAFE_INTEGER)
    )

    return {
      amount: applyLoanAmountConstraints(rawAmount, approvalPolicy, schema),
      calculation: 'MULTI_METHOD_DYNAMIC',
      reasons: methodOutcomes.flatMap((item) => item.reasons || [])
    }
  }

  return {
    amount: null,
    calculation: type || 'UNKNOWN',
    reasons: [{
      code: 'UNSUPPORTED_APPROVAL_POLICY',
      message: `Unsupported approval policy: ${type || 'unknown'}`,
      field: null,
      category: 'RULE_FAIL'
    }]
  }
}

// Income gates that v2 hard-coded; v3 drives them from schema.globalPolicies.incomePolicy.
// Defaults reproduce the v2 behaviour exactly (decline on missing salary, decline on a single
// salary credit, no bureau income fallback).
function resolveIncomePolicy(schema) {
  const policy = schema?.globalPolicies?.incomePolicy || {}
  const bureau = policy.bureauIncomeFallback || {}
  const thin = policy.thinSalary || {}
  return {
    minVerifiedSalary: toNumber(policy.minVerifiedSalary) ?? MIN_VERIFIED_SALARY,
    missingSalaryBehavior: String(policy.missingSalaryBehavior || 'DECLINE').trim().toUpperCase(),
    bureauIncomeFallback: {
      enabled: Boolean(bureau.enabled),
      minEstimatedSalary: toNumber(bureau.minEstimatedSalary) ?? MIN_VERIFIED_SALARY,
      minCibilScore: toNumber(bureau.minCibilScore) ?? 600,
      cap: toNumber(bureau.cap)
    },
    thinSalary: {
      enabled: Boolean(thin.enabled),
      minCreditsLast3Months: toNumber(thin.minCreditsLast3Months) ?? 2,
      verifiedIfMonthsWithCredit: toNumber(thin.verifiedIfMonthsWithCredit) ?? 2,
      minCibilScore: toNumber(thin.minCibilScore) ?? 600,
      maxDpdLast3Months: toNumber(thin.maxDpdLast3Months) ?? 20,
      maxOverdueAmountLast3Months: toNumber(thin.maxOverdueAmountLast3Months) ?? 50000,
      cap: toNumber(thin.cap)
    }
  }
}

function hasBureauLoanSignal(snapshot = {}) {
  return Boolean(
    snapshot.hasBureauLoanSignal
    || snapshot.hasHomeLoan
    || snapshot.hasCarLoan
    || snapshot.hasOtherLoan
    || (toNumber(snapshot.activeLoansCount) || 0) > 0
    || toNumber(snapshot.totalBorrowingLast24Months) !== null
    || toNumber(snapshot.recentPersonalLoanAmountLast3Months) !== null
  )
}

function buildPricing(segment, schema) {
  return {
    interestType: 'PER_DAY',
    interestPerDay: segment?.pricing?.interestPerDay ?? null,
    processingFeePercent: segment?.pricing?.processingFeePercent ?? null,
    gstApplicable: segment
      ? Boolean(segment?.pricing?.gstApplicable)
      : Boolean(schema?.globalPolicies?.gstApplicableOnProcessingFee)
  }
}

function buildNonApprovedDecision({ engineVersion, schema, segment = null, decisionStatus, ruleCode, reason, reasons, flags = [], checks = {} }) {
  return {
    engineVersion,
    approved: false,
    decisionStatus,
    amount: 0,
    offeredAmount: 0,
    ruleCode,
    reason,
    segmentCode: segment?.segmentCode || null,
    productCode: segment?.productCode || null,
    pricing: buildPricing(segment, schema),
    maxTenureDays: segment?.approvalPolicy?.maxTenureDays || schema?.globalPolicies?.maxTenureDays || null,
    reasons,
    flags,
    checks
  }
}

// Overdue on the bureau file lowers the salary ratio of the exposure ladder. Each tier is
// { code, ratio, description, conditions: [{ field, operator, value }] } and matches when ANY of its
// conditions holds on the snapshot (a missing field never matches). The lowest matching ratio wins;
// null when nothing matches, so a clean file keeps the base ratio.
function resolveOverdueSalaryRatioTier(tiers, snapshot) {
  let best = null
  for (const tier of Array.isArray(tiers) ? tiers : []) {
    const ratio = toNumber(tier?.ratio)
    if (ratio === null || ratio <= 0) continue
    const matched = (Array.isArray(tier.conditions) ? tier.conditions : []).some((condition) => {
      const actual = getFieldValue(snapshot, condition.field)
      return !isMissing(actual) && compareValues(actual, condition.operator, condition.value)
    })
    if (matched && (best === null || ratio < best.ratio)) {
      best = { code: tier.code || 'OVERDUE_SALARY_RATIO', ratio, description: tier.description || 'overdue on the bureau file' }
    }
  }
  return best
}

// Payday ladder: a customer who has repaid many small, short loans cleanly earns exposure-ladder steps even
// though none of those loans were ours. It only ever raises the ladder cap of a band that already approved:
// a hard decline never reaches it. SHADOW (the default) reports what it would do and changes nothing; LIVE
// applies the steps. Every blocker is named so the thresholds can be tuned from the audit log.
function evaluatePaydayLadder(policy, snapshot) {
  if (!policy || !policy.enabled) return null
  const mode = String(policy.mode || 'SHADOW').toUpperCase() === 'LIVE' ? 'LIVE' : 'SHADOW'
  const minCleanRepaid = toNumber(policy.minCleanRepaid) ?? 10
  const minCleanRate = toNumber(policy.minCleanRate) ?? 0.95
  const loansPerStep = Math.max(1, toNumber(policy.loansPerStep) ?? 5)
  const maxSteps = Math.max(0, toNumber(policy.maxSteps) ?? 2)
  const maxActiveSmallLoans = toNumber(policy.maxActiveSmallLoans)

  const cleanRepaid = toNumber(snapshot.paydayCleanRepaidCount)
  const cleanRate = toNumber(snapshot.paydayCleanRate)
  const activeSmallLoans = toNumber(snapshot.activeSmallLoansCount)
  const blockedBy = []
  if (cleanRepaid === null) {
    blockedBy.push('NO_PAYDAY_HISTORY_DATA')
  } else {
    if (cleanRepaid < minCleanRepaid) blockedBy.push('TOO_FEW_CLEAN_PAYDAY_LOANS')
    if (cleanRate === null || cleanRate < minCleanRate) blockedBy.push('PAYDAY_CLEAN_RATE_LOW')
    if ((toNumber(snapshot.paydayRecentLateCount) || 0) > 0) blockedBy.push('RECENT_PAYDAY_LATE')
    if (maxActiveSmallLoans !== null && activeSmallLoans !== null && activeSmallLoans > maxActiveSmallLoans) blockedBy.push('TOO_MANY_ACTIVE_SMALL_LOANS')
    if ((toNumber(snapshot.overdueAmountLast3Months) || 0) > 0 || (toNumber(snapshot.overdueAccountsCount) || 0) > 0) blockedBy.push('OVERDUE_ON_FILE')
  }
  const eligible = blockedBy.length === 0
  return {
    mode,
    eligible,
    steps: eligible ? Math.min(maxSteps, Math.floor(cleanRepaid / loansPerStep)) : 0,
    blockedBy,
    cleanRepaid,
    cleanRate,
    activeSmallLoans,
    // Relaxed bureau salary estimate (no 45-day gap needed). Reported only; never used in a decision.
    estimatedSalaryRelaxed: toNumber(snapshot.paydayEstimatedSalaryRelaxed)
  }
}

// Ticket caps applied after the band has produced its own amount: schema capRules (for example
// the 600-700 thin-file cap), the thin-salary / bureau-income caps, and the exposure ladder
// (first-loan cap per band, salary ratio, step-up per loan closed on time). Returns the capped
// amount plus the reasons that explain each cap for the audit log.
function applyExposureCaps({ amount, segment, snapshot, schema, flags, incomePolicy, paydayShadowPass = false }) {
  const approvalPolicy = segment?.approvalPolicy || {}
  const roundingNearest = schema?.globalPolicies?.roundingPolicy?.nearest || 1000
  const minimumAmount = toNumber(approvalPolicy.minLoanAmount) ?? 0
  const fallbackMissingDataBehavior = schema?.globalPolicies?.defaultMissingDataBehavior || 'INSUFFICIENT_DATA'
  const reasons = []
  const caps = []
  let capped = Number(amount)

  const applyCap = (code, cap, message) => {
    const numericCap = toNumber(cap)
    if (numericCap === null || numericCap <= 0) return
    caps.push({ code, cap: numericCap })
    if (capped > numericCap) {
      capped = numericCap
      reasons.push({ code, message, field: null, category: 'CAP' })
    }
  }

  for (const rule of Array.isArray(approvalPolicy.capRules) ? approvalPolicy.capRules : []) {
    const evaluation = evaluateRule({ ...rule, missingDataBehavior: rule.missingDataBehavior || 'SKIP_RULE' }, snapshot, fallbackMissingDataBehavior)
    // A cap rule "matches" when its condition holds (the opposite of a mandatory rule passing).
    if (evaluation.outcome === 'PASS') {
      applyCap(rule.code, rule.cap, rule.description || `Ticket capped by ${rule.code}`)
    }
  }

  if (flags.includes('THIN_SALARY')) {
    applyCap('THIN_SALARY_CAP', incomePolicy.thinSalary.cap, 'Single salary credit on file: ticket capped')
  }
  if (flags.includes('BUREAU_INCOME')) {
    applyCap('BUREAU_INCOME_CAP', incomePolicy.bureauIncomeFallback.cap, 'Income estimated from bureau report: ticket capped')
  }

  const ladder = schema?.globalPolicies?.exposureLadder || {}
  let exposure = null
  if (ladder.enabled) {
    const salary = toNumber(snapshot.monthlySalary ?? snapshot.totalSalary)
    // Overdue on the bureau file lowers the salary ratio (never raises it): the lowest matching tier wins.
    const overdueTier = resolveOverdueSalaryRatioTier(ladder.overdueSalaryRatios, snapshot)
    const bandMax = toNumber(approvalPolicy.maxLoanAmount)
    // The first loan starts at the band's flat firstLoanCap, but a band can also give a share of verified salary
    // (approvalPolicy.firstLoanSalaryRatio), up to the band maximum: a flat 10,000 is far below what a 1.8 lakh
    // salary and a 720 score deserve. A file with overdue keeps the flat cap.
    const firstLoanFlatCap = toNumber(approvalPolicy.firstLoanCap)
    const firstLoanSalaryRatio = toNumber(approvalPolicy.firstLoanSalaryRatio)
    let firstLoanCap = firstLoanFlatCap
    if (firstLoanFlatCap !== null && firstLoanSalaryRatio !== null && firstLoanSalaryRatio > 0 && salary !== null && salary > 0 && !overdueTier) {
      const salaryBased = roundDownToNearest(salary * firstLoanSalaryRatio, roundingNearest)
      firstLoanCap = Math.max(firstLoanFlatCap, bandMax !== null ? Math.min(bandMax, salaryBased) : salaryBased)
    }
    const stepMultiplier = toNumber(ladder.stepMultiplier) ?? 1.5
    const salaryRatio = toNumber(ladder.salaryRatio)
    const priorStepUps = Math.max(0, Math.floor(toNumber(snapshot.priorLoansClosedOnTime) || 0))
    const payday = paydayShadowPass ? null : evaluatePaydayLadder(schema?.globalPolicies?.paydayLadder, snapshot)
    const stepUps = payday && payday.mode === 'LIVE' ? Math.max(priorStepUps, payday.steps) : priorStepUps
    let ladderCap = firstLoanCap
    if (ladderCap !== null) {
      for (let step = 0; step < stepUps; step += 1) {
        ladderCap = roundDownToNearest(ladderCap * stepMultiplier, roundingNearest)
        if (bandMax !== null && ladderCap >= bandMax) { ladderCap = bandMax; break }
      }
      if (bandMax !== null) ladderCap = Math.min(ladderCap, bandMax)
      applyCap('EXPOSURE_LADDER', ladderCap, stepUps > 0
        ? `Ticket capped by the exposure ladder after ${stepUps} loan(s) closed on time${stepUps > priorStepUps ? ' (incl. payday-loan repayment record)' : ''}`
        : 'First loan: ticket capped by the exposure ladder')
    }
    let salaryCap = null
    const appliedRatio = overdueTier && (salaryRatio === null || overdueTier.ratio < salaryRatio) ? overdueTier.ratio : salaryRatio
    if (appliedRatio !== null && salary !== null && salary > 0) {
      salaryCap = roundDownToNearest(salary * appliedRatio, roundingNearest)
      applyCap(
        overdueTier && appliedRatio === overdueTier.ratio ? overdueTier.code : 'SALARY_RATIO_CAP',
        salaryCap,
        overdueTier && appliedRatio === overdueTier.ratio
          ? `Ticket capped at ${Math.round(appliedRatio * 100)}% of verified monthly salary: ${overdueTier.description}`
          : `Ticket capped at ${Math.round(appliedRatio * 100)}% of verified monthly salary`
      )
    }
    let paydayReport = null
    if (payday) {
      paydayReport = { ...payday }
      if (payday.mode === 'SHADOW' && payday.eligible && payday.steps > 0) {
        // What the amount would be if the steps were applied (same caps, one more pass; never recurses again).
        paydayReport.shadowAmount = applyExposureCaps({
          amount, segment, schema, flags, incomePolicy,
          snapshot: { ...snapshot, priorLoansClosedOnTime: Math.max(priorStepUps, payday.steps) },
          paydayShadowPass: true
        }).amount
      }
    }
    exposure = {
      payday: paydayReport,
      firstLoanCap, firstLoanFlatCap, stepUps, ladderCap, salaryCap, bandMax,
      salaryRatio: appliedRatio,
      overdueRatioCode: overdueTier && appliedRatio === overdueTier.ratio ? overdueTier.code : null
    }
  }

  capped = roundDownToNearest(capped, roundingNearest)
  if (minimumAmount > 0 && capped < minimumAmount) capped = minimumAmount

  return { amount: capped, reasons, caps, exposure }
}

function evaluateFinncubeSchema(inputSnapshot, schema = FINNCUBE_RULE_SCHEMA_V2) {
  const engineVersion = String(schema?.metadata?.engineVersion || ENGINE_VERSIONS.FINNCUBE_V2).trim() || ENGINE_VERSIONS.FINNCUBE_V2
  // Work on a copy: the bureau income fallback fills salary fields the band rules then read.
  const snapshot = { ...(inputSnapshot || {}) }
  // A real bureau score only: no-hit / new-to-credit applicants arrive as null or 0 and must not trip
  // score-floor rules, which are written against this field so they SKIP for them.
  const bureauScore = toNumber(snapshot.cibilScore)
  snapshot.scoredCibilScore = bureauScore !== null && bureauScore > 0 ? bureauScore : null
  // The live-loan ceiling is for scored borrowers. A genuine no-score applicant is routed to the new-to-credit
  // band by design, so the tradeline count never blocks them. The exception: CRIF itself leaves a file unscored
  // when it holds more than 50 active accounts, which is the opposite of new-to-credit, so the ceiling applies.
  const activeLoans = toNumber(snapshot.activeLoansCount)
  const unscoredBecauseTooManyActive = snapshot.scoredCibilScore === null && snapshot.bureauNotScoredCode === 'MORE_THAN_50_ACTIVE'
  snapshot.scoredActiveLoansCount = snapshot.scoredCibilScore !== null
    ? activeLoans
    : (unscoredBecauseTooManyActive ? Math.max(activeLoans ?? 0, 51) : null)
  const incomePolicy = resolveIncomePolicy(schema)
  const flags = []
  const fallbackMissingDataBehavior = schema?.globalPolicies?.defaultMissingDataBehavior || 'INSUFFICIENT_DATA'
  const scoreChecks = () => ({ score: toNumber(snapshot.cibilScore), matchedSegmentCode: null })

  // Global rules (age, prior-loan delinquency) run before anything band-specific.
  const globalEvaluations = (Array.isArray(schema?.globalRules) ? schema.globalRules : [])
    .map((rule) => evaluateRule(rule, snapshot, fallbackMissingDataBehavior))
  const globalHardFailures = globalEvaluations.filter((item) => !item.passed && item.outcome === 'DECLINE')
  const allGlobalReviewFailures = globalEvaluations.filter((item) => !item.passed && item.outcome === 'MANUAL_REVIEW')
  const globalInsufficient = globalEvaluations.filter((item) => !item.passed && item.outcome !== 'DECLINE' && item.outcome !== 'MANUAL_REVIEW')
  // reviewHandling.mode AUTO_CAP: nothing goes to a person. A rule that would have asked for manual
  // review instead lets the loan through at a fixed small ticket (first loan only); hard declines
  // keep declining. Schemas without the policy (v2) behave exactly as before.
  const reviewHandling = schema?.globalPolicies?.reviewHandling || null
  const autoReviewCap = reviewHandling?.mode === 'AUTO_CAP' && toNumber(reviewHandling.cap) > 0
  const autoReviewReasons = []
  const globalReviewFailures = autoReviewCap ? [] : allGlobalReviewFailures
  if (autoReviewCap && !globalHardFailures.length) {
    autoReviewReasons.push(...allGlobalReviewFailures.map((item) => item.reason))
  }
  if (globalHardFailures.length || globalReviewFailures.length || globalInsufficient.length) {
    const failures = globalHardFailures.length ? globalHardFailures : (globalReviewFailures.length ? globalReviewFailures : globalInsufficient)
    const decisionStatus = globalHardFailures.length ? 'DECLINED' : (globalReviewFailures.length ? 'MANUAL_REVIEW' : 'INSUFFICIENT_DATA')
    return buildNonApprovedDecision({
      engineVersion,
      schema,
      decisionStatus,
      ruleCode: failures[0].reason.code,
      reason: getFriendlyDecisionReason({ ruleCode: failures[0].reason.code, decisionStatus }) || failures[0].reason.message,
      reasons: failures.map((item) => item.reason),
      flags,
      checks: scoreChecks()
    })
  }

  let monthlySalary = toNumber(snapshot?.monthlySalary ?? snapshot?.totalSalary)
  if (monthlySalary === null) {
    const bureau = incomePolicy.bureauIncomeFallback
    const estimatedSalary = toNumber(snapshot.estimatedSalaryFromBureau)
    const cibilScore = toNumber(snapshot.cibilScore)
    if (
      bureau.enabled
      && estimatedSalary !== null
      && estimatedSalary >= bureau.minEstimatedSalary
      && cibilScore !== null
      && cibilScore >= bureau.minCibilScore
      && hasBureauLoanSignal(snapshot)
    ) {
      snapshot.monthlySalary = estimatedSalary
      snapshot.totalSalary = estimatedSalary
      snapshot.salarySource = 'CRIF_REPORT'
      snapshot.salaryDetectionMode = snapshot.salaryDetectionMode || 'BUREAU_SALARY_ESTIMATE'
      Object.assign(snapshot, deriveIncomeValidationStatus(snapshot))
      monthlySalary = estimatedSalary
      flags.push('BUREAU_INCOME')
    } else if (incomePolicy.missingSalaryBehavior === HOLD_INCOME_PROOF_STATUS) {
      return buildNonApprovedDecision({
        engineVersion,
        schema,
        decisionStatus: HOLD_INCOME_PROOF_STATUS,
        ruleCode: 'INCOME_PROOF_REQUIRED',
        reason: getFriendlyDecisionReason({ ruleCode: 'INCOME_PROOF_REQUIRED' }),
        reasons: [{
          code: 'INCOME_PROOF_REQUIRED',
          message: 'No salary credit was verified from AA data and no bureau income estimate qualifies; the customer can upload a salary slip or link another account.',
          field: 'monthlySalary',
          category: 'HOLD'
        }],
        flags,
        checks: scoreChecks()
      })
    } else {
      return buildNonApprovedDecision({
        engineVersion,
        schema,
        decisionStatus: 'DECLINED',
        ruleCode: 'SP_004',
        reason: getFriendlyDecisionReason({ ruleCode: 'SP_004' }),
        reasons: [{
          code: 'SP_004',
          message: 'Salary could not be verified from the available AA or CRIF income records for this offer band.',
          field: 'monthlySalary',
          category: 'RULE_FAIL'
        }],
        flags,
        checks: scoreChecks()
      })
    }
  }

  if (monthlySalary < incomePolicy.minVerifiedSalary) {
    return buildNonApprovedDecision({
      engineVersion,
      schema,
      decisionStatus: 'DECLINED',
      ruleCode: 'SP_001',
      reason: getFriendlyDecisionReason({ ruleCode: 'SP_001' }),
      reasons: [{
        code: 'SP_001',
        message: 'We could not approve this offer band because the verified income did not meet the minimum salary requirement.',
        field: 'monthlySalary',
        category: 'RULE_FAIL'
      }],
      flags,
      checks: { ...scoreChecks(), monthlySalary }
    })
  }

  const salaryCreditCount = toNumber(snapshot.salaryCreditCountLast3Months)
  if (snapshot.salarySource === 'ACCOUNT_AGGREGATOR' && salaryCreditCount !== null && salaryCreditCount < incomePolicy.thinSalary.minCreditsLast3Months) {
    const monthsWithCredit = toNumber(snapshot.salaryMonthsWithCredit)
    if (!incomePolicy.thinSalary.enabled) {
      const message = 'Insufficient salary history. Minimum 2 months of continuous salary credits are required to establish job stability.'
      return buildNonApprovedDecision({
        engineVersion,
        schema,
        decisionStatus: 'DECLINED',
        ruleCode: 'SP_005',
        reason: message,
        reasons: [{
          code: 'SP_005',
          message,
          field: 'salaryCreditCountLast3Months',
          category: 'RULE_FAIL'
        }],
        flags,
        checks: { ...scoreChecks(), monthlySalary, salaryCreditCountLast3Months: salaryCreditCount }
      })
    }
    // The salary engine looks back 6 months; two or more monthly credits in that window are
    // verified income even when only one of them falls inside the last 3 months.
    if (monthsWithCredit !== null && monthsWithCredit >= incomePolicy.thinSalary.verifiedIfMonthsWithCredit) {
      flags.push('SALARY_WINDOW_VERIFIED')
    } else {
      flags.push('THIN_SALARY')
    }
  }

  const matchedSegment = findMatchedSegment(schema, snapshot)

  if (!matchedSegment) {
    return {
      engineVersion,
      approved: false,
      decisionStatus: 'DECLINED',
      amount: 0,
      offeredAmount: 0,
      ruleCode: 'NO_SEGMENT_MATCH',
      reason: 'No score segment matched the applicant profile',
      segmentCode: null,
      productCode: null,
      pricing: {
        interestType: 'PER_DAY',
        interestPerDay: null,
        processingFeePercent: null,
        gstApplicable: Boolean(schema?.globalPolicies?.gstApplicableOnProcessingFee)
      },
      maxTenureDays: schema?.globalPolicies?.maxTenureDays || null,
      reasons: [{
        code: 'NO_SEGMENT_MATCH',
        message: 'No score segment matched the applicant profile',
        field: 'cibilScore',
        category: 'RULE_FAIL'
      }],
      flags,
      checks: {
        score: toNumber(snapshot.cibilScore),
        matchedSegmentCode: null
      }
    }
  }

  const mandatoryEvaluations = (matchedSegment.mandatoryRules || []).map((rule) => evaluateRule(rule, snapshot, fallbackMissingDataBehavior))
  const hardFailures = mandatoryEvaluations.filter((item) => !item.passed && item.outcome === 'DECLINE')
  const manualReviewFailures = mandatoryEvaluations.filter((item) => !item.passed && item.outcome === 'MANUAL_REVIEW')
  const insufficientDataFailures = mandatoryEvaluations.filter((item) => !item.passed && item.outcome !== 'DECLINE' && item.outcome !== 'MANUAL_REVIEW')

  if (hardFailures.length) {
    return {
      engineVersion,
      approved: false,
      decisionStatus: 'DECLINED',
      amount: 0,
      offeredAmount: 0,
      ruleCode: hardFailures[0].reason.code,
      reason: hardFailures[0].reason.message,
      segmentCode: matchedSegment.segmentCode,
      productCode: matchedSegment.productCode || null,
      pricing: {
        interestType: 'PER_DAY',
        interestPerDay: matchedSegment?.pricing?.interestPerDay ?? null,
        processingFeePercent: matchedSegment?.pricing?.processingFeePercent ?? null,
        gstApplicable: Boolean(matchedSegment?.pricing?.gstApplicable)
      },
      maxTenureDays: matchedSegment?.approvalPolicy?.maxTenureDays || schema?.globalPolicies?.maxTenureDays || null,
      reasons: hardFailures.map((item) => item.reason),
      flags,
      checks: {
        score: toNumber(snapshot.cibilScore),
        matchedSegmentCode: matchedSegment.segmentCode
      }
    }
  }

  if (autoReviewCap && manualReviewFailures.length) {
    autoReviewReasons.push(...manualReviewFailures.map((item) => item.reason))
  }

  if (manualReviewFailures.length && !autoReviewCap) {
    return {
      engineVersion,
      approved: false,
      decisionStatus: 'MANUAL_REVIEW',
      amount: 0,
      offeredAmount: 0,
      ruleCode: manualReviewFailures[0].reason.code,
      reason: manualReviewFailures[0].reason.message,
      segmentCode: matchedSegment.segmentCode,
      productCode: matchedSegment.productCode || null,
      pricing: {
        interestType: 'PER_DAY',
        interestPerDay: matchedSegment?.pricing?.interestPerDay ?? null,
        processingFeePercent: matchedSegment?.pricing?.processingFeePercent ?? null,
        gstApplicable: Boolean(matchedSegment?.pricing?.gstApplicable)
      },
      maxTenureDays: matchedSegment?.approvalPolicy?.maxTenureDays || schema?.globalPolicies?.maxTenureDays || null,
      reasons: manualReviewFailures.map((item) => item.reason),
      flags,
      checks: {
        score: toNumber(snapshot.cibilScore),
        matchedSegmentCode: matchedSegment.segmentCode
      }
    }
  }

  if (insufficientDataFailures.length) {
    return {
      engineVersion,
      approved: false,
      decisionStatus: 'INSUFFICIENT_DATA',
      amount: 0,
      offeredAmount: 0,
      ruleCode: insufficientDataFailures[0].reason.code,
      reason: insufficientDataFailures[0].reason.message,
      segmentCode: matchedSegment.segmentCode,
      productCode: matchedSegment.productCode || null,
      pricing: {
        interestType: 'PER_DAY',
        interestPerDay: matchedSegment?.pricing?.interestPerDay ?? null,
        processingFeePercent: matchedSegment?.pricing?.processingFeePercent ?? null,
        gstApplicable: Boolean(matchedSegment?.pricing?.gstApplicable)
      },
      maxTenureDays: matchedSegment?.approvalPolicy?.maxTenureDays || schema?.globalPolicies?.maxTenureDays || null,
      reasons: insufficientDataFailures.map((item) => item.reason),
      flags,
      checks: {
        score: toNumber(snapshot.cibilScore),
        matchedSegmentCode: matchedSegment.segmentCode
      }
    }
  }

  const amountResolution = resolveApprovedAmount(matchedSegment, snapshot, schema)
  if (!Number.isFinite(Number(amountResolution.amount)) || Number(amountResolution.amount) <= 0) {
    const reasons = Array.isArray(amountResolution.reasons) ? amountResolution.reasons : [{
      code: 'AMOUNT_RESOLUTION_FAILED',
      message: 'Offer amount could not be resolved from the configured policy',
      field: null,
      category: 'RULE_FAIL'
    }]
    const allReasons = reasons.length ? reasons : []
    const status = allReasons.some((item) => item.category === 'INSUFFICIENT_DATA' || item.category === 'METHOD_SKIP')
      ? 'INSUFFICIENT_DATA'
      : 'DECLINED'
    return {
      engineVersion,
      approved: false,
      decisionStatus: status,
      amount: 0,
      offeredAmount: 0,
      ruleCode: allReasons[0]?.code || 'AMOUNT_RESOLUTION_FAILED',
      reason: allReasons[0]?.message || 'Offer amount could not be resolved from the configured policy',
      segmentCode: matchedSegment.segmentCode,
      productCode: matchedSegment.productCode || null,
      pricing: {
        interestType: 'PER_DAY',
        interestPerDay: matchedSegment?.pricing?.interestPerDay ?? null,
        processingFeePercent: matchedSegment?.pricing?.processingFeePercent ?? null,
        gstApplicable: Boolean(matchedSegment?.pricing?.gstApplicable)
      },
      maxTenureDays: matchedSegment?.approvalPolicy?.maxTenureDays || schema?.globalPolicies?.maxTenureDays || null,
      reasons: allReasons,
      flags,
      checks: {
        score: toNumber(snapshot.cibilScore),
        matchedSegmentCode: matchedSegment.segmentCode,
        amountCalculation: amountResolution.calculation || null
      }
    }
  }

  // Thin-salary and bureau-income tickets only go out automatically to a clean bureau profile
  // with a score; everyone else in those two situations is reviewed by a person.
  if (flags.includes('THIN_SALARY') || flags.includes('BUREAU_INCOME')) {
    const thin = incomePolicy.thinSalary
    const cibilScore = toNumber(snapshot.cibilScore)
    const maxDpd = toNumber(snapshot.maxDpdLast3Months) ?? 0
    const overdue = toNumber(snapshot.overdueAmountLast3Months) ?? 0
    const cleanBureau = cibilScore !== null && cibilScore >= thin.minCibilScore && maxDpd <= thin.maxDpdLast3Months && overdue <= thin.maxOverdueAmountLast3Months
    if (!cleanBureau && autoReviewCap) {
      autoReviewReasons.push({
        code: flags.includes('THIN_SALARY') ? 'THIN_SALARY_REVIEW' : 'BUREAU_INCOME_REVIEW',
        message: `${flags.includes('THIN_SALARY') ? 'Single salary credit' : 'Bureau-estimated income'} without a clean bureau profile: ticket capped instead of manual review.`,
        field: flags.includes('THIN_SALARY') ? 'salaryCreditCountLast3Months' : 'estimatedSalaryFromBureau',
        category: 'CAP'
      })
    } else if (!cleanBureau) {
      const reviewCode = flags.includes('THIN_SALARY') ? 'THIN_SALARY_REVIEW' : 'BUREAU_INCOME_REVIEW'
      return buildNonApprovedDecision({
        engineVersion,
        schema,
        segment: matchedSegment,
        decisionStatus: 'MANUAL_REVIEW',
        ruleCode: reviewCode,
        reason: getFriendlyDecisionReason({ ruleCode: reviewCode }),
        reasons: [{
          code: reviewCode,
          message: `${flags.includes('THIN_SALARY') ? 'Single salary credit' : 'Bureau-estimated income'} with score ${cibilScore ?? 'n/a'}, max DPD ${maxDpd}, overdue ${overdue}: manual review required`,
          field: flags.includes('THIN_SALARY') ? 'salaryCreditCountLast3Months' : 'estimatedSalaryFromBureau',
          category: 'MANUAL_REVIEW'
        }],
        flags,
        checks: { score: cibilScore, matchedSegmentCode: matchedSegment.segmentCode, amountCalculation: amountResolution.calculation || null }
      })
    }
  }

  const exposureResult = applyExposureCaps({ amount: Number(amountResolution.amount), segment: matchedSegment, snapshot, schema, flags, incomePolicy })
  let finalAmount = Number(exposureResult.amount)
  // Auto-cap replaces manual review for a first loan. A customer who already closed a loan on time
  // has repayment proof, so the exposure ladder (not this cap) sets their ticket.
  // Payday-loan repayment proof can lift it the same way (paydayLadder.liftsReviewCap, off by default):
  // many bureau-heavy payday borrowers trip a review rule only because of how many small loans they take.
  const paydayExposure = exposureResult.exposure?.payday || null
  const paydayLiftsReviewCap = Boolean(
    schema?.globalPolicies?.paydayLadder?.liftsReviewCap
    && paydayExposure && paydayExposure.mode === 'LIVE' && paydayExposure.eligible && paydayExposure.steps > 0
  )
  const reviewCapApplies = autoReviewCap && autoReviewReasons.length > 0 && !(Number(snapshot.priorLoansClosedOnTime) > 0) && !paydayLiftsReviewCap
  if (paydayLiftsReviewCap && autoReviewCap && autoReviewReasons.length > 0 && !(Number(snapshot.priorLoansClosedOnTime) > 0)) {
    paydayExposure.liftedReviewCap = true
  }
  if (reviewCapApplies) {
    // The cap is a floor plus a share of verified salary (reviewHandling.salaryRatio), bounded by maxCap, so a
    // risky file gets a small ticket in proportion to its income rather than one flat number for everyone.
    const reviewFloor = toNumber(reviewHandling.cap)
    const reviewRatio = toNumber(reviewHandling.salaryRatio)
    const reviewMax = toNumber(reviewHandling.maxCap)
    const reviewSalary = toNumber(snapshot.monthlySalary ?? snapshot.totalSalary)
    let reviewCap = reviewFloor
    if (reviewRatio !== null && reviewRatio > 0 && reviewSalary !== null && reviewSalary > 0) {
      const salaryBased = roundDownToNearest(reviewSalary * reviewRatio, toNumber(schema?.globalPolicies?.roundingPolicy?.nearest) || 1000)
      reviewCap = Math.max(reviewFloor, reviewMax !== null ? Math.min(reviewMax, salaryBased) : salaryBased)
    }
    if (finalAmount > reviewCap) finalAmount = reviewCap
    flags.push('AUTO_REVIEW_CAP')
    exposureResult.caps.push({ code: 'AUTO_REVIEW_CAP', cap: reviewCap })
    exposureResult.reasons.push({
      code: 'AUTO_REVIEW_CAP',
      message: `Would have gone to manual review (${autoReviewReasons.map((item) => item.code).join(', ')}); approved automatically at the capped ticket instead.`,
      field: null,
      category: 'CAP'
    })
  }

  const priceConfigured = matchedSegment?.pricing?.interestPerDay != null && matchedSegment?.pricing?.processingFeePercent != null
  const approvalReasons = [{
    code: matchedSegment.segmentCode,
    message: `${matchedSegment.segmentName} approved`,
    field: null,
    category: 'MATCH'
  }].concat(Array.isArray(amountResolution.reasons) ? amountResolution.reasons : []).concat(exposureResult.reasons)

  return {
    engineVersion,
    approved: true,
    decisionStatus: 'APPROVED',
    amount: finalAmount,
    offeredAmount: finalAmount,
    ruleCode: matchedSegment.segmentCode,
    reason: `${matchedSegment.segmentName} approved`,
    segmentCode: matchedSegment.segmentCode,
    productCode: matchedSegment.productCode || null,
    pricing: buildPricing(matchedSegment, schema),
    maxTenureDays: matchedSegment?.approvalPolicy?.maxTenureDays || schema?.globalPolicies?.maxTenureDays || null,
    reasons: approvalReasons,
    flags,
    checks: {
      score: toNumber(snapshot.cibilScore),
      matchedSegmentCode: matchedSegment.segmentCode,
      amountCalculation: amountResolution.calculation || null,
      bandAmount: Number(amountResolution.amount),
      appliedCaps: exposureResult.caps,
      exposure: exposureResult.exposure,
      pricingConfigured: priceConfigured
    }
  }
}

function evaluateFinncubeV2(snapshot, schema = FINNCUBE_RULE_SCHEMA_V2) {
  return evaluateFinncubeSchema(snapshot, schema)
}

function evaluateFinncubeV3(snapshot, schema = FINNCUBE_RULE_SCHEMA_V3) {
  return evaluateFinncubeSchema(snapshot, schema)
}

function mapLegacyDecisionToContract(legacyDecision) {
  return attachDisplayReason({
    engineVersion: ENGINE_VERSIONS.LEGACY_V1,
    approved: Number(legacyDecision?.amount || 0) > 0 && legacyDecision?.ruleCode !== 'AGE_ABOVE_LIMIT',
    decisionStatus: legacyDecision?.ruleCode === 'AGE_ABOVE_LIMIT' ? 'DECLINED' : 'APPROVED',
    amount: Number(legacyDecision?.amount || 0),
    offeredAmount: Number(legacyDecision?.amount || 0),
    ruleCode: legacyDecision?.ruleCode || 'LEGACY_UNKNOWN',
    reason: legacyDecision?.reason || 'Legacy rule evaluation',
    segmentCode: legacyDecision?.ruleCode || null,
    productCode: null,
    pricing: {
      interestType: 'PER_DAY',
      interestPerDay: null,
      processingFeePercent: null,
      gstApplicable: true
    },
    maxTenureDays: null,
    reasons: [{
      code: legacyDecision?.ruleCode || 'LEGACY_UNKNOWN',
      message: legacyDecision?.reason || 'Legacy rule evaluation',
      field: null,
      category: Number(legacyDecision?.amount || 0) > 0 ? 'MATCH' : 'RULE_FAIL'
    }],
    checks: legacyDecision?.checks || {},
    age: legacyDecision?.age ?? null,
    score: legacyDecision?.score ?? null
  })
}

function normalizeEngineVersion(value) {
  const normalized = String(value || '').trim().toLowerCase()
  if (normalized === ENGINE_VERSIONS.FINNCUBE_V3) return ENGINE_VERSIONS.FINNCUBE_V3
  if (normalized === ENGINE_VERSIONS.FINNCUBE_V2) return ENGINE_VERSIONS.FINNCUBE_V2
  return ENGINE_VERSIONS.LEGACY_V1
}

function isFinncubeEngineVersion(value) {
  return Boolean(FINNCUBE_SCHEMAS[value])
}

function getScoreEvaluationStatus(score) {
  const numericScore = toNumber(score)
  return numericScore === null || numericScore <= 0 ? 'NO_SCORE' : 'SCORED'
}

function buildManualSalaryAccountMessage({
  hasProvidedAaAccount = false,
  hasAaSalary = false,
  hasBureauLoanSignal = false,
  scoreEvaluationStatus = 'NO_SCORE'
} = {}) {
  if (!hasProvidedAaAccount || hasAaSalary) return null
  if (scoreEvaluationStatus === 'NO_SCORE') return null
  if (!hasBureauLoanSignal) return null
  return 'We did not detect salary credits in the AA account you provided. We are checking your eligibility from the CRIF report instead.'
}

function deriveIncomeValidationStatus(snapshot = {}) {
  const monthlySalary = toNumber(snapshot.monthlySalary ?? snapshot.totalSalary)
  const salarySource = String(snapshot.salarySource || '').trim().toUpperCase()
  const salaryDetectionMode = String(snapshot.salaryDetectionMode || '').trim().toUpperCase()
  const salaryCreditCountLastWindowMonths = toNumber(snapshot.salaryCreditCountLastWindowMonths)
  const salaryCreditCountLast3Months = toNumber(snapshot.salaryCreditCountLast3Months)
  const averageEligibleAaCreditsLast6Months = toNumber(snapshot.averageEligibleAaCreditsLast6Months)
  const inferredEmployerName = String(snapshot.inferredEmployerName || '').trim().toLowerCase()
  const latestSalaryNarration = String(snapshot.latestSalaryNarration || '').trim().toLowerCase()
  const companyLikeSalaryNarration = [
    inferredEmployerName,
    latestSalaryNarration
  ].some((text) => [
    'private limited',
    'pvt ltd',
    'limited',
    'ltd',
    'llp',
    'corporation',
    'corp',
    'company',
    'fintech',
    'services',
    'solutions',
    'systems',
    'technology',
    'technologies',
    'consulting',
    'ventures',
    'group',
    'holdings',
    'engineering',
    'software',
    'labs',
    'network',
    'telecom',
    'finance'
  ].some((term) => text.includes(term)))
  const hasAaSalary = monthlySalary !== null && monthlySalary > 0 && (
    salarySource === 'ACCOUNT_AGGREGATOR'
    || salarySource === 'RAW_WEBHOOK'
    || salarySource.includes('ACCOUNT_AGGREGATOR')
    || salaryDetectionMode.startsWith('AA_')
    || (Number.isFinite(salaryCreditCountLastWindowMonths) && salaryCreditCountLastWindowMonths > 0)
    || (Number.isFinite(salaryCreditCountLast3Months) && salaryCreditCountLast3Months > 0)
    || (Number.isFinite(averageEligibleAaCreditsLast6Months) && averageEligibleAaCreditsLast6Months > 0)
    || companyLikeSalaryNarration
  )
  const scoreEvaluationStatus = getScoreEvaluationStatus(snapshot.cibilScore)
  const hasProvidedAaAccount = Boolean(snapshot.hasProvidedAaAccount)
  const hasBureauLoanSignal = Boolean(
    snapshot.hasBureauLoanSignal
    || snapshot.hasHomeLoan
    || snapshot.hasCarLoan
    || snapshot.hasOtherLoan
    || (toNumber(snapshot.activeLoansCount) || 0) > 0
    || toNumber(snapshot.totalBorrowingLast24Months) !== null
    || toNumber(snapshot.recentPersonalLoanAmountLast3Months) !== null
  )

  if (hasAaSalary) {
    return {
      scoreEvaluationStatus,
      incomeValidationStatus: 'AA_SALARY_VERIFIED',
      needsManualSalaryAccountReview: false,
      manualSalaryAccountMessage: null,
      fallbackFromAaToCrif: false
    }
  }

  if (scoreEvaluationStatus === 'NO_SCORE') {
    return {
      scoreEvaluationStatus,
      incomeValidationStatus: 'AA_SALARY_NOT_DETECTED',
      needsManualSalaryAccountReview: false,
      manualSalaryAccountMessage: buildSalaryRejectionMessage(snapshot.salaryRejectionReason, snapshot.aaDataCoverage),
      fallbackFromAaToCrif: false
    }
  }

  if (hasBureauLoanSignal) {
    return {
      scoreEvaluationStatus,
      incomeValidationStatus: 'CRIF_LOAN_FALLBACK',
      needsManualSalaryAccountReview: false,
      manualSalaryAccountMessage: buildManualSalaryAccountMessage({
        hasProvidedAaAccount,
        hasAaSalary,
        hasBureauLoanSignal,
        scoreEvaluationStatus
      }),
      fallbackFromAaToCrif: hasProvidedAaAccount && !hasAaSalary
    }
  }

  return {
    scoreEvaluationStatus,
    incomeValidationStatus: 'AA_SALARY_NOT_DETECTED',
    needsManualSalaryAccountReview: false,
    manualSalaryAccountMessage: buildSalaryRejectionMessage(snapshot.salaryRejectionReason, snapshot.aaDataCoverage),
    fallbackFromAaToCrif: false
  }
}

// Customer / reviewer-facing explanation for the salary engine's rejection reason.
function buildSalaryRejectionMessage(reason, coverage = null) {
  const newest = coverage?.newestTransaction ? String(coverage.newestTransaction).slice(0, 10) : null
  switch (String(reason || '').trim()) {
    case 'AA_DATA_STALE':
      return `The linked bank account has no recent transactions${newest ? ` (last one on ${newest})` : ''}. Please link the account where your salary is credited.`
    case 'SALARY_STALE':
      return 'Salary credits were found but stopped more than 45 days ago. Please link the account where your current salary is credited.'
    case 'INSUFFICIENT_SALARY_MONTHS':
      return 'Only one salary credit was found. At least two consecutive monthly salary credits are required.'
    case 'INCOME_OUTSIDE_DECLARED_BRACKET':
      return 'The recurring credits found do not match the declared salary range and could not be attributed to an employer.'
    case 'ONLY_UPI_CREDITS':
      return 'Only UPI credits were found in this account. Salary must be received by bank transfer (NEFT/IMPS/ACH) to be verified.'
    case 'NO_IDENTIFIABLE_PAYER':
      return 'The credits in this account could not be attributed to an employer. Please link the account where your salary is credited.'
    case 'NO_LARGE_CREDITS':
      return 'No salary-sized credits were found in this account. Please link the account where your salary is credited.'
    case 'NO_TRANSACTIONS':
      return 'No bank transactions were received for this account.'
    case '':
      return null
    default:
      return 'No salary credits could be verified in the linked bank account. Please link the account where your salary is credited.'
  }
}

function buildFinncubeUnderwritingSnapshot({ creditReport = {}, reqBody = {}, extra = {} } = {}) {
  const baseSnapshot = {
    cibilScore: toNumber(reqBody.cibilScore ?? creditReport.creditScore),
    monthlySalary: toNumber(reqBody.monthlySalary ?? reqBody.salaryAmount ?? extra.monthlySalary),
    totalSalary: toNumber(reqBody.totalSalary ?? reqBody.monthlySalary ?? reqBody.salaryAmount ?? extra.totalSalary),
    salarySource: reqBody.salarySource ?? extra.salarySource ?? null,
    salaryDetectionMode: reqBody.salaryDetectionMode ?? extra.salaryDetectionMode ?? null,
    salaryCreditCountLastWindowMonths: toNumber(reqBody.salaryCreditCountLastWindowMonths ?? extra.salaryCreditCountLastWindowMonths),
    salaryCreditCountLast3Months: toNumber(reqBody.salaryCreditCountLast3Months ?? extra.salaryCreditCountLast3Months),
    salaryWindowMonths: toNumber(reqBody.salaryWindowMonths ?? extra.salaryWindowMonths),
    salaryMonthsWithCredit: toNumber(reqBody.salaryMonthsWithCredit ?? extra.salaryMonthsWithCredit),
    // Month-by-month employer credits behind `monthlySalary`, so a reviewer can see
    // which months carried income and which paid nothing.
    salaryMonthlyBreakdown: Array.isArray(reqBody.salaryMonthlyBreakdown ?? extra.salaryMonthlyBreakdown)
      ? (reqBody.salaryMonthlyBreakdown ?? extra.salaryMonthlyBreakdown)
      : null,
    inferredEmployerName: reqBody.inferredEmployerName ?? extra.inferredEmployerName ?? null,
    latestSalaryNarration: reqBody.latestSalaryNarration ?? extra.latestSalaryNarration ?? null,
    // Why the salary engine found nothing (AA_DATA_STALE, SALARY_STALE, ONLY_UPI_CREDITS, ...) and
    // what the statement covered, so a reviewer sees the cause, not just a missing figure.
    salaryRejectionReason: extra.salaryRejectionReason ?? null,
    salaryConfidence: extra.confidence ?? null,
    aaDataCoverage: extra.aaDataCoverage ?? null,
    aaStaleSalary: extra.aaStaleSalary ?? null,
    aaOtherRecurringIncome: Array.isArray(extra.aaOtherRecurringIncome) ? extra.aaOtherRecurringIncome : null,
    settlementLast3Months: toNumber(reqBody.settlementLast3Months ?? extra.settlementLast3Months),
    defaultLast3Months: toNumber(reqBody.defaultLast3Months ?? extra.defaultLast3Months),
    overdueAmountLast3Months: toNumber(reqBody.overdueAmountLast3Months ?? extra.overdueAmountLast3Months),
    recentPersonalLoanAmountLast3Months: toNumber(reqBody.recentPersonalLoanAmountLast3Months ?? extra.recentPersonalLoanAmountLast3Months),
    totalBorrowingLast24Months: toNumber(reqBody.totalBorrowingLast24Months ?? extra.totalBorrowingLast24Months),
    overdueAmountLast6Months: toNumber(reqBody.overdueAmountLast6Months ?? extra.overdueAmountLast6Months),
    maxDpdLast3Months: toNumber(reqBody.maxDpdLast3Months ?? extra.maxDpdLast3Months),
    writeOffLast3Months: toNumber(reqBody.writeOffLast3Months ?? extra.writeOffLast3Months),
    aaBounceCountLast1Month: toNumber(reqBody.aaBounceCountLast1Month ?? extra.aaBounceCountLast1Month),
    aaBounceCountLast3Months: toNumber(reqBody.aaBounceCountLast3Months ?? extra.aaBounceCountLast3Months),
    aaEmiBounceCountLast6Months: toNumber(reqBody.aaEmiBounceCountLast6Months ?? extra.aaEmiBounceCountLast6Months),
    estimatedSalaryFromBureau: toNumber(reqBody.estimatedSalaryFromBureau ?? extra.estimatedSalaryFromBureau),
    bureauEstimatedLoanAmount: toNumber(reqBody.bureauEstimatedLoanAmount ?? extra.bureauEstimatedLoanAmount),
    averageEligibleAaCreditsLast6Months: toNumber(reqBody.averageEligibleAaCreditsLast6Months ?? extra.averageEligibleAaCreditsLast6Months),
    netSurplusIncomeEstimateAmount: toNumber(reqBody.netSurplusIncomeEstimateAmount ?? extra.netSurplusIncomeEstimateAmount),
    activeLoansCount: toNumber(reqBody.activeLoansCount ?? extra.activeLoansCount),
    settlementLast3Years: toNumber(reqBody.settlementLast3Years ?? extra.settlementLast3Years),
    hasProvidedAaAccount: Boolean(reqBody.hasProvidedAaAccount ?? extra.hasProvidedAaAccount),
    hasHomeLoan: Boolean(reqBody.hasHomeLoan ?? extra.hasHomeLoan),
    hasCarLoan: Boolean(reqBody.hasCarLoan ?? extra.hasCarLoan),
    hasOtherLoan: Boolean(reqBody.hasOtherLoan ?? extra.hasOtherLoan),
    detectedLoanTypes: Array.isArray(reqBody.detectedLoanTypes) ? reqBody.detectedLoanTypes : (Array.isArray(extra.detectedLoanTypes) ? extra.detectedLoanTypes : []),
    hasBureauLoanSignal: Boolean(reqBody.hasBureauLoanSignal ?? extra.hasBureauLoanSignal),
    // v3 inputs: age (global rule AGE_OUT_OF_RANGE) and the customer's own repayment history
    // (exposure ladder, PRIOR_LOAN_DPD_30). Missing values skip those rules.
    applicantAge: toNumber(reqBody.applicantAge ?? extra.applicantAge)
      ?? computeAgeYears(reqBody.dateOfBirth ?? extra.dateOfBirth ?? creditReport?.dateOfBirth ?? creditReport?.dob),
    // Payday-loan repayment record from the bureau file (services/paydaySignals.js); null when unknown.
    paydayClosedCount: toNumber(reqBody.paydayClosedCount ?? extra.paydayClosedCount),
    paydayCleanRepaidCount: toNumber(reqBody.paydayCleanRepaidCount ?? extra.paydayCleanRepaidCount),
    paydayLateCount: toNumber(reqBody.paydayLateCount ?? extra.paydayLateCount),
    paydayRecentLateCount: toNumber(reqBody.paydayRecentLateCount ?? extra.paydayRecentLateCount),
    paydayCleanRate: toNumber(reqBody.paydayCleanRate ?? extra.paydayCleanRate),
    paydayMaxCleanTicket: toNumber(reqBody.paydayMaxCleanTicket ?? extra.paydayMaxCleanTicket),
    paydayMedianCleanTicket: toNumber(reqBody.paydayMedianCleanTicket ?? extra.paydayMedianCleanTicket),
    activeSmallLoansCount: toNumber(reqBody.activeSmallLoansCount ?? extra.activeSmallLoansCount),
    paydayEstimatedSalaryRelaxed: toNumber(reqBody.paydayEstimatedSalaryRelaxed ?? extra.paydayEstimatedSalaryRelaxed),
    bureauNotScoredCode: reqBody.bureauNotScoredCode ?? extra.bureauNotScoredCode ?? null,
    priorLoansDisbursed: toNumber(reqBody.priorLoansDisbursed ?? extra.priorLoansDisbursed),
    priorLoansClosedOnTime: toNumber(reqBody.priorLoansClosedOnTime ?? extra.priorLoansClosedOnTime),
    priorLoansClosedLate: toNumber(reqBody.priorLoansClosedLate ?? extra.priorLoansClosedLate),
    priorLoanDpd30PlusLast6Months: toNumber(reqBody.priorLoanDpd30PlusLast6Months ?? extra.priorLoanDpd30PlusLast6Months),
    hasOpenLoan: typeof (reqBody.hasOpenLoan ?? extra.hasOpenLoan) === 'undefined' ? null : Boolean(reqBody.hasOpenLoan ?? extra.hasOpenLoan),
    // Bureau-file hygiene (v3 global rules): write-offs, worst DPD bucket in 2 years, accounts
    // overdue right now, delinquencies, enquiries and new accounts. From CRIF summary attributes.
    writtenOffAccountsCount: toNumber(reqBody.writtenOffAccountsCount ?? extra.writtenOffAccountsCount),
    worstDpdLast24Months: toNumber(reqBody.worstDpdLast24Months ?? extra.worstDpdLast24Months),
    overdueAccountsCount: toNumber(reqBody.overdueAccountsCount ?? extra.overdueAccountsCount),
    delinquentLoansLast12Months: toNumber(reqBody.delinquentLoansLast12Months ?? extra.delinquentLoansLast12Months),
    enquiriesLast6Months: toNumber(reqBody.enquiriesLast6Months ?? extra.enquiriesLast6Months),
    newAccountsLast6Months: toNumber(reqBody.newAccountsLast6Months ?? extra.newAccountsLast6Months),
    // Same counters, but only non-zero for bureau-reported self-employed applicants (see deriveBureauHygieneSignals).
    selfEmployedEnquiriesLast6Months: toNumber(reqBody.selfEmployedEnquiriesLast6Months ?? extra.selfEmployedEnquiriesLast6Months),
    selfEmployedNewAccountsLast6Months: toNumber(reqBody.selfEmployedNewAccountsLast6Months ?? extra.selfEmployedNewAccountsLast6Months)
  }

  const effectiveSnapshot = baseSnapshot

  return {
    ...effectiveSnapshot,
    ...deriveIncomeValidationStatus(effectiveSnapshot)
  }
}

function evaluateEligibilityDecision({
  creditReport = {},
  legacyConfig,
  underwritingSnapshot = {},
  activeEngineVersion = DEFAULT_ACTIVE_ENGINE_VERSION,
  shadowEngineVersion = DEFAULT_SHADOW_ENGINE_VERSION,
  fallbackToLegacyOnInsufficientData = DEFAULT_FALLBACK_TO_LEGACY
} = {}) {
  const normalizedActiveEngine = normalizeEngineVersion(activeEngineVersion)
  const normalizedShadowEngine = shadowEngineVersion
    ? normalizeEngineVersion(shadowEngineVersion)
    : null
  const legacyDecision = mapLegacyDecisionToContract(evaluateOfferFromCreditReport(creditReport, legacyConfig))

  let decision = legacyDecision
  if (isFinncubeEngineVersion(normalizedActiveEngine)) {
    const finncubeDecision = evaluateFinncubeSchema(underwritingSnapshot, FINNCUBE_SCHEMAS[normalizedActiveEngine])
    if (finncubeDecision.decisionStatus === 'INSUFFICIENT_DATA' && fallbackToLegacyOnInsufficientData) {
      decision = attachDisplayReason({
        ...legacyDecision,
        fallback: {
          fromEngineVersion: normalizedActiveEngine,
          reason: `Insufficient data for active ${normalizedActiveEngine} evaluation`,
          reasons: finncubeDecision.reasons || []
        },
        reasons: legacyDecision.reasons.concat([{
          code: 'FALLBACK_TO_LEGACY',
          message: `Fell back to legacy rule engine because ${normalizedActiveEngine} lacked required inputs`,
          field: null,
          category: 'FALLBACK'
        }])
      })
    } else {
      decision = attachDisplayReason(finncubeDecision)
    }
  }

  let shadowDecision = null
  if (normalizedShadowEngine && normalizedShadowEngine !== normalizedActiveEngine) {
    shadowDecision = attachDisplayReason(
      isFinncubeEngineVersion(normalizedShadowEngine)
        ? evaluateFinncubeSchema(underwritingSnapshot, FINNCUBE_SCHEMAS[normalizedShadowEngine])
        : legacyDecision
    )
  }

  return {
    decision,
    shadowDecision,
    activeEngineVersion: normalizedActiveEngine,
    underwritingSnapshot
  }
}

module.exports = {
  ENGINE_VERSIONS,
  DEFAULT_ACTIVE_ENGINE_VERSION,
  DEFAULT_SHADOW_ENGINE_VERSION,
  FINNCUBE_RULE_SCHEMA_V2,
  FINNCUBE_RULE_SCHEMA_V3,
  FINNCUBE_SCHEMAS,
  HOLD_INCOME_PROOF_STATUS,
  buildFinncubeUnderwritingSnapshot,
  buildSalaryRejectionMessage,
  deriveIncomeValidationStatus,
  evaluateEligibilityDecision,
  evaluateFinncubeSchema,
  evaluateFinncubeV2,
  evaluateFinncubeV3,
  getFriendlyDecisionReason,
  isFinncubeEngineVersion,
  normalizeEngineVersion
}
