const { evaluateEligibilityDecision, buildFinncubeUnderwritingSnapshot, ENGINE_VERSIONS } = require('../businessRules/eligibilityRuleEngine')
const GLOBAL_MAX_LOAN_AMOUNT = 100000

function normalizeBrePassMode(value) {
  const normalized = String(value || '').trim().toUpperCase()
  if (normalized === 'FULL_APPROVE') return 'FULL_APPROVE'
  if (normalized === 'DECLINE_OVERRIDE') return 'DECLINE_OVERRIDE'
  return 'NONE'
}

function parseBrePassJson(value) {
  if (!value) return null
  if (typeof value === 'object') return value
  try {
    return JSON.parse(value)
  } catch (_error) {
    return null
  }
}

function applyBrePassDecisionOverridePayload(decision = {}, brePassRow = null) {
  const payload = parseBrePassJson(brePassRow?.decision_override_payload)
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return decision

  const merged = {
    ...(decision || {}),
    ...payload
  }

  if (payload.amount != null || payload.offeredAmount != null) {
    const amount = Number(payload.amount ?? payload.offeredAmount)
    if (Number.isFinite(amount)) {
      merged.amount = amount
      merged.offeredAmount = amount
    }
  }

  if (payload.approved != null) merged.approved = Boolean(payload.approved)
  if (payload.decisionStatus != null) merged.decisionStatus = String(payload.decisionStatus)

  return {
    ...merged,
    brePassDecisionOverrideApplied: true
  }
}

function applyBrePassToDecision(decision = {}, brePassRow = null) {
  if (!brePassRow) return decision

  const passMode = normalizeBrePassMode(brePassRow.pass_mode)
  const existingAmount = Number(decision?.amount || decision?.offeredAmount || 0)
  const remarks = String(brePassRow.remarks || '').trim()
  let nextDecision = { ...(decision || {}) }

  if (passMode === 'FULL_APPROVE') {
    nextDecision = {
      ...nextDecision,
      approved: true,
      amount: existingAmount > 0 ? existingAmount : 0,
      offeredAmount: existingAmount > 0 ? existingAmount : 0,
      decisionStatus: 'APPROVED',
      ruleCode: 'BRE_PASS',
      reason: remarks || 'BRE bypass applied from bre_pass table',
      displayReason: remarks || 'Your offer was approved through a BRE bypass override.'
    }
  } else if (passMode === 'DECLINE_OVERRIDE') {
    nextDecision = {
      ...nextDecision,
      approved: false,
      amount: 0,
      offeredAmount: 0,
      decisionStatus: 'DECLINED',
      ruleCode: 'BRE_PASS_DECLINE',
      reason: remarks || 'BRE decline override applied from bre_pass table',
      displayReason: remarks || 'Your offer was declined through a BRE override.'
    }
  }

  nextDecision = applyBrePassDecisionOverridePayload(nextDecision, brePassRow)

  return {
    ...nextDecision,
    brePassApplied: true,
    brePassId: brePassRow.id || null,
    brePassMode: passMode
  }
}

function normalizeFinalOfferDecision(decision = {}) {
  const normalized = { ...(decision || {}) }
  const rawAmount = Number(normalized?.amount ?? normalized?.offeredAmount ?? 0)
  const amount = Number.isFinite(rawAmount) && rawAmount > 0 ? Math.min(rawAmount, GLOBAL_MAX_LOAN_AMOUNT) : 0
  const explicitlyApproved = normalized?.approved === true || String(normalized?.decisionStatus || '').trim().toUpperCase() === 'APPROVED'
  const approved = explicitlyApproved && amount > 0
  const decisionStatus = approved
    ? 'APPROVED'
    : (String(normalized?.decisionStatus || '').trim().toUpperCase() || 'DECLINED')

  return {
    ...normalized,
    approved,
    isEligible: approved,
    amount: approved ? amount : 0,
    offeredAmount: approved ? amount : 0,
    decisionStatus,
    maxAllowedLoanAmount: GLOBAL_MAX_LOAN_AMOUNT
  }
}

function buildDecision(input) {
  const snapshot = buildFinncubeUnderwritingSnapshot({
    reqBody: input,
    extra: input
  })
  const { decision } = evaluateEligibilityDecision({
    creditReport: {},
    legacyConfig: {},
    underwritingSnapshot: snapshot,
    activeEngineVersion: ENGINE_VERSIONS.FINNCUBE_V2,
    shadowEngineVersion: '',
    fallbackToLegacyOnInsufficientData: false
  })
  return normalizeFinalOfferDecision(decision)
}

function simulateRoute(routeName, decision, brePassRow = null) {
  return {
    route: routeName,
    finalDecision: normalizeFinalOfferDecision(applyBrePassToDecision(decision, brePassRow))
  }
}

const baseApprovedInput = {
  cibilScore: 680,
  monthlySalary: 90000,
  totalSalary: 90000,
  salarySource: 'ACCOUNT_AGGREGATOR',
  recentPersonalLoanAmountLast3Months: 30000,
  totalBorrowingLast24Months: 120000,
  overdueAmountLast6Months: 0,
  maxDpdLast3Months: 0,
  writeOffLast3Months: 0,
  defaultLast3Months: 0,
  settlementLast3Months: 0,
  aaBounceCountLast1Month: 0,
  aaBounceCountLast3Months: 0
}

const baseDeclinedInput = {
  cibilScore: 680,
  monthlySalary: 90000,
  totalSalary: 90000,
  salarySource: 'ACCOUNT_AGGREGATOR',
  recentPersonalLoanAmountLast3Months: 30000,
  totalBorrowingLast24Months: 120000,
  overdueAmountLast6Months: 10000,
  maxDpdLast3Months: 0,
  writeOffLast3Months: 0,
  defaultLast3Months: 0,
  settlementLast3Months: 0,
  aaBounceCountLast1Month: 0,
  aaBounceCountLast3Months: 0
}

const approvedDecision = buildDecision(baseApprovedInput)
const declinedDecision = buildDecision(baseDeclinedInput)

const explicitOverrideBrePass = {
  id: 101,
  pass_mode: 'FULL_APPROVE',
  remarks: '50000 manual approve',
  decision_override_payload: {
    approved: true,
    decisionStatus: 'APPROVED',
    amount: 50000,
    offeredAmount: 50000,
    ruleCode: 'BRE_PASS_MANUAL',
    reason: 'Manual BRE override',
    displayReason: 'Your offer was approved manually.',
    segmentCode: 'BRE_PASS_MANUAL',
    productCode: 'MANUAL_OVERRIDE'
  }
}

const noAmountBrePass = {
  id: 102,
  pass_mode: 'FULL_APPROVE',
  remarks: 'Approve without explicit amount',
  decision_override_payload: {
    approved: true,
    decisionStatus: 'APPROVED',
    ruleCode: 'BRE_PASS_MANUAL_NO_AMOUNT'
  }
}

const overCapBrePass = {
  id: 103,
  pass_mode: 'FULL_APPROVE',
  remarks: 'Approve above cap',
  decision_override_payload: {
    approved: true,
    decisionStatus: 'APPROVED',
    amount: 150000,
    offeredAmount: 150000,
    ruleCode: 'BRE_PASS_OVER_CAP'
  }
}

const output = [
  {
    scenario: 'normal_bre_decision',
    decision: approvedDecision
  },
  {
    scenario: 'bre_pass_explicit_50000_override',
    baseDecision: declinedDecision,
    decision: normalizeFinalOfferDecision(applyBrePassToDecision(declinedDecision, explicitOverrideBrePass))
  },
  {
    scenario: 'bre_pass_missing_amount_does_not_fallback_to_100000',
    baseDecision: declinedDecision,
    decision: normalizeFinalOfferDecision(applyBrePassToDecision(declinedDecision, noAmountBrePass))
  },
  {
    scenario: 'platform_cap_limits_offer_to_100000',
    baseDecision: approvedDecision,
    decision: normalizeFinalOfferDecision(applyBrePassToDecision(approvedDecision, overCapBrePass))
  },
  {
    scenario: 'route_consistency_login_vs_user_data_vs_check_eligibility',
    login: simulateRoute('auth_login_existing_user', approvedDecision, explicitOverrideBrePass),
    userData: simulateRoute('user_data_current_offer', approvedDecision, explicitOverrideBrePass),
    checkEligibility: simulateRoute('check_eligibility', approvedDecision, explicitOverrideBrePass)
  }
]

console.log(JSON.stringify(output, null, 2))
