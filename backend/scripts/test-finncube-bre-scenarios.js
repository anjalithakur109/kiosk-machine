const { buildFinncubeUnderwritingSnapshot, evaluateEligibilityDecision, ENGINE_VERSIONS } = require('../businessRules/eligibilityRuleEngine')
const { deriveCrifUnderwritingSignals } = require('../services/underwritingSignals')

function evaluateSnapshotCase(name, input) {
  // These fixture-only cases represent a known clean six-month AA history unless
  // a case explicitly overrides the value below.
  const normalizedInput = {
    aaEmiBounceCountLast6Months: 0,
    ...input
  }
  const snapshot = buildFinncubeUnderwritingSnapshot({
    reqBody: normalizedInput,
    extra: normalizedInput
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
    kind: 'decision',
    segmentCode: decision.segmentCode,
    decisionStatus: decision.decisionStatus,
    amount: decision.amount,
    ruleCode: decision.ruleCode,
    incomeValidationStatus: underwritingSnapshot.incomeValidationStatus,
    amountCalculation: decision?.checks?.amountCalculation || null,
    reasons: (decision.reasons || []).map((reason) => ({
      code: reason.code,
      category: reason.category,
      field: reason.field || null
    }))
  }
}

function evaluateDerivedSignalCase(name, creditReport) {
  const derived = deriveCrifUnderwritingSignals(creditReport)
  return {
    name,
    kind: 'derived_signals',
    maxDpdLast3Months: derived.maxDpdLast3Months,
    recentPersonalLoanAmountLast3Months: derived.recentPersonalLoanAmountLast3Months,
    totalBorrowingLast24Months: derived.totalBorrowingLast24Months,
    estimatedSalaryFromBureau: derived.estimatedSalaryFromBureau,
    bureauEstimatedLoanAmount: derived.bureauEstimatedLoanAmount,
    netSurplusIncomeEstimateAmount: derived.netSurplusIncomeEstimateAmount
  }
}

const cases = [
  evaluateSnapshotCase('Phase 1: No score with AA salary 30k -> fixed 10k', {
    cibilScore: null,
    monthlySalary: 30000,
    totalSalary: 30000,
    salarySource: 'ACCOUNT_AGGREGATOR'
  }),
  evaluateSnapshotCase('Phase 1: No score with salary at 20k -> fixed 10k', {
    cibilScore: null,
    monthlySalary: 20000,
    totalSalary: 20000,
    salarySource: 'ACCOUNT_AGGREGATOR'
  }),
  evaluateSnapshotCase('Phase 2: CIBIL 550, clean salary path -> 16000', {
    cibilScore: 550,
    monthlySalary: 40000,
    totalSalary: 40000,
    salarySource: 'ACCOUNT_AGGREGATOR',
    settlementLast3Months: 0,
    defaultLast3Months: 0,
    overdueAmountLast3Months: 0
  }),
  evaluateSnapshotCase('Phase 2: CIBIL 550, settlement in 3 months -> reject', {
    cibilScore: 550,
    monthlySalary: 40000,
    totalSalary: 40000,
    salarySource: 'ACCOUNT_AGGREGATOR',
    settlementLast3Months: 1,
    defaultLast3Months: 0,
    overdueAmountLast3Months: 0
  }),
  evaluateSnapshotCase('Phase 3A: CIBIL 680, AA salary path -> 36000', {
    cibilScore: 680,
    monthlySalary: 90000,
    totalSalary: 90000,
    salarySource: 'ACCOUNT_AGGREGATOR',
    recentPersonalLoanAmountLast3Months: 30000,
    totalBorrowingLast24Months: 120000,
    overdueAmountLast3Months: 0,
    overdueAmountLast6Months: 0,
    maxDpdLast3Months: 0,
    writeOffLast3Months: 0,
    defaultLast3Months: 0,
    settlementLast3Months: 0,
    aaBounceCountLast1Month: 0,
    aaBounceCountLast3Months: 1
  }),
  evaluateSnapshotCase('Phase 3B: CIBIL 680, bureau-only income path remains declined without verified salary', {
    cibilScore: 680,
    recentPersonalLoanAmountLast3Months: 25000,
    totalBorrowingLast24Months: 75000,
    overdueAmountLast6Months: 0,
    maxDpdLast3Months: 0,
    writeOffLast3Months: 0,
    defaultLast3Months: 0,
    settlementLast3Months: 0,
    aaBounceCountLast1Month: 0,
    aaBounceCountLast3Months: 0,
    hasBureauLoanSignal: true,
    estimatedSalaryFromBureau: 40000,
    bureauEstimatedLoanAmount: 16000
  }),
  evaluateSnapshotCase('Phase 3C: CIBIL 680, salary method remains preferred over other amount methods', {
    cibilScore: 680,
    monthlySalary: 90000,
    totalSalary: 90000,
    salarySource: 'ACCOUNT_AGGREGATOR',
    recentPersonalLoanAmountLast3Months: 30000,
    totalBorrowingLast24Months: 120000,
    overdueAmountLast3Months: 0,
    overdueAmountLast6Months: 0,
    maxDpdLast3Months: 0,
    writeOffLast3Months: 0,
    defaultLast3Months: 0,
    settlementLast3Months: 0,
    aaBounceCountLast1Month: 0,
    aaBounceCountLast3Months: 0,
    averageEligibleAaCreditsLast6Months: 22000,
    netSurplusIncomeEstimateAmount: 30000
  }),
  evaluateSnapshotCase('Phase 3: CIBIL 680, generic AA return in last month -> manual review', {
    cibilScore: 680,
    monthlySalary: 90000,
    totalSalary: 90000,
    salarySource: 'ACCOUNT_AGGREGATOR',
    recentPersonalLoanAmountLast3Months: 30000,
    totalBorrowingLast24Months: 120000,
    overdueAmountLast3Months: 0,
    maxDpdLast3Months: 0,
    writeOffLast3Months: 0,
    defaultLast3Months: 0,
    settlementLast3Months: 0,
    aaBounceCountLast1Month: 1
  }),
  evaluateSnapshotCase('Phase 3: CIBIL 680, 3 EMI returns in 6 months -> manual review', {
    cibilScore: 680,
    monthlySalary: 90000,
    totalSalary: 90000,
    salarySource: 'ACCOUNT_AGGREGATOR',
    recentPersonalLoanAmountLast3Months: 30000,
    totalBorrowingLast24Months: 120000,
    overdueAmountLast3Months: 0,
    maxDpdLast3Months: 0,
    writeOffLast3Months: 0,
    defaultLast3Months: 0,
    settlementLast3Months: 0,
    aaBounceCountLast1Month: 0,
    aaEmiBounceCountLast6Months: 3
  }),
  evaluateSnapshotCase('Phase 4: CIBIL 780, AA salary, no active loans -> 80000', {
    cibilScore: 780,
    monthlySalary: 160000,
    totalSalary: 160000,
    salarySource: 'ACCOUNT_AGGREGATOR',
    settlementLast3Years: 0,
    activeLoansCount: 0,
    hasBureauLoanSignal: true
  }),
  evaluateSnapshotCase('Phase 4B: CIBIL 780, salary and bureau average -> 42000', {
    cibilScore: 780,
    monthlySalary: 100000,
    totalSalary: 100000,
    salarySource: 'ACCOUNT_AGGREGATOR',
    settlementLast3Years: 0,
    activeLoansCount: 0,
    hasBureauLoanSignal: true,
    bureauEstimatedLoanAmount: 20000
  }),
  evaluateSnapshotCase('Phase 4: CIBIL 780 with active loans -> reject', {
    cibilScore: 780,
    monthlySalary: 160000,
    totalSalary: 160000,
    salarySource: 'ACCOUNT_AGGREGATOR',
    settlementLast3Years: 0,
    activeLoansCount: 1,
    hasBureauLoanSignal: true
  }),
  evaluateDerivedSignalCase('Derived signals: payday-loan average and total borrowing', {
    creditScore: 680,
    goodRepaymentHistoryRecently: true,
    accountSummary: {
      'PRIMARY-ACCOUNTS-SUMMARY': {
        'TOTAL-AMT-OVERDUE': '0'
      }
    },
    normalizedTradelines: [
      {
        typeText: 'Personal Loan',
        amount: 25000,
        disbursedDate: '2026-03-01',
        closedDate: '2026-03-20',
        accountStatus: 'closed',
        isClosed: true,
        maxDpdLast3Months: 0
      },
      {
        typeText: 'Personal Loan',
        amount: 15000,
        disbursedDate: '2026-01-10',
        closedDate: '2026-01-25',
        accountStatus: 'closed',
        isClosed: true,
        maxDpdLast3Months: 3
      },
      {
        typeText: 'Personal Loan',
        amount: 8000,
        disbursedDate: '2025-11-15',
        closedDate: '2025-11-25',
        accountStatus: 'closed',
        isClosed: true,
        maxDpdLast3Months: 1
      }
    ]
  }),
  evaluateDerivedSignalCase('Derived signals: active-loan income estimate now conservative', {
    creditScore: 680,
    goodRepaymentHistoryRecently: true,
    accountSummary: {
      'PRIMARY-ACCOUNTS-SUMMARY': {
        'TOTAL-AMT-OVERDUE': '0'
      }
    },
    normalizedTradelines: [
      {
        typeText: 'Personal Loan',
        amount: 100000,
        currentBalance: 100000,
        accountStatus: 'active',
        isClosed: false,
        maxDpdLast3Months: 4
      },
      {
        typeText: 'Car Loan',
        amount: 300000,
        currentBalance: 300000,
        accountStatus: 'active',
        isClosed: false,
        maxDpdLast3Months: 2
      }
    ]
  })
]

console.log(JSON.stringify(cases, null, 2))
