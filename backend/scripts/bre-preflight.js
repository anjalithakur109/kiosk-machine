#!/usr/bin/env node
// BRE preflight: run before every deploy (and from the pre-commit hook when rule files change).
// Fails when the rule schemas are malformed, when the engine defaults are not what production
// expects, or when any BRE test script fails. Usage: node scripts/bre-preflight.js [--quick]
const path = require('path')
const { spawnSync } = require('child_process')
const {
  ENGINE_VERSIONS,
  DEFAULT_ACTIVE_ENGINE_VERSION,
  DEFAULT_SHADOW_ENGINE_VERSION,
  FINNCUBE_SCHEMAS
} = require('../businessRules/eligibilityRuleEngine')

const quick = process.argv.includes('--quick')
const problems = []
const fail = (message) => problems.push(message)

const OPERATORS = new Set(['==', '>=', '>', '<=', '<', 'IN', 'BETWEEN'])
const MISSING = new Set(['INSUFFICIENT_DATA', 'SKIP_RULE', 'SKIP_METHOD', 'DECLINE'])
const FAILURE = new Set(['DECLINE', 'MANUAL_REVIEW'])
const STATUSES = new Set(['DECLINE', 'HOLD_INCOME_PROOF'])
// Every field a rule may read. Keeping this list explicit means a typo in a schema field name
// fails preflight instead of silently skipping the rule in production.
const SNAPSHOT_FIELDS = new Set([
  'cibilScore', 'applicantAge', 'monthlySalary', 'totalSalary', 'salarySource', 'salaryDetectionMode',
  'salaryCreditCountLast3Months', 'salaryMonthsWithCredit', 'incomeValidationStatus',
  'settlementLast3Months', 'settlementLast3Years', 'defaultLast3Months', 'writeOffLast3Months',
  'overdueAmountLast3Months', 'overdueAmountLast6Months', 'maxDpdLast3Months',
  'recentPersonalLoanAmountLast3Months', 'totalBorrowingLast24Months', 'activeLoansCount',
  'aaBounceCountLast1Month', 'aaBounceCountLast3Months', 'aaEmiBounceCountLast6Months',
  'estimatedSalaryFromBureau', 'bureauEstimatedLoanAmount', 'averageEligibleAaCreditsLast6Months',
  'netSurplusIncomeEstimateAmount',
  'priorLoansDisbursed', 'priorLoansClosedOnTime', 'priorLoansClosedLate', 'priorLoanDpd30PlusLast6Months', 'hasOpenLoan',
  'writtenOffAccountsCount', 'worstDpdLast24Months', 'overdueAccountsCount', 'delinquentLoansLast12Months',
  'enquiriesLast6Months', 'newAccountsLast6Months', 'selfEmployedEnquiriesLast6Months', 'selfEmployedNewAccountsLast6Months', 'scoredCibilScore', 'scoredActiveLoansCount'
])

function checkRule(rule, where, { requireDescription = true } = {}) {
  const label = `${where} ${rule?.code || '(no code)'}`
  if (!rule?.code) fail(`${label}: rule without a code`)
  if (!SNAPSHOT_FIELDS.has(rule?.field)) fail(`${label}: unknown field "${rule?.field}"`)
  if (!OPERATORS.has(rule?.operator)) fail(`${label}: unknown operator "${rule?.operator}"`)
  if (rule?.operator === 'IN' && !Array.isArray(rule?.value)) fail(`${label}: IN needs an array value`)
  if (rule?.operator === 'BETWEEN' && !(Array.isArray(rule?.value) && rule.value.length === 2)) fail(`${label}: BETWEEN needs [min, max]`)
  if (rule?.missingDataBehavior && !MISSING.has(rule.missingDataBehavior)) fail(`${label}: bad missingDataBehavior "${rule.missingDataBehavior}"`)
  if (rule?.failureBehavior && !FAILURE.has(rule.failureBehavior)) fail(`${label}: bad failureBehavior "${rule.failureBehavior}"`)
  if (requireDescription && !rule?.description) fail(`${label}: missing description (shown to underwriters)`)
}

function checkSchema(version, schema) {
  const where = `[${version}]`
  if (schema?.metadata?.engineVersion !== version) fail(`${where} metadata.engineVersion is "${schema?.metadata?.engineVersion}"`)
  const codes = new Map()
  const seen = (code, place) => {
    if (codes.has(code)) fail(`${where} rule code ${code} used twice (${codes.get(code)} and ${place})`)
    codes.set(code, place)
  }
  for (const rule of schema?.globalRules || []) { checkRule(rule, `${where} globalRules`); seen(rule.code, 'globalRules') }
  const segments = schema?.segments || []
  if (segments.length !== 4) fail(`${where} expected 4 score segments, found ${segments.length}`)
  for (const segment of segments) {
    const seg = `${where} ${segment.segmentCode}`
    if (!segment.pricing || segment.pricing.interestPerDay == null || segment.pricing.processingFeePercent == null) fail(`${seg}: pricing incomplete`)
    if (!segment.approvalPolicy?.type) fail(`${seg}: approvalPolicy.type missing`)
    if (!(Number(segment.approvalPolicy?.minLoanAmount) >= 10000)) fail(`${seg}: minLoanAmount must be >= 10000`)
    const policyType = String(segment.approvalPolicy?.type || '').toUpperCase()
    if (policyType === 'FIXED_AMOUNT' ? !(Number(segment.approvalPolicy?.loanAmount) > 0) : !(Number(segment.approvalPolicy?.maxLoanAmount) > 0)) fail(`${seg}: ${policyType === 'FIXED_AMOUNT' ? 'loanAmount' : 'maxLoanAmount'} missing`)
    const rules = segment.mandatoryRules || []
    if (!rules.some((r) => r.field === 'incomeValidationStatus')) fail(`${seg}: no income path rule`)
    for (const rule of rules) { checkRule(rule, seg); seen(rule.code, segment.segmentCode) }
    for (const rule of segment.approvalPolicy?.capRules || []) { checkRule(rule, `${seg} capRules`); if (!(Number(rule.cap) > 0)) fail(`${seg} capRule ${rule.code}: cap missing`) }
    for (const method of segment.amountMethods || []) for (const rule of method.eligibilityRules || []) checkRule(rule, `${seg} ${method.code}`, { requireDescription: false })
  }
  const incomePolicy = schema?.globalPolicies?.incomePolicy
  if (incomePolicy && !STATUSES.has(incomePolicy.missingSalaryBehavior)) fail(`${where} incomePolicy.missingSalaryBehavior "${incomePolicy.missingSalaryBehavior}"`)
  return codes
}

// 1. schemas
for (const [version, schema] of Object.entries(FINNCUBE_SCHEMAS)) checkSchema(version, schema)

// 2. the production policy v3 must carry, so a schema edit cannot quietly drop a safety rule
const v3 = FINNCUBE_SCHEMAS[ENGINE_VERSIONS.FINNCUBE_V3]
const v3Global = new Map((v3?.globalRules || []).map((r) => [r.code, r]))
const REQUIRED_HARD_RULES = ['AGE_OUT_OF_RANGE', 'PRIOR_LOAN_DPD_30', 'DPD_3M_OVER_60', 'LOSS_BUCKET_24M', 'WRITE_OFF_2_PLUS', 'OVERDUE_ACCOUNTS_OVER_5']
for (const code of REQUIRED_HARD_RULES) {
  const rule = v3Global.get(code)
  if (!rule) fail(`[finncube_v3] required global rule ${code} is missing`)
  else if (rule.failureBehavior && rule.failureBehavior !== 'DECLINE') fail(`[finncube_v3] ${code} must decline, not ${rule.failureBehavior}`)
}
if (v3?.globalPolicies?.incomePolicy?.bureauIncomeFallback?.enabled) fail('[finncube_v3] bureauIncomeFallback is enabled: business rule is no loan without a verified salary')
if (v3?.globalPolicies?.incomePolicy?.missingSalaryBehavior !== 'HOLD_INCOME_PROOF') fail('[finncube_v3] missing salary must HOLD_INCOME_PROOF')
if (!v3?.globalPolicies?.exposureLadder?.enabled) fail('[finncube_v3] exposure ladder is switched off')
for (const segment of v3?.segments || []) {
  if (!(Number(segment.approvalPolicy?.firstLoanCap) > 0)) fail(`[finncube_v3] ${segment.segmentCode}: firstLoanCap missing`)
  if (!(segment.mandatoryRules || []).some((r) => r.field === 'aaBounceCountLast3Months')) fail(`[finncube_v3] ${segment.segmentCode}: no 3-month AA return rule`)
}

// 3. engine defaults the server will boot with
if (DEFAULT_ACTIVE_ENGINE_VERSION !== ENGINE_VERSIONS.FINNCUBE_V3) fail(`active engine default is ${DEFAULT_ACTIVE_ENGINE_VERSION}, expected finncube_v3 (BRE_ENGINE_VERSION env?)`)
if (DEFAULT_SHADOW_ENGINE_VERSION !== ENGINE_VERSIONS.FINNCUBE_V2) fail(`shadow engine default is "${DEFAULT_SHADOW_ENGINE_VERSION}", expected finncube_v2`)

// 4. test scripts
const tests = quick
  ? ['test-finncube-v3.js']
  : ['test-finncube-v3.js', 'test-aa-emi-bounce-policy.js', 'test-user-hint-salary.js', 'test-finncube-bre-scenarios.js', 'test-finncube-600-750.js', 'test-final-offer-pipeline.js']
for (const script of tests) {
  const result = spawnSync(process.execPath, [path.join(__dirname, script)], { encoding: 'utf8', env: { ...process.env, BRE_ENGINE_VERSION: '', BRE_SHADOW_ENGINE_VERSION: '' } })
  if (result.status !== 0) fail(`${script} failed:\n${String(result.stderr || result.stdout).split('\n').slice(-12).join('\n')}`)
}

if (problems.length) {
  console.error(`BRE preflight FAILED (${problems.length}):`)
  for (const item of problems) console.error(' -', item)
  process.exit(1)
}
console.log(`BRE preflight ok: active ${DEFAULT_ACTIVE_ENGINE_VERSION}, shadow ${DEFAULT_SHADOW_ENGINE_VERSION}, ${Object.keys(FINNCUBE_SCHEMAS).length} schemas, ${tests.length} test script(s)`)
