const { evaluateOfferFromCreditReport } = require('./offerRuleEngine')
const FINNCUBE_RULE_SCHEMA_V2 = require('./finncubeRuleEngine.v2.json')

const ENGINE_VERSIONS = Object.freeze({
  LEGACY_V1: 'legacy_v1',
  FINNCUBE_V2: 'finncube_v2'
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

const DEFAULT_ACTIVE_ENGINE_VERSION = envString('BRE_ENGINE_VERSION', ENGINE_VERSIONS.FINNCUBE_V2)
const DEFAULT_SHADOW_ENGINE_VERSION = envString('BRE_SHADOW_ENGINE_VERSION', '')
const DEFAULT_FALLBACK_TO_LEGACY = envBoolean('BRE_V2_FALLBACK_TO_LEGACY', true)
const MIN_VERIFIED_SALARY = 20000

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

function evaluateFinncubeV2(snapshot, schema = FINNCUBE_RULE_SCHEMA_V2) {
  const monthlySalary = toNumber(snapshot?.monthlySalary ?? snapshot?.totalSalary)
  if (monthlySalary === null) {
    return {
      engineVersion: ENGINE_VERSIONS.FINNCUBE_V2,
      approved: false,
      decisionStatus: 'DECLINED',
      amount: 0,
      offeredAmount: 0,
      ruleCode: 'SP_004',
      reason: getFriendlyDecisionReason({ ruleCode: 'SP_004' }),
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
        code: 'SP_004',
        message: 'Salary could not be verified from the available AA or CRIF income records for this offer band.',
        field: 'monthlySalary',
        category: 'RULE_FAIL'
      }],
      checks: {
        score: toNumber(snapshot.cibilScore),
        matchedSegmentCode: null
      }
    }
  }

  if (monthlySalary < MIN_VERIFIED_SALARY) {
    return {
      engineVersion: ENGINE_VERSIONS.FINNCUBE_V2,
      approved: false,
      decisionStatus: 'DECLINED',
      amount: 0,
      offeredAmount: 0,
      ruleCode: 'SP_001',
      reason: getFriendlyDecisionReason({ ruleCode: 'SP_001' }),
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
        code: 'SP_001',
        message: 'We could not approve this offer band because the verified income did not meet the minimum salary requirement.',
        field: 'monthlySalary',
        category: 'RULE_FAIL'
      }],
      checks: {
        score: toNumber(snapshot.cibilScore),
        matchedSegmentCode: null,
        monthlySalary
      }
    }
  }

  const salaryCreditCount = toNumber(snapshot.salaryCreditCountLast3Months)
  if (snapshot.salarySource === 'ACCOUNT_AGGREGATOR' && salaryCreditCount !== null && salaryCreditCount < 2) {
    return {
      engineVersion: ENGINE_VERSIONS.FINNCUBE_V2,
      approved: false,
      decisionStatus: 'DECLINED',
      amount: 0,
      offeredAmount: 0,
      ruleCode: 'SP_005',
      reason: 'Insufficient salary history. Minimum 2 months of continuous salary credits are required to establish job stability.',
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
        code: 'SP_005',
        message: 'Insufficient salary history. Minimum 2 months of continuous salary credits are required to establish job stability.',
        field: 'salaryCreditCountLast3Months',
        category: 'RULE_FAIL'
      }],
      checks: {
        score: toNumber(snapshot.cibilScore),
        matchedSegmentCode: null,
        monthlySalary,
        salaryCreditCountLast3Months: salaryCreditCount
      }
    }
  }

  const matchedSegment = findMatchedSegment(schema, snapshot)
  const fallbackMissingDataBehavior = schema?.globalPolicies?.defaultMissingDataBehavior || 'INSUFFICIENT_DATA'

  if (!matchedSegment) {
    return {
      engineVersion: ENGINE_VERSIONS.FINNCUBE_V2,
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
      engineVersion: ENGINE_VERSIONS.FINNCUBE_V2,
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
      checks: {
        score: toNumber(snapshot.cibilScore),
        matchedSegmentCode: matchedSegment.segmentCode
      }
    }
  }

  if (manualReviewFailures.length) {
    return {
      engineVersion: ENGINE_VERSIONS.FINNCUBE_V2,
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
      checks: {
        score: toNumber(snapshot.cibilScore),
        matchedSegmentCode: matchedSegment.segmentCode
      }
    }
  }

  if (insufficientDataFailures.length) {
    return {
      engineVersion: ENGINE_VERSIONS.FINNCUBE_V2,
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
      engineVersion: ENGINE_VERSIONS.FINNCUBE_V2,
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
      checks: {
        score: toNumber(snapshot.cibilScore),
        matchedSegmentCode: matchedSegment.segmentCode,
        amountCalculation: amountResolution.calculation || null
      }
    }
  }

  const priceConfigured = matchedSegment?.pricing?.interestPerDay != null && matchedSegment?.pricing?.processingFeePercent != null
  const approvalReasons = [{
    code: matchedSegment.segmentCode,
    message: `${matchedSegment.segmentName} approved`,
    field: null,
    category: 'MATCH'
  }].concat(Array.isArray(amountResolution.reasons) ? amountResolution.reasons : [])

  return {
    engineVersion: ENGINE_VERSIONS.FINNCUBE_V2,
    approved: true,
    decisionStatus: 'APPROVED',
    amount: Number(amountResolution.amount),
    offeredAmount: Number(amountResolution.amount),
    ruleCode: matchedSegment.segmentCode,
    reason: `${matchedSegment.segmentName} approved`,
    segmentCode: matchedSegment.segmentCode,
    productCode: matchedSegment.productCode || null,
    pricing: {
      interestType: 'PER_DAY',
      interestPerDay: matchedSegment?.pricing?.interestPerDay ?? null,
      processingFeePercent: matchedSegment?.pricing?.processingFeePercent ?? null,
      gstApplicable: Boolean(matchedSegment?.pricing?.gstApplicable)
    },
    maxTenureDays: matchedSegment?.approvalPolicy?.maxTenureDays || schema?.globalPolicies?.maxTenureDays || null,
    reasons: approvalReasons,
    checks: {
      score: toNumber(snapshot.cibilScore),
      matchedSegmentCode: matchedSegment.segmentCode,
      amountCalculation: amountResolution.calculation || null,
      pricingConfigured: priceConfigured
    }
  }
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
  const normalized = String(value || '').trim()
  if (normalized === ENGINE_VERSIONS.FINNCUBE_V2) return ENGINE_VERSIONS.FINNCUBE_V2
  return ENGINE_VERSIONS.LEGACY_V1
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
    hasBureauLoanSignal: Boolean(reqBody.hasBureauLoanSignal ?? extra.hasBureauLoanSignal)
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
  if (normalizedActiveEngine === ENGINE_VERSIONS.FINNCUBE_V2) {
    const v2Decision = evaluateFinncubeV2(underwritingSnapshot, FINNCUBE_RULE_SCHEMA_V2)
    if (v2Decision.decisionStatus === 'INSUFFICIENT_DATA' && fallbackToLegacyOnInsufficientData) {
      decision = attachDisplayReason({
        ...legacyDecision,
        fallback: {
          fromEngineVersion: ENGINE_VERSIONS.FINNCUBE_V2,
          reason: 'Insufficient data for active Finncube v2 evaluation',
          reasons: v2Decision.reasons || []
        },
        reasons: legacyDecision.reasons.concat([{
          code: 'FALLBACK_TO_LEGACY',
          message: 'Fell back to legacy rule engine because Finncube v2 lacked required inputs',
          field: null,
          category: 'FALLBACK'
        }])
      })
    } else {
      decision = attachDisplayReason(v2Decision)
    }
  }

  let shadowDecision = null
  if (normalizedShadowEngine && normalizedShadowEngine !== normalizedActiveEngine) {
    shadowDecision = attachDisplayReason(
      normalizedShadowEngine === ENGINE_VERSIONS.FINNCUBE_V2
        ? evaluateFinncubeV2(underwritingSnapshot, FINNCUBE_RULE_SCHEMA_V2)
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
  FINNCUBE_RULE_SCHEMA_V2,
  buildFinncubeUnderwritingSnapshot,
  buildSalaryRejectionMessage,
  deriveIncomeValidationStatus,
  evaluateEligibilityDecision,
  evaluateFinncubeV2,
  getFriendlyDecisionReason
}
