const assert = require('node:assert/strict')

const { evaluateFinncubeV2 } = require('../businessRules/eligibilityRuleEngine')
const { deriveAaEmiBounceSignals } = require('../services/underwritingSignals')

function isoMonthsAgo(monthsAgo) {
  const date = new Date()
  date.setUTCMonth(date.getUTCMonth() - monthsAgo)
  return date.toISOString()
}

function aaTransaction(monthsAgo, narration) {
  return {
    transactionTimestamp: isoMonthsAgo(monthsAgo),
    narration
  }
}

const sixMonthCoverage = [aaTransaction(7, 'Salary credit')]
const twoEmiReturns = deriveAaEmiBounceSignals([
  ...sixMonthCoverage,
  aaTransaction(1, 'NACH EMI RETURN'),
  aaTransaction(3, 'ECS loan EMI bounced')
])
assert.equal(twoEmiReturns.aaEmiBounceCountLast6Months, 2, 'two detected EMI returns must stay eligible for the bounce rule')

const threeEmiReturns = deriveAaEmiBounceSignals([
  ...sixMonthCoverage,
  aaTransaction(1, 'NACH EMI RETURN'),
  aaTransaction(2, 'ECS loan EMI bounced'),
  aaTransaction(4, 'ACH mandate returned')
])
assert.equal(threeEmiReturns.aaEmiBounceCountLast6Months, 3, 'three detected EMI returns must be counted')

const incompleteHistory = deriveAaEmiBounceSignals([
  aaTransaction(1, 'NACH EMI RETURN'),
  aaTransaction(2, 'Salary credit')
])
assert.equal(incompleteHistory.aaEmiBounceCountLast6Months, null, 'incomplete six-month AA history must not be treated as zero returns')

const cleanPrimeSnapshot = {
  cibilScore: 680,
  monthlySalary: 50000,
  totalSalary: 50000,
  salarySource: 'ACCOUNT_AGGREGATOR',
  incomeValidationStatus: 'AA_SALARY_VERIFIED',
  totalBorrowingLast24Months: 50000,
  overdueAmountLast3Months: 0,
  maxDpdLast3Months: 0,
  writeOffLast3Months: 0,
  defaultLast3Months: 0,
  settlementLast3Months: 0,
  aaBounceCountLast1Month: 0,
  aaEmiBounceCountLast6Months: 2
}

const approvedAtTwoReturns = evaluateFinncubeV2(cleanPrimeSnapshot)
assert.equal(approvedAtTwoReturns.decisionStatus, 'APPROVED', 'two EMI returns must not block an otherwise clean case')

const manualAtThreeReturns = evaluateFinncubeV2({
  ...cleanPrimeSnapshot,
  aaEmiBounceCountLast6Months: 3
})
assert.equal(manualAtThreeReturns.decisionStatus, 'MANUAL_REVIEW', 'three EMI returns must require manual review')
assert.equal(manualAtThreeReturns.ruleCode, 'PR_007B')
assert.equal(manualAtThreeReturns.approved, false)

const manualGenericRecentReturn = evaluateFinncubeV2({
  ...cleanPrimeSnapshot,
  aaBounceCountLast1Month: 1
})
assert.equal(manualGenericRecentReturn.decisionStatus, 'MANUAL_REVIEW', 'an unclassified recent return must stay with a human reviewer')
assert.equal(manualGenericRecentReturn.ruleCode, 'PR_007A')

const manualLowScore = evaluateFinncubeV2({
  cibilScore: 550,
  monthlySalary: 50000,
  totalSalary: 50000,
  salarySource: 'ACCOUNT_AGGREGATOR',
  incomeValidationStatus: 'AA_SALARY_VERIFIED',
  settlementLast3Months: 0,
  defaultLast3Months: 0,
  overdueAmountLast3Months: 0,
  aaEmiBounceCountLast6Months: 3
})
assert.equal(manualLowScore.decisionStatus, 'MANUAL_REVIEW')
assert.equal(manualLowScore.ruleCode, 'SB_005')

const manualNoScore = evaluateFinncubeV2({
  cibilScore: null,
  monthlySalary: 50000,
  totalSalary: 50000,
  salarySource: 'ACCOUNT_AGGREGATOR',
  incomeValidationStatus: 'AA_SALARY_VERIFIED',
  aaEmiBounceCountLast6Months: 3
})
assert.equal(manualNoScore.decisionStatus, 'MANUAL_REVIEW')
assert.equal(manualNoScore.ruleCode, 'NTC_002')

const manualHighScore = evaluateFinncubeV2({
  cibilScore: 750,
  monthlySalary: 50000,
  totalSalary: 50000,
  salarySource: 'ACCOUNT_AGGREGATOR',
  incomeValidationStatus: 'AA_SALARY_VERIFIED',
  settlementLast3Years: 0,
  aaEmiBounceCountLast6Months: 3
})
assert.equal(manualHighScore.decisionStatus, 'MANUAL_REVIEW')
assert.equal(manualHighScore.ruleCode, 'SP_005')

const declineStillWins = evaluateFinncubeV2({
  ...cleanPrimeSnapshot,
  aaEmiBounceCountLast6Months: 3,
  defaultLast3Months: 1
})
assert.equal(declineStillWins.decisionStatus, 'DECLINED', 'a hard credit failure must not be converted into manual review')
assert.equal(declineStillWins.ruleCode, 'PR_006B')

console.log(JSON.stringify({
  twoEmiReturns: twoEmiReturns.aaEmiBounceCountLast6Months,
  threeEmiReturns: threeEmiReturns.aaEmiBounceCountLast6Months,
  approvedAtTwoReturns: approvedAtTwoReturns.decisionStatus,
  manualAtThreeReturns: manualAtThreeReturns.decisionStatus,
  manualGenericRecentReturn: manualGenericRecentReturn.decisionStatus,
  manualLowScore: manualLowScore.decisionStatus,
  manualNoScore: manualNoScore.decisionStatus,
  manualHighScore: manualHighScore.decisionStatus,
  hardFailureAtThreeReturns: declineStillWins.decisionStatus
}, null, 2))
