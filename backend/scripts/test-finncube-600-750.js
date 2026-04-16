const { buildFinncubeUnderwritingSnapshot, evaluateEligibilityDecision, ENGINE_VERSIONS } = require('../businessRules/eligibilityRuleEngine')

function runCase(name, input) {
  const snapshot = buildFinncubeUnderwritingSnapshot({
    reqBody: input,
    extra: input
  })

  const { decision, underwritingSnapshot } = evaluateEligibilityDecision({
    creditReport: {},
    legacyConfig: {},
    underwritingSnapshot: snapshot,
    activeEngineVersion: ENGINE_VERSIONS.FINNCUBE_V2,
    shadowEngineVersion: '',
    fallbackToLegacyOnInsufficientData: false
  })

  return {
    name,
    decisionStatus: decision.decisionStatus,
    approved: decision.approved,
    amount: decision.amount,
    offeredAmount: decision.offeredAmount,
    ruleCode: decision.ruleCode,
    segmentCode: decision.segmentCode,
    pricing: decision.pricing,
    amountCalculation: decision?.checks?.amountCalculation || null,
    incomeValidationStatus: underwritingSnapshot.incomeValidationStatus,
    snapshot: underwritingSnapshot,
    reasons: decision.reasons || []
  }
}

const cases = [
  {
    name: 'AA salary happy path -> 40% of salary',
    input: {
      cibilScore: 680,
      totalSalary: 90000,
      monthlySalary: 90000,
      salarySource: 'ACCOUNT_AGGREGATOR',
      recentPersonalLoanAmountLast3Months: 30000,
      totalBorrowingLast24Months: 120000,
      overdueAmountLast6Months: 0,
      maxDpdLast3Months: 0,
      writeOffLast3Months: 0,
      defaultLast3Months: 0,
      settlementLast3Months: 0,
      aaBounceCountLast1Month: 0,
      aaBounceCountLast3Months: 1
    }
  },
  {
    name: 'Reject when overdue last 6 months is above 25000',
    input: {
      cibilScore: 680,
      totalSalary: 90000,
      monthlySalary: 90000,
      salarySource: 'ACCOUNT_AGGREGATOR',
      recentPersonalLoanAmountLast3Months: 30000,
      totalBorrowingLast24Months: 120000,
      overdueAmountLast6Months: 26000,
      maxDpdLast3Months: 0,
      writeOffLast3Months: 0,
      defaultLast3Months: 0,
      settlementLast3Months: 0,
      aaBounceCountLast1Month: 0,
      aaBounceCountLast3Months: 1
    }
  },
  {
    name: 'Reject when max DPD last 3 months is above 5',
    input: {
      cibilScore: 680,
      totalSalary: 90000,
      monthlySalary: 90000,
      salarySource: 'ACCOUNT_AGGREGATOR',
      recentPersonalLoanAmountLast3Months: 30000,
      totalBorrowingLast24Months: 120000,
      overdueAmountLast6Months: 0,
      maxDpdLast3Months: 6,
      writeOffLast3Months: 0,
      defaultLast3Months: 0,
      settlementLast3Months: 0,
      aaBounceCountLast1Month: 0,
      aaBounceCountLast3Months: 1
    }
  },
  {
    name: 'Reject when AA bounce exists in last 1 month',
    input: {
      cibilScore: 680,
      totalSalary: 90000,
      monthlySalary: 90000,
      salarySource: 'ACCOUNT_AGGREGATOR',
      recentPersonalLoanAmountLast3Months: 30000,
      totalBorrowingLast24Months: 120000,
      overdueAmountLast6Months: 0,
      maxDpdLast3Months: 0,
      writeOffLast3Months: 0,
      defaultLast3Months: 0,
      settlementLast3Months: 0,
      aaBounceCountLast1Month: 1,
      aaBounceCountLast3Months: 1
    }
  },
  {
    name: 'Reject when AA bounce count in 3 months reaches 6',
    input: {
      cibilScore: 680,
      totalSalary: 90000,
      monthlySalary: 90000,
      salarySource: 'ACCOUNT_AGGREGATOR',
      recentPersonalLoanAmountLast3Months: 30000,
      totalBorrowingLast24Months: 120000,
      overdueAmountLast6Months: 0,
      maxDpdLast3Months: 0,
      writeOffLast3Months: 0,
      defaultLast3Months: 0,
      settlementLast3Months: 0,
      aaBounceCountLast1Month: 0,
      aaBounceCountLast3Months: 6
    }
  },
  {
    name: 'Bureau payday fallback amount -> 16000',
    input: {
      cibilScore: 680,
      salarySource: null,
      recentPersonalLoanAmountLast3Months: 25000,
      totalBorrowingLast24Months: 75000,
      overdueAmountLast6Months: 0,
      maxDpdLast3Months: 0,
      writeOffLast3Months: 0,
      defaultLast3Months: 0,
      settlementLast3Months: 0,
      aaBounceCountLast1Month: 0,
      aaBounceCountLast3Months: 0,
      estimatedSalaryFromBureau: 42000,
      bureauEstimatedLoanAmount: 16000,
      hasBureauLoanSignal: true
    }
  },
  {
    name: 'Lowest amount wins across multiple methods',
    input: {
      cibilScore: 680,
      totalSalary: 90000,
      monthlySalary: 90000,
      salarySource: 'ACCOUNT_AGGREGATOR',
      recentPersonalLoanAmountLast3Months: 30000,
      totalBorrowingLast24Months: 120000,
      overdueAmountLast6Months: 0,
      maxDpdLast3Months: 0,
      writeOffLast3Months: 0,
      defaultLast3Months: 0,
      settlementLast3Months: 0,
      aaBounceCountLast1Month: 0,
      aaBounceCountLast3Months: 0,
      averageEligibleAaCreditsLast6Months: 22000,
      netSurplusIncomeEstimateAmount: 30000
    }
  },
  {
    name: 'Salary path is capped at 50000',
    input: {
      cibilScore: 680,
      totalSalary: 200000,
      monthlySalary: 200000,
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
  },
  {
    name: 'Insufficient data when DPD is missing',
    input: {
      cibilScore: 680,
      totalSalary: 90000,
      monthlySalary: 90000,
      salarySource: 'ACCOUNT_AGGREGATOR',
      recentPersonalLoanAmountLast3Months: 30000,
      totalBorrowingLast24Months: 120000,
      overdueAmountLast6Months: 0,
      writeOffLast3Months: 0,
      defaultLast3Months: 0,
      settlementLast3Months: 0,
      aaBounceCountLast1Month: 0,
      aaBounceCountLast3Months: 0
    }
  },
  {
    name: 'Active-loan surplus method currently returns 55000 before cap',
    input: {
      cibilScore: 680,
      recentPersonalLoanAmountLast3Months: 30000,
      totalBorrowingLast24Months: 120000,
      overdueAmountLast6Months: 0,
      maxDpdLast3Months: 0,
      writeOffLast3Months: 0,
      defaultLast3Months: 0,
      settlementLast3Months: 0,
      aaBounceCountLast1Month: 0,
      aaBounceCountLast3Months: 0,
      hasBureauLoanSignal: true,
      netSurplusIncomeEstimateAmount: 55000
    }
  }
]

const results = cases.map((testCase) => runCase(testCase.name, testCase.input))
console.log(JSON.stringify(results, null, 2))
