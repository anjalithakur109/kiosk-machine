const assert = require('assert')
const { deriveCrifUnderwritingSignals } = require('../services/underwritingSignals')

const crifReport = {
  creditScore: 731,
  goodRepaymentHistoryRecently: true,
  accountSummary: {
    'PERFORM-ATTRIBUTES': [
      {
        'ATTR-NAME': 'NEW-DELINQ-ACCOUNT-IN-LAST-SIX-MONTHS',
        'ATTR-VALUE': '0'
      },
      {
        'ATTR-NAME': 'NUMBER-OF-LOANS-DELINQUENT-IN-LAST-12-MONTHS',
        'ATTR-VALUE': '0'
      },
      {
        'ATTR-NAME': 'MAX-DELINQ-INCREASE-12-MONTHS',
        'ATTR-VALUE': '0'
      },
      {
        'ATTR-NAME': 'TOTAL-DELINQ-INCREASE-12-MONTHS',
        'ATTR-VALUE': '0'
      }
    ]
  },
  normalizedTradelines: [
    {
      typeText: 'education loan',
      amount: 370000,
      currentBalance: 325564,
      accountStatus: 'active',
      isClosed: false,
      dpdSource: 'REPAYMENT-TENURE',
      maxDpdLast3Months: 236
    }
  ]
}

const derived = deriveCrifUnderwritingSignals(crifReport)

assert.strictEqual(derived.maxDpdLast3Months, 0, 'repayment tenure must not be treated as DPD')

console.log(JSON.stringify({
  ok: true,
  maxDpdLast3Months: derived.maxDpdLast3Months
}, null, 2))
