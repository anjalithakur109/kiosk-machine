const test = require('node:test')
const assert = require('node:assert/strict')
const {
  MAX_SALARY_LOOKBACK_MONTHS,
  analyzeAaSalaryTransactions,
  analyzeAaSalaryDetailed,
  buildMonthlySalaryBreakdown,
  buildSalaryEvidence,
  _internal
} = require('../businessRules/salaryRuleEngine')

// All fixtures are synthetic. Reference date is the AA fetch date, not the newest transaction.
const REF = '2026-10-08T12:00:00Z'
const txn = (ts, amount, narration, counterParty = '', extra = {}) => ({
  transactionTimestamp: ts,
  txnType: 'CREDIT',
  amount,
  narration,
  counterParty,
  classification: extra.classification || 'MONEY TRANSFER',
  purpose: extra.purpose || 'TRANSFERS',
  txnMode: extra.txnMode || null,
  instrument: extra.instrument || null,
  ...(extra.txnType ? { txnType: extra.txnType } : {})
})
const debit = (ts, amount, narration, counterParty = '') => ({ ...txn(ts, amount, narration, counterParty), txnType: 'DEBIT' })

const neftEmployer = (ts, amount) => txn(ts, amount, 'NEFT/IDFB6220M8696486/FINTECH CLOUD PRIVATE LIMITE', 'FINTECH CLOUD')
const upiPerson = (ts, amount) => txn(ts, amount, 'UPI/rajeshk@okaxis/528121514054/Payment from PhonePe', 'RAJESH KUMAR', { classification: 'UPI' })

test('declared employer paying by NEFT for three months is HIGH-confidence salary', () => {
  const result = analyzeAaSalaryDetailed(
    [neftEmployer('2026-10-05 10:00:00', 37320), neftEmployer('2026-09-05 10:00:00', 37320), neftEmployer('2026-08-06 10:00:00', 36900)],
    { referenceDate: REF, hintCompanyName: 'Fintech Cloud', hintSalaryBracket: '25K_40K', customerName: 'Ravi Kumar' }
  )
  assert.equal(result.rejectionReason, null)
  assert.equal(result.salary.salaryDetectionMode, 'AA_3M_EMPLOYER_MATCH')
  assert.equal(result.salary.monthlySalary, 37320)
  assert.equal(result.salary.salaryCreditCountLast3Months, 3)
  assert.equal(result.salary.salaryCreditCountLastWindowMonths, 3)
  assert.equal(result.salary.confidence, 'HIGH')
  assert.equal(result.salary.inferredEmployerName, 'Fintech Cloud')
  assert.equal(result.salary.salaryEvidence.bracketMismatch, false)
})

test('without a hint the same credits are detected from the company-like payer', () => {
  const salary = analyzeAaSalaryTransactions(
    [neftEmployer('2026-10-05 10:00:00', 37320), neftEmployer('2026-09-05 10:00:00', 37320)],
    { referenceDate: REF }
  )
  assert.equal(salary.salaryDetectionMode, 'AA_2M_COMPANY_PATTERN')
  assert.equal(salary.confidence, 'LOW')
  assert.equal(salary.inferredEmployerName, 'fintech cloud')
})

test('a typo in the declared employer still matches, but a different fintech does not', () => {
  const fuzzy = analyzeAaSalaryTransactions(
    [neftEmployer('2026-10-05 10:00:00', 37320), neftEmployer('2026-09-05 10:00:00', 37320)],
    { referenceDate: REF, hintCompanyName: 'Fintch Cloud Pvt Ltd' }
  )
  assert.equal(fuzzy.salaryDetectionMode, 'AA_2M_EMPLOYER_MATCH')

  const other = analyzeAaSalaryTransactions(
    [txn('2026-10-05 10:00:00', 30000, 'NEFT/AUBLH20324290522/IDFBN FINTECH PRIVATE LIMITED', 'IDFBN FINTECH'),
      txn('2026-09-05 10:00:00', 30000, 'NEFT/AUBLH20324290511/IDFBN FINTECH PRIVATE LIMITED', 'IDFBN FINTECH')],
    { referenceDate: REF, hintCompanyName: 'Fintech Cloud' }
  )
  assert.equal(other.salaryDetectionMode, 'AA_2M_COMPANY_PATTERN', 'company-like, not an employer match')
})

test('a dormant account with one bare transfer, self top-ups and a lender credit yields no salary', () => {
  const rows = [
    txn('2025-10-08 21:13:02', 12000, 'MMT/IMPS/528121514054/Sent via Jupite/Ankit Chou/F', 'JUPITE ANKIT CHOU'),
    txn('2025-10-10 21:40:44', 9000, 'MMT/IMPS/528321239582/Sent via Jupite/Ankit Chou/F', 'JUPITE ANKIT CHOU'),
    txn('2025-10-24 23:20:37', 64980, 'BIL/INFT/EJS0171891/', 'MONEY TRANSFER', { instrument: 'INB/MB' }),
    txn('2025-10-30 16:28:14', 15000, 'MMT/IMPS/530316375324/FTTransferP2A/FlexSalary to', 'FLEXSALARY', { classification: 'BNPL', purpose: 'LIABILITY' })
  ]
  const stale = analyzeAaSalaryDetailed(rows, { referenceDate: REF, hintSalaryBracket: 'ABOVE_80K', customerName: 'Ankit Choudhary' })
  assert.equal(stale.salary, null)
  assert.equal(stale.rejectionReason, 'AA_DATA_STALE')
  assert.equal(stale.dataCoverage.stale, true)

  const fresh = analyzeAaSalaryDetailed(rows, { referenceDate: '2025-11-07T00:00:00Z', hintSalaryBracket: 'ABOVE_80K', customerName: 'Ankit Choudhary' })
  assert.equal(fresh.salary, null)
  assert.equal(fresh.rejectionReason, 'NO_IDENTIFIABLE_PAYER')
  assert.deepEqual(fresh.exclusionCounts, { SELF_TRANSFER: 1, UNIDENTIFIED_SOURCE: 1, LENDER_CREDIT: 1 })
})

test('UPI credits are never salary, however regular they are', () => {
  const result = analyzeAaSalaryDetailed(
    [upiPerson('2026-10-01 10:00:00', 25000), upiPerson('2026-09-01 10:00:00', 25000), upiPerson('2026-08-01 10:00:00', 25000), upiPerson('2026-07-01 10:00:00', 25000)],
    { referenceDate: REF }
  )
  assert.equal(result.salary, null)
  assert.equal(result.rejectionReason, 'ONLY_UPI_CREDITS')
  assert.equal(result.exclusionCounts.UPI_RAIL, 4)
})

test('a salary that stopped more than 45 days ago is stale, not current income', () => {
  const result = analyzeAaSalaryDetailed(
    [neftEmployer('2026-08-05 10:00:00', 40000), neftEmployer('2026-07-05 10:00:00', 40000), neftEmployer('2026-06-05 10:00:00', 40000),
      // the account itself is still active, only the salary stopped
      debit('2026-10-06 10:00:00', 450, 'UPI/swiggy@axisbank/1234', 'SWIGGY')],
    { referenceDate: REF, hintCompanyName: 'Fintech Cloud' }
  )
  assert.equal(result.salary, null)
  assert.equal(result.dataCoverage.stale, false)
  assert.equal(result.rejectionReason, 'SALARY_STALE')
  assert.equal(result.staleSalary.evidenceLevel, 'EMPLOYER_MATCH')
  assert.equal(result.staleSalary.eventCount, 3)
})

test('a single employer credit is never enough', () => {
  const result = analyzeAaSalaryDetailed([neftEmployer('2026-10-05 10:00:00', 90000)], { referenceDate: REF, hintCompanyName: 'Fintech Cloud', hintSalaryBracket: 'ABOVE_80K' })
  assert.equal(result.salary, null)
  assert.equal(result.rejectionReason, 'INSUFFICIENT_SALARY_MONTHS')
  assert.equal(result.candidates[0].status, 'INSUFFICIENT_EVENTS')
})

test('salary paid in two parts within a month is one pay event', () => {
  const part = (ts, amount) => txn(ts, amount, 'NEFT/N27826/BRANDLOOM CONSULTING LLP', 'BRANDLOOM CONSULTING')
  const salary = analyzeAaSalaryTransactions(
    [part('2026-10-01 10:00:00', 20000), part('2026-10-12 10:00:00', 15000),
      part('2026-09-01 10:00:00', 20000), part('2026-09-12 10:00:00', 15000),
      part('2026-08-01 10:00:00', 20000), part('2026-08-13 10:00:00', 15000)],
    { referenceDate: REF }
  )
  assert.equal(salary.monthlySalary, 35000)
  assert.equal(salary.matchedMonthCount, 3)
})

test('a bonus month does not break the run and the figure is the median', () => {
  const salary = analyzeAaSalaryTransactions(
    [neftEmployer('2026-10-03 10:00:00', 55000), neftEmployer('2026-09-03 10:00:00', 38000), neftEmployer('2026-08-03 10:00:00', 40000)],
    { referenceDate: REF }
  )
  assert.equal(salary.matchedMonthCount, 3)
  assert.equal(salary.monthlySalary, 40000)
})

test('fuzzy declared-employer matching keeps month-boundary salary credits separate and excludes a partial latest month', () => {
  const experion = (ts, amount, suffix = 'SALARY') => txn(
    ts,
    amount,
    `FT- 50200027819717 - EXPERION TECHNOLOGIES INDIA PVT LTD- ${suffix}`,
    `EXPERION TECHNOLOGIES ${suffix}`,
    { classification: 'SALARY', purpose: 'SALARY' }
  )
  const salary = analyzeAaSalaryTransactions([
    experion('2026-10-16 10:00:00', 70800, ''),
    experion('2026-09-30 10:00:00', 118360, 'SALARY SEPT 2026'),
    experion('2026-08-31 10:00:00', 142987, 'SALARY AUGUST 2026'),
    experion('2026-07-31 10:00:00', 119123, 'SALARY JULY 2026'),
    experion('2026-06-30 10:00:00', 124647, 'SALARY JUNE 2026'),
    experion('2026-05-31 10:00:00', 100484, 'SALARY MAY 2026')
  ], {
    referenceDate: '2026-10-24T00:00:00Z',
    hintCompanyName: 'Experion Private Limited',
    hintSalaryBracket: 'ABOVE_80K'
  })

  assert.equal(salary.salaryDetectionMode, 'AA_5M_EMPLOYER_MATCH')
  assert.equal(salary.monthlySalary, 119123)
  assert.equal(salary.matchedMonthCount, 5)
  assert.equal(salary.latestSalaryAmount, 118360)
  assert.match(salary.latestSalaryNarration, /SALARY SEPT 2026/)
})

test('a month far below the others ends the run', () => {
  const salary = analyzeAaSalaryTransactions(
    [neftEmployer('2026-10-03 10:00:00', 40000), neftEmployer('2026-09-03 10:00:00', 40000), neftEmployer('2026-08-03 10:00:00', 12000)],
    { referenceDate: REF }
  )
  assert.equal(salary.matchedMonthCount, 2)
})

test('money that comes back from the same person within days is a round trip', () => {
  const rows = []
  for (const month of ['2026-10', '2026-09', '2026-08']) {
    rows.push(txn(`${month}-02 10:00:00`, 50000, `NEFT/N1234/RAHUL SHARMA`, 'RAHUL SHARMA'))
    rows.push(debit(`${month}-03 10:00:00`, 50000, `NEFT/N1235/RAHUL SHARMA`, 'RAHUL SHARMA'))
  }
  const result = analyzeAaSalaryDetailed(rows, { referenceDate: REF })
  assert.equal(result.salary, null)
  assert.equal(result.exclusionCounts.ROUND_TRIP, 3)
})

test('"SALARY <month>" narrations with no payer group as one keyword source', () => {
  const salary = analyzeAaSalaryTransactions(
    [txn('2026-10-01 10:00:00', 28000, 'MMT/IMPS/530313913571/SALARY SEP 2026', ''),
      txn('2026-09-01 10:00:00', 28000, 'MMT/IMPS/530313913570/SALARY AUG 2026', '')],
    { referenceDate: REF, customerName: 'Ravi Kumar' }
  )
  assert.equal(salary.salaryDetectionMode, 'AA_2M_SALARY_KEYWORD')
  assert.equal(salary.confidence, 'MEDIUM')
})

test('"SALARY" sent by the customer to themselves is a self transfer', () => {
  const result = analyzeAaSalaryDetailed(
    [txn('2026-10-01 10:00:00', 28000, 'MMT/IMPS/530313913571/SALARY/RAVI KUMAR/HDFC', 'RAVI KUMAR'),
      txn('2026-09-01 10:00:00', 28000, 'MMT/IMPS/530313913570/SALARY/RAVI KUMAR/HDFC', 'RAVI KUMAR')],
    { referenceDate: REF, customerName: 'Ravi Kumar' }
  )
  assert.equal(result.salary, null)
  assert.equal(result.exclusionCounts.SELF_TRANSFER, 2)
})

test('a lender that has "salary" in its brand is a lender credit', () => {
  const flex = (ts) => txn(ts, 15000, 'MMT/IMPS/530316375324/FTTransferP2A/FlexSalary to', 'FLEXSALARY')
  const result = analyzeAaSalaryDetailed([flex('2026-10-01 10:00:00'), flex('2026-09-01 10:00:00'), flex('2026-08-01 10:00:00')], { referenceDate: REF })
  assert.equal(result.salary, null)
  assert.equal(result.exclusionCounts.LENDER_CREDIT, 3)
})

test('an individual paying by IMPS needs three months and reads as LOW confidence', () => {
  const imps = (ts) => txn(ts, 22000, 'MMT/IMPS/530313913571/SUNIL VERMA/SBIN', 'SUNIL VERMA')
  const two = analyzeAaSalaryDetailed([imps('2026-10-01 10:00:00'), imps('2026-09-01 10:00:00')], { referenceDate: REF, customerName: 'Ravi Kumar' })
  assert.equal(two.salary, null)
  assert.equal(two.rejectionReason, 'INSUFFICIENT_SALARY_MONTHS')

  const three = analyzeAaSalaryTransactions([imps('2026-10-01 10:00:00'), imps('2026-09-01 10:00:00'), imps('2026-08-01 10:00:00')], { referenceDate: REF, customerName: 'Ravi Kumar' })
  assert.equal(three.salaryDetectionMode, 'AA_3M_FIXED_CREDIT_PATTERN')
  assert.equal(three.confidence, 'LOW')
})

test('the best payer wins when several recur', () => {
  const rows = [
    neftEmployer('2026-10-05 10:00:00', 37320), neftEmployer('2026-09-05 10:00:00', 37320),
    txn('2026-10-02 10:00:00', 15000, 'NEFT/N1/SUNIL VERMA', 'SUNIL VERMA'),
    txn('2026-09-02 10:00:00', 15000, 'NEFT/N2/SUNIL VERMA', 'SUNIL VERMA'),
    txn('2026-08-02 10:00:00', 15000, 'NEFT/N3/SUNIL VERMA', 'SUNIL VERMA')
  ]
  const result = analyzeAaSalaryDetailed(rows, { referenceDate: REF, hintCompanyName: 'Fintech Cloud', customerName: 'Ravi Kumar' })
  assert.equal(result.salary.monthlySalary, 37320)
  assert.equal(result.salary.salaryEvidence.evidenceLevel, 'EMPLOYER_MATCH')
  assert.equal(result.otherRecurringIncome.length, 0, 'a qualifying second payer is not "other income"')
  assert.equal(result.candidates.length, 2)
})

test('salary evidence counts employer-like payers only', () => {
  const evidence = buildSalaryEvidence([neftEmployer('2026-10-05 10:00:00', 37320), txn('2026-10-02 10:00:00', 15000, 'NEFT/N1/SUNIL VERMA', 'SUNIL VERMA')], { referenceDate: REF })
  assert.equal(evidence.salaryLikeCreditCount, 1)
  assert.equal(evidence.inferredEmployerName, 'fintech cloud')
})

test('the monthly breakdown covers the six-month lookback', () => {
  assert.equal(MAX_SALARY_LOOKBACK_MONTHS, 6)
  const breakdown = buildMonthlySalaryBreakdown([{ transactionDate: '2026-10-05 10:00:00', amount: 100 }], new Date(REF))
  assert.equal(breakdown.length, 6)
  assert.deepEqual(breakdown.map((item) => item.month), ['2026-10', '2026-09', '2026-08', '2026-07', '2026-06', '2026-05'])
})

test('payer extraction strips rails, references, banks and the customer name', () => {
  const { extractPayerName, detectRail } = _internal
  const own = ['ravi', 'kumar']
  assert.equal(extractPayerName({ narration: 'NEFT Cr-ICIC0000123-PAYTM SERVICES PVT LTD-RAVI KUMAR-N123456', counterParty: '' }, own), 'paytm services')
  assert.equal(extractPayerName({ narration: 'BIL/INFT/EJS0171891/', counterParty: 'MONEY TRANSFER' }, own), '')
  assert.equal(extractPayerName({ narration: 'MMT/IMPS/528121514054/Sent via Jupite/Ankit Chou/F', counterParty: 'JUPITE ANKIT CHOU' }, ['ankit', 'choudhary']), 'jupite')
  assert.equal(detectRail({ narration: 'UPI/rajeshk@okaxis/1234', counterParty: '' }), 'UPI')
  assert.equal(detectRail({ narration: 'BIL/INFT/EJS0171891/', counterParty: '', instrument: 'INB/MB' }), 'INTERNAL')
})

test('month-stamped narrations and bank prefixes still group as one employer', () => {
  const rows = [
    txn('2026-10-03 10:00:00', 77592, 'FT- SALARY AND TB SEP26-5020', 'SEP26 PQE INDIA PRIVATE LIMITED'),
    txn('2026-09-03 10:00:00', 77592, 'FT- SALARY AND TB AUG26-5020', 'AUG26 PQE INDIA PRIVATE LIMITED'),
    txn('2026-08-03 10:00:00', 77592, 'FT- SALARY AND TB JUL26-5020', 'JUL26 PQE INDIA PRIVATE LIMITED')
  ]
  const salary = analyzeAaSalaryTransactions(rows, { referenceDate: REF, hintCompanyName: 'PQE INDIA PRIVATE LIMITED' })
  assert.equal(salary.salaryDetectionMode, 'AA_3M_EMPLOYER_MATCH')
  assert.equal(salary.monthlySalary, 77592)

  const prefixed = [
    txn('2026-10-06 10:00:00', 52813, 'NEFT-FBPT262747562727-LIVPURE SMART HOMES PVT LTD', 'FBPT LIVPURE SMART H'),
    txn('2026-09-06 10:00:00', 52813, 'NEFT-FBPT262445645412-LIVPURE SMART HOMES PVT LTD', 'LIVPURE SMART HOMES'),
    txn('2026-08-06 10:00:00', 52813, 'NEFT-FBPT262100000001-LIVPURE SMART HOMES PVT LTD', 'LIVPURE SMART HOMES PVT')
  ]
  const merged = analyzeAaSalaryTransactions(prefixed, { referenceDate: REF })
  assert.equal(merged.matchedMonthCount, 3)
})

test('a truncated employer name still matches when its distinctive word is present', () => {
  const rows = [
    txn('2026-10-03 10:00:00', 211532, 'DEP TFR - - NEFT*BNPA0009009*VOLKSWAGEN GROU', ''),
    txn('2026-09-03 10:00:00', 211532, 'DEP TFR - - NEFT*BNPA0009008*VOLKSWAGEN GROU', '')
  ]
  const salary = analyzeAaSalaryTransactions(rows, { referenceDate: REF, hintCompanyName: 'Volkswagen Group Sales India Pvt Ltd' })
  assert.equal(salary.salaryDetectionMode, 'AA_2M_EMPLOYER_MATCH')
})

test('a finance company paying twice is a lender, not an employer', () => {
  const rows = [
    txn('2026-10-03 10:00:00', 10804, 'N/IN42618554514868/CIC RAGHAVI FINANCE LTD', 'CIC RAGHAVI FINANCE'),
    txn('2026-09-03 10:00:00', 10804, 'N/IN42618554514860/CIC RAGHAVI FINANCE LTD', 'CIC RAGHAVI FINANCE')
  ]
  const result = analyzeAaSalaryDetailed(rows, { referenceDate: REF, hintCompanyName: 'Magnum Networks' })
  assert.equal(result.salary, null)
  assert.equal(result.exclusionCounts.LENDER_CREDIT, 2)

  // ...unless the customer says that is their employer, or the credit is marked as salary.
  const declared = analyzeAaSalaryTransactions(rows, { referenceDate: REF, hintCompanyName: 'CIC Raghavi Finance' })
  assert.equal(declared.salaryDetectionMode, 'AA_2M_EMPLOYER_MATCH')
})

test('an individual\'s transfers are not the salary when the declared employer is in the statement', () => {
  const rows = [
    txn('2026-08-05 10:00:00', 120000, 'INF/INFT/046042245851/SALARY/S GLOBAL PHARMA', 'S GLOBAL PHARMA'),
    txn('2026-10-01 10:00:00', 38396, 'MMT/IMPS/1/SUNIL VERMA/SBIN', 'SUNIL VERMA'),
    txn('2026-09-01 10:00:00', 38396, 'MMT/IMPS/2/SUNIL VERMA/SBIN', 'SUNIL VERMA'),
    txn('2026-08-01 10:00:00', 38396, 'MMT/IMPS/3/SUNIL VERMA/SBIN', 'SUNIL VERMA')
  ]
  const result = analyzeAaSalaryDetailed(rows, { referenceDate: REF, hintCompanyName: 'S Global Pharma', customerName: 'Ravi Kumar' })
  assert.equal(result.salary, null)
  assert.equal(result.rejectionReason, 'SALARY_STALE')
  // with no declared employer in sight, the same transfers qualify at LOW confidence
  const alone = analyzeAaSalaryTransactions(rows.slice(1), { referenceDate: REF, customerName: 'Ravi Kumar' })
  assert.equal(alone.salaryDetectionMode, 'AA_3M_FIXED_CREDIT_PATTERN')
})

test('being paid by a company other than the declared employer is flagged and capped at LOW', () => {
  const rows = [
    txn('2026-10-03 10:00:00', 67914, 'NEFT/N1/JUBLEE DEALERS PVT LTD', 'JUBLEE DEALERS'),
    txn('2026-09-03 10:00:00', 67914, 'NEFT/N2/JUBLEE DEALERS PVT LTD', 'JUBLEE DEALERS'),
    txn('2026-08-03 10:00:00', 67914, 'NEFT/N3/JUBLEE DEALERS PVT LTD', 'JUBLEE DEALERS')
  ]
  const salary = analyzeAaSalaryTransactions(rows, { referenceDate: REF, hintCompanyName: 'Capgemini Engineering' })
  assert.equal(salary.salaryDetectionMode, 'AA_3M_COMPANY_PATTERN')
  assert.equal(salary.confidence, 'LOW')
  assert.equal(salary.salaryEvidence.employerMismatch, true)
})

test('a short month and random reference chunks do not break a year of payroll', () => {
  const payroll = (ts, amount, chunk) => txn(ts, amount, `DEP TFR - - NEFT*BNPA0009009*BNPAH${chunk}*VOLKSWAGEN GROU DHANKAWDI PUNE`, '')
  const rows = [
    payroll('2026-09-30 10:00:00', 211532, '2627 3EAUI'), payroll('2026-08-31 10:00:00', 99402, '2624 3ZKLM'),
    payroll('2026-07-31 10:00:00', 94801, '2621 2QWER'), payroll('2026-06-30 10:00:00', 209377, '2618 1ASDF'),
    payroll('2026-05-29 10:00:00', 209894, '2614 9ZXCV'), payroll('2026-04-30 10:00:00', 209720, '2612 0POIU')
  ]
  const result = analyzeAaSalaryDetailed(rows, { referenceDate: '2026-10-03T00:00:00Z', hintCompanyName: 'Volkswagen group digital solutions' })
  // April falls outside the six-month lookback; of the five events in it, two are partial months
  assert.equal(result.salary.salaryDetectionMode, 'AA_3M_EMPLOYER_MATCH')
  assert.equal(result.salary.monthlySalary, 209894)
  assert.equal(result.candidates[0].partialEventCount, 2)
})

test('an individual paying far outside the declared band is not salary', () => {
  const imps = (ts) => txn(ts, 479500, 'MMT/IMPS/1/MITALI JEWELLERS/AXIS', 'MITALI JEWELLERS AXI')
  const rows = [imps('2026-10-01 10:00:00'), imps('2026-09-01 10:00:00'), imps('2026-08-01 10:00:00'), imps('2026-07-01 10:00:00')]
  const result = analyzeAaSalaryDetailed(rows, { referenceDate: REF, hintCompanyName: 'Waytogo Consultants', hintSalaryBracket: 'ABOVE_80K', customerName: 'Ravi Kumar' })
  assert.equal(result.salary, null)
  assert.equal(result.rejectionReason, 'INCOME_OUTSIDE_DECLARED_BRACKET')
})

test('a small company-like credit does not replace a stale employer salary', () => {
  const rows = [
    neftEmployer('2026-08-05 10:00:00', 34500), neftEmployer('2026-07-05 10:00:00', 34500), neftEmployer('2026-06-05 10:00:00', 34500),
    txn('2026-10-02 10:00:00', 15199, 'NEFT/N1/SHARMA TRADERS PVT LTD', 'SHARMA TRADERS'),
    txn('2026-09-02 10:00:00', 15199, 'NEFT/N2/SHARMA TRADERS PVT LTD', 'SHARMA TRADERS')
  ]
  const result = analyzeAaSalaryDetailed(rows, { referenceDate: REF, hintCompanyName: 'Fintech Cloud' })
  assert.equal(result.salary, null)
  assert.equal(result.rejectionReason, 'SALARY_STALE')
})

test('the account bank naming itself does not make an individual look like a company', () => {
  const imps = (ts) => txn(ts, 40000, 'IMPS-623829617422-ABHISHEK RAMESH SINGH- 0000623829617422 HDFC BANK LIMITED Contents of this statement will be considered correct', 'www.hdfcbank.com')
  const result = analyzeAaSalaryDetailed([imps('2026-10-01 10:00:00'), imps('2026-09-01 10:00:00')], { referenceDate: REF, customerName: 'Ravi Kumar' })
  assert.equal(result.salary, null, 'two events from an individual are not enough')
  assert.equal(result.candidates[0].evidenceLevel, 'NAMED_SOURCE')
  assert.equal(result.candidates[0].payer, 'abhishek ramesh singh')
})

test('per-transaction verdicts explain every credit when requested', () => {
  const rows = [
    { id: 1, ...neftEmployer('2026-10-05 10:00:00', 37320) },
    { id: 2, ...neftEmployer('2026-09-05 10:00:00', 37320) },
    { id: 3, ...upiPerson('2026-09-20 10:00:00', 15000) },
    { id: 4, ...txn('2026-09-22 10:00:00', 5000, 'NEFT/ABC/SOME SHOP', 'SOME SHOP') },
    { id: 5, ...txn('2025-12-01 10:00:00', 40000, 'NEFT/OLD/OLD EMPLOYER PVT LTD', 'OLD EMPLOYER') },
    { id: 6, ...debit('2026-09-06 10:00:00', 2000, 'UPI/grocery', 'GROCERY') }
  ]
  const result = analyzeAaSalaryDetailed(rows, { referenceDate: REF, hintCompanyName: 'Fintech Cloud', includeTransactionVerdicts: true })
  const byId = Object.fromEntries(result.transactionVerdicts.map((verdict) => [verdict.id, verdict]))
  assert.equal(result.salary.monthlySalary, 37320)
  assert.equal(byId[1].status, 'SALARY')
  assert.equal(byId[1].payer, 'fintech cloud')
  assert.equal(byId[1].evidenceLevel, 'EMPLOYER_MATCH')
  assert.equal(byId[2].status, 'SALARY')
  assert.equal(byId[3].status, 'EXCLUDED')
  assert.equal(byId[3].exclusion, 'UPI_RAIL')
  assert.equal(byId[4].status, 'BELOW_MIN_AMOUNT')
  assert.equal(byId[5].status, 'OUTSIDE_LOOKBACK')
  assert.equal(byId[6], undefined, 'debits carry no verdict')
  assert.equal(Object.keys(byId).length, 5)

  const plain = analyzeAaSalaryDetailed(rows, { referenceDate: REF, hintCompanyName: 'Fintech Cloud' })
  assert.equal(plain.transactionVerdicts, undefined, 'verdicts are opt-in')
})

test('a payer that recurs but is not the salary is marked as a candidate event', () => {
  const rows = [
    { id: 1, ...neftEmployer('2026-10-05 10:00:00', 37320) },
    { id: 2, ...neftEmployer('2026-09-05 10:00:00', 37320) },
    { id: 3, ...txn('2026-10-10 10:00:00', 12000, 'IMPS/123/SUNIL VERMA', 'SUNIL VERMA') },
    { id: 4, ...txn('2026-09-10 10:00:00', 12000, 'IMPS/124/SUNIL VERMA', 'SUNIL VERMA') }
  ]
  const result = analyzeAaSalaryDetailed(rows, { referenceDate: REF, hintCompanyName: 'Fintech Cloud', includeTransactionVerdicts: true })
  const byId = Object.fromEntries(result.transactionVerdicts.map((verdict) => [verdict.id, verdict]))
  assert.equal(byId[1].status, 'SALARY')
  assert.equal(byId[3].status, 'CANDIDATE_EVENT')
  assert.equal(byId[3].evidenceLevel, 'NAMED_SOURCE')
  assert.equal(byId[3].candidateStatus, 'INSUFFICIENT_EVENTS')
})

// One employer, four spellings: NEFT with the registered name, IMPS with a truncated name and a
// month+SA cycle marker, then a renamed NEFT sender. Kotak statements look exactly like this.
const airNeft = (ts, amount) => txn(ts, amount, 'NEFT IN42618856964828 AIR IQ ONLINE PRIVATE LIMIT', 'AIR IQ', { classification: 'SALARY', instrument: 'NEFT/RTGS', txnMode: 'OTHERS' })
const airImps = (ts, amount, cycle) => txn(ts, amount, `Recd:IMPS/615718569407/AIR IQ ONL/KKBK/X7477/${cycle}`, `AIR IQ ${cycle.toUpperCase()}`, { classification: 'SALARY', instrument: 'IMPS', txnMode: 'IMPS' })
const airiqNeft = (ts, amount) => txn(ts, amount, 'NEFT IN42621950658106 AIRIQ B2B ONLINE PRIVATE LI', 'AIRIQ', { classification: 'SALARY', instrument: 'NEFT/RTGS', txnMode: 'OTHERS' })
const airiqImps = (ts, amount, cycle) => txn(ts, amount, `Recd:IMPS/625020580122/AIRIQ B2B /KKBK/X7477/${cycle}`, `AIRIQ ${cycle}`, { classification: 'SALARY', instrument: 'IMPS', txnMode: 'IMPS' })
const airIqStatement = [
  airiqNeft('2026-10-07 09:00:00', 30394),
  airiqImps('2026-09-07 09:00:00', 30000, 'AUGSA'),
  airiqNeft('2026-08-07 09:00:00', 30000),
  airNeft('2026-07-07 09:00:00', 30000),
  airImps('2026-06-06 09:00:00', 30000, 'Maysa'),
  airImps('2026-05-10 09:00:00', 30000, 'Aprsa')
]

test('month+SA cycle markers and respaced employer names group as one payer', () => {
  const result = analyzeAaSalaryDetailed(airIqStatement, {
    referenceDate: '2026-10-17T05:00:00Z', hintCompanyName: 'AIR INDIA', hintSalaryBracket: '25K_40K', customerName: 'Rohit Yadav'
  })
  assert.equal(result.rejectionReason, null)
  assert.equal(result.salary.monthlySalary, 30000)
  assert.equal(result.salary.salaryCreditCountLast3Months, 3)
  assert.equal(result.candidates.length, 1)
  assert.equal(_internal.extractPayerName({ narration: 'Recd:IMPS/615718569407/AIR IQ ONL/KKBK/X7477/Maysa', counterParty: 'AIR IQ MAYSA' }), 'air onl')
  assert.equal(_internal.extractPayerName({ narration: 'SALARY AUGUST', counterParty: '' }), '')
})

test('the same statement is detected without any employer hint', () => {
  const result = analyzeAaSalaryDetailed(airIqStatement, { referenceDate: '2026-10-17T05:00:00Z', customerName: 'Rohit Yadav' })
  assert.equal(result.rejectionReason, null)
  assert.equal(result.salary.monthlySalary, 30000)
  assert.equal(result.candidates.length, 1)
})

test('two companies that share only generic words stay separate payers', () => {
  const jupiter = (ts) => txn(ts, 42000, 'NEFT/N123456789/JUPITER ONLINE SERVICES PVT LTD', 'JUPITER ONLINE')
  const saturn = (ts) => txn(ts, 18000, 'NEFT/N987654321/SATURN ONLINE SOLUTIONS PVT LTD', 'SATURN ONLINE')
  const result = analyzeAaSalaryDetailed(
    [jupiter('2026-10-01 09:00:00'), saturn('2026-09-20 09:00:00'), jupiter('2026-09-01 09:00:00'), saturn('2026-08-20 09:00:00'), jupiter('2026-08-01 09:00:00')],
    { referenceDate: REF, customerName: 'Ravi Kumar' }
  )
  assert.equal(result.candidates.length, 2)
  assert.equal(result.salary.monthlySalary, 42000)
})

test('a payment gateway settling a merchant many times a week is not a salary, weekly wages are', () => {
  const settlement = (ts, amount) => txn(ts, amount, 'IMPS-612227071074-PAYSWITCH TECHNOLOGIES PRIVATE-RATN-XXXXXXXX0040-PAY', 'PAYSWITCH TECHNOLOGIES', { classification: 'MONEY TRANSFER', instrument: 'IMPS', txnMode: 'IMPS' })
  const week = (day) => [1, 2, 2, 3, 4, 5, 7, 9].map((offset, index) => settlement(`2026-${day} 1${index}:00:00`.replace(day, day.replace('DD', String(offset).padStart(2, '0'))), 15000 + index * 7000))
  const settlements = [...week('10-DD'), ...week('09-DD'), ...week('08-DD'), ...week('07-DD')]
  const result = analyzeAaSalaryDetailed(settlements, { referenceDate: '2026-10-12T05:00:00Z', hintCompanyName: 'Brightsun infotech', hintSalaryBracket: '60K_80K', customerName: 'Ajay Kumar' })
  assert.equal(result.salary, null)
  assert.equal(result.rejectionReason, 'BUSINESS_RECEIPTS')
  assert.equal(result.candidates[0].status, 'BUSINESS_RECEIPTS')

  const wages = (ts) => txn(ts, 12000, 'NEFT/N123456789/SUNRISE SECURITY SERVICES PVT LTD/WAGES', 'SUNRISE SECURITY')
  const weekly = ['10-03', '09-26', '09-19', '09-12', '09-05', '08-29', '08-22', '08-15', '08-08', '08-01', '07-25', '07-18'].map((d) => wages(`2026-${d} 09:00:00`))
  const wageResult = analyzeAaSalaryDetailed(weekly, { referenceDate: '2026-10-08T05:00:00Z', customerName: 'Ravi Kumar' })
  assert.equal(wageResult.rejectionReason, null)
  assert.equal(wageResult.candidates[0].status, 'SALARY')
  assert.ok(wageResult.salary.monthlySalary >= 24000)
})

test('lender brand matching uses word boundaries, not substrings', () => {
  const { matchesLender } = _internal
  // Ordinary words that merely contain a short lender brand are not lenders.
  assert.equal(matchesLender('NEFT-ACME CORP-SALARY PAYMENT FOR OCT'), false)
  assert.equal(matchesLender('NEFT SIMPLE SOLUTIONS PVT LTD'), false)
  assert.equal(matchesLender('IMPS NIRAV KUMAR'), false)
  // Real lenders, including spacing/suffix variants, still match.
  assert.equal(matchesLender('NEFT-KREDITBEE FINSERV'), true)
  assert.equal(matchesLender('IMPS EARLYSALARY'), true)
  assert.equal(matchesLender('NEFT PAYME INDIA'), true)
  assert.equal(matchesLender('IMPS MONEYVIEW LIMITED'), true)
})

test('salary the aggregator mislabels as LOAN is still salary when the declared employer or a salary keyword says so', () => {
  const loanTag = { classification: 'LOAN', purpose: 'LIABILITY' }
  const byEmployer = analyzeAaSalaryDetailed(
    [
      txn('2026-10-05 10:00:00', 37320, 'NEFT/IDFB6220M8696486/FINTECH CLOUD PRIVATE LIMITE', 'FINTECH CLOUD', loanTag),
      txn('2026-09-05 10:00:00', 37320, 'NEFT/IDFB6220M8696487/FINTECH CLOUD PRIVATE LIMITE', 'FINTECH CLOUD', loanTag)
    ],
    { referenceDate: REF, hintCompanyName: 'Fintech Cloud', customerName: 'Ravi Kumar' }
  )
  assert.equal(byEmployer.rejectionReason, null)
  assert.equal(byEmployer.salary.monthlySalary, 37320)

  const byKeyword = analyzeAaSalaryDetailed(
    [
      txn('2026-10-05 10:00:00', 41000, 'NEFT/ACME WORKS LLP/SALARY OCT', 'ACME WORKS LLP', loanTag),
      txn('2026-09-05 10:00:00', 41000, 'NEFT/ACME WORKS LLP/SALARY SEP', 'ACME WORKS LLP', loanTag)
    ],
    { referenceDate: REF, customerName: 'Ravi Kumar' }
  )
  assert.equal(byKeyword.rejectionReason, null)
})

test('a LOAN-tagged credit from a lender is never salary, even when the lender shares the declared employer name', () => {
  const loanTag = { classification: 'LOAN', purpose: 'LIABILITY' }
  const result = analyzeAaSalaryDetailed(
    [
      txn('2026-10-05 10:00:00', 30000, 'NEFT/RAJDHANI FINLEASE PRIVATE LIMITED', 'RAJDHANI FINLEASE', loanTag),
      txn('2026-09-05 10:00:00', 30000, 'NEFT/RAJDHANI FINLEASE PRIVATE LIMITED', 'RAJDHANI FINLEASE', loanTag),
      txn('2026-08-05 10:00:00', 30000, 'IMPS/KREDITBEE SALARY ADVANCE', 'KREDITBEE', loanTag),
      txn('2026-07-05 10:00:00', 30000, 'IMPS/KREDITBEE SALARY ADVANCE', 'KREDITBEE', loanTag)
    ],
    { referenceDate: REF, hintCompanyName: 'Rajdhani Tubes Pvt Ltd', customerName: 'Ravi Kumar' }
  )
  assert.equal(result.salary, null)
})

test('salary NEFTs that carry only the employee name still join the employer\'s months', () => {
  // Some months the bank keeps the employer name ("ACME TECHNOLOGIES INDIA PRIVATE LIMITED"), others
  // only "SALARY SEP-<employee>". The nameless ones are not self-transfers and must not break the run.
  const credits = [
    txn('2026-10-30T18:30:00Z', 66765, 'NEFT CR-ICIC0000104-SALARY OCT-RAVI KUMAR-IN22630411303159 SALARY', 'SALARY RAVI KUMAR ACME TECHNOLOG'),
    txn('2026-10-02T18:30:00Z', 66765, 'NEFT CR-ICIC0000104-SALARY SEPTEMBER-RAVI KUMAR-IN22627632762160', 'SALARY RAVI KUMAR'),
    txn('2026-09-01T18:30:00Z', 67965, 'NEFT CR-ICIC0SF0002-ACME TECHNOLOGIES INDIA PRIVATE LIMITED-RAVI', 'ACME TECHNOLOGIES RAVIKUMAR'),
    txn('2026-07-30T18:30:00Z', 67965, 'NEFT CR-ICIC0000104-SALARY JULY-RAVI KUMAR-IN22621223284524', 'SALARY RAVI KUMAR')
  ]
  const result = analyzeAaSalaryDetailed(credits, { customerName: 'RAVI KUMAR', referenceDate: '2026-11-04T00:00:00Z' })
  assert.ok(result.salary, `expected salary, got ${result.rejectionReason}`)
  assert.ok(result.salary.monthlySalary >= 66000 && result.salary.monthlySalary <= 68000)
})

test('a salary-worded NEFT is not folded into an unrelated payer of a different size', () => {
  const credits = [
    txn('2026-10-30T18:30:00Z', 66765, 'NEFT CR-ICIC0000104-SALARY OCT-RAVI KUMAR-IN2263041', 'SALARY RAVI KUMAR'),
    txn('2026-09-01T18:30:00Z', 15000, 'NEFT CR-HDFC0000001-BETA SERVICES PRIVATE LIMITED-RAVI', 'BETA SERVICES PRIVATE LIMITED')
  ]
  const result = analyzeAaSalaryDetailed(credits, { customerName: 'RAVI KUMAR', referenceDate: '2026-11-04T00:00:00Z' })
  assert.equal(result.salary, null)
})
