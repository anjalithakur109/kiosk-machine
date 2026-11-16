// A customer keeps one loan ID until that loan is closed. A collection case on a never-disbursed
// journey is not proof of disbursal: it must neither block reuse of the pending loan nor turn the
// lead into a "disbursed" loan with a balance. On 22 Oct 2026 an older backend copy opened such cases
// on 15 pending journeys and every login minted a fresh loan ID for the same customer.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createLoanLedgerService } = require('../services/loanLedgerService')
const { registerLoanRoutes } = require('../routes/loanRoutes')

const pendingJourney = (overrides = {}) => ({
  id: 1, loan_id: 'FC1', user_id: 9, repayment_date: '06-12-2026', stage: 'SUMMARY_CONFIRMED',
  sanctioned_amount: 24510, total_interest_charge: 11030, total_repayment_amount: 35540,
  processing_fee: 0, gst_amount: 0, final_disbursement: 21618, tenure_days: 45,
  customer_name: 'Test Customer', mobile_number: '9000000000', pan_number: 'ABCDE1234F', aadhaar_last4: '1234',
  disbursed_at: null, existing_payment_status: 'UNPAID', existing_last_payment_at: null, existing_closed_at: null,
  application_status: 'PENDING', interest_rate: 0.5,
  ...overrides
})

// No ledger rows, no payments: only the journey row itself comes back.
const ledgerDb = (loan) => {
  const executed = []
  return {
    executed,
    query: async (sql) => {
      if (/SELECT loan_id\s+FROM loan_journeys\s+WHERE loan_id = \?/.test(sql)) return [{ loan_id: loan.loan_id }]
      if (sql.includes('la.application_status')) return [loan]
      return []
    },
    execute: async (sql, params) => { executed.push({ sql, params }); return { affectedRows: 1 } }
  }
}

test('ledger sync parks a stray collection case on a journey that was never disbursed', async () => {
  const db = ledgerDb(pendingJourney())
  const warn = console.warn
  console.warn = () => {}
  try {
    await createLoanLedgerService({ db }).syncLoanOperationalState('FC1')
  } finally {
    console.warn = warn
  }
  const parked = db.executed.filter((call) => /UPDATE collection_cases/.test(call.sql) && /WAITING_ON_CUSTOMER/.test(call.sql))
  assert.equal(parked.length, 1)
  assert.deepEqual(parked[0].params, ['FC1'])
  assert.match(parked[0].sql, /total_outstanding = 0/)
  assert.equal(db.executed.some((call) => /INSERT INTO collection_cases/.test(call.sql)), false)
})

test('ledger sync treats a DISBURSED application as a live loan and keeps its case', async () => {
  const db = ledgerDb(pendingJourney({ application_status: 'DISBURSED' }))
  await createLoanLedgerService({ db }).syncLoanOperationalState('FC1')
  assert.equal(db.executed.some((call) => /WAITING_ON_CUSTOMER/.test(call.sql)), false)
  assert.equal(db.executed.some((call) => /INSERT INTO collection_cases/.test(call.sql)), true)
})

test('ledger sync closes an auditable discount settlement instead of restoring PARTIAL', async () => {
  const loan = pendingJourney({
    stage: 'DISBURSED',
    application_status: 'DISBURSED',
    sanctioned_amount: 20000,
    total_interest_charge: 5800,
    total_repayment_amount: 25800,
    tenure_days: 29,
    interest_rate: 1,
    disbursed_at: '2026-10-03T04:03:12.000Z',
    repayment_date: '01-11-2026'
  })
  const executed = []
  const db = {
    query: async (sql) => {
      if (/SELECT loan_id\s+FROM loan_journeys\s+WHERE loan_id = \?/.test(sql)) return [{ loan_id: loan.loan_id }]
      if (sql.includes('la.application_status')) return [loan]
      if (sql.includes('SUM(CASE WHEN entry_type = \'PAYMENT_EVENT\'')) {
        return [{ total_paid: 23000, last_payment_at: '2026-10-31T01:03:04.000Z' }]
      }
      if (sql.includes('SELECT id, status, amount, metadata_json, created_at') && sql.includes('COLLECTION_SNAPSHOT')) {
        return [{ id: 1, status: 'CLOSED', amount: 2600, metadata_json: '{}', created_at: '2026-10-31T01:03:04.000Z' }]
      }
      if (sql.includes('SELECT id, amount, metadata_json, created_at') && sql.includes("entry_type = 'PAYMENT_EVENT'")) {
        return [{ id: 2, amount: 23000, metadata_json: '{}', created_at: '2026-10-31T01:03:04.000Z' }]
      }
      if (sql.includes('SELECT id, amount, metadata_json, created_at') && sql.includes("entry_type = 'DISBURSAL'")) {
        return [{ id: 3, amount: 17640, metadata_json: '{}', created_at: '2026-10-03T04:03:12.000Z' }]
      }
      if (sql.includes('SELECT MAX(amount) AS amount')) {
        return [{ amount: 23000, created_at: '2026-10-31T01:03:04.000Z' }]
      }
      if (sql.includes('SELECT status, notes') && sql.includes('FROM collection_cases')) {
        return [{ status: 'CLOSED', notes: 'Collection action by Admin: status=CLOSED discount=2600' }]
      }
      return []
    },
    execute: async (sql, params) => { executed.push({ sql, params }); return { affectedRows: 1 } }
  }

  await createLoanLedgerService({ db }).syncLoanOperationalState('FC1')

  const journeyUpdate = executed.find((call) => /UPDATE loan_journeys/.test(call.sql))
  assert.equal(journeyUpdate.params[1], 'PAID')
  assert.equal(journeyUpdate.params[3], 'PAID')
  const zeroSettlementBalance = executed.find((call) => /SET total_outstanding = 0/.test(call.sql))
  assert.deepEqual(zeroSettlementBalance.params, ['FC1'])
})

test('apply-loan reuses the pending application without consulting collection cases', async () => {
  const routes = new Map()
  const app = { all() {}, get() {}, post(path, handler) { routes.set(path, handler) } }
  const evidenceQueries = []
  const executed = []
  const db = {
    query: async (sql) => {
      if (/FROM users/.test(sql)) return [{ pan_number: null }]
      if (/lj\.stage = 'DISBURSED'/.test(sql)) return []
      if (/FROM loan_applications/.test(sql) && /<> 'DISBURSED'/.test(sql)) return [{ id: 5, loan_id: 'FC1' }]
      if (/has_ledger_disbursal/.test(sql)) {
        evidenceQueries.push(sql)
        return [{ has_journey_disbursed: 0, has_application_disbursed: 0, has_ledger_disbursal: 0 }]
      }
      return []
    },
    execute: async (sql, params) => { executed.push({ sql, params }); return { affectedRows: 1 } }
  }
  registerLoanRoutes(app, { db, normalizeMobileForComparison: (v) => v, resolveKioskId: async () => null })
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this }, json(value) { this.body = value; return this } }
  await routes.get('/api/apply-loan')({ body: { userId: 9, amount: 24510, interest: 0.5, tenure: 45, bankName: 'Test Bank' } }, res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.reused, true)
  assert.equal(res.body.applicationId, 5)
  assert.equal(evidenceQueries.length, 1)
  assert.doesNotMatch(evidenceQueries[0], /collection_cases/)
  assert.equal(executed.some((call) => /UPDATE loan_applications/.test(call.sql)), true)
})

// The reuse SELECT and the disburse guards live inside large route closures, so these pin the
// behaviour in the source: a customer returns to the journey they already signed, and a retired
// duplicate can never pay out.
const routeSource = require('node:fs').readFileSync(require('node:path').join(__dirname, '../routes/loanRoutes.js'), 'utf8')

test('reuse prefers the signed, most advanced journey and skips retired ones', () => {
  const reuse = routeSource.slice(routeSource.indexOf('const findReusableLeadJourney'), routeSource.indexOf("app.get('/api/repayments'"))
  assert.match(reuse, /COALESCE\(lj\.last_error_code, ''\) <> 'SUPERSEDED'/)
  assert.match(reuse, /ORDER BY \(lj\.borrower_signature_signed_at IS NOT NULL\) DESC,\s+FIELD\(lj\.stage[^)]*\) DESC,\s+lj\.created_at DESC/)
})

test('disburse refuses a retired loan and a second loan while one is running', () => {
  const disburse = routeSource.slice(routeSource.indexOf("code: 'LOAN_SUPERSEDED'") - 400, routeSource.indexOf("code: 'ACTIVE_LOAN_EXISTS'") + 200)
  assert.match(disburse, /last_error_code \|\| ''\)\.trim\(\)\.toUpperCase\(\) === 'SUPERSEDED'/)
  assert.match(disburse, /findActiveLoan\(\{ userId/)
  assert.match(disburse, /runningLoan\.loan_id \|\| ''\) !== String\(loanId\)/)
})

test('reuse allows any undisbursed loan journey and excludes disbursed loans', () => {
  const reuse = routeSource.slice(routeSource.indexOf('const findReusableLeadJourney'), routeSource.indexOf("app.get('/api/repayments'"))
  assert.match(reuse, /UPPER\(COALESCE\(lj\.stage, ''\)\) <> 'DISBURSED'/)
  assert.match(reuse, /lj\.disbursed_at IS NULL/)
  assert.match(reuse, /lle\.loan_id = lj\.loan_id OR lle\.reference_id = lj\.loan_id/)
})

test('initiate passes resolved user identity into loan reuse and active loan check', () => {
  const initiateSource = routeSource.slice(routeSource.indexOf("app.post('/api/loan-journey/initiate'"), routeSource.indexOf("loanId = reusableJourney?.loan_id || createLoanReferenceId()"))
  assert.match(initiateSource, /findActiveLoan\(\{\s*userId: effectiveUserId,\s*mobile: effectiveMobile,\s*panNumber: effectivePan\s*\}\)/)
  assert.match(initiateSource, /findReusableLeadJourney\(\{\s*userId: effectiveUserId,\s*mobile: effectiveMobile,\s*panNumber: effectivePan/)
  assert.match(initiateSource, /loanId:\s*requestedLoanId/)
})

test('findReusableLeadJourney supports matching specific undisbursed loanId', () => {
  const reuse = routeSource.slice(routeSource.indexOf('const findReusableLeadJourney'), routeSource.indexOf("app.get('/api/repayments'"))
  assert.match(reuse, /normalizedLoanId = String\(loanId \|\| ''\)\.trim\(\)/)
  assert.match(reuse, /WHERE lj\.loan_id = \?/)
  assert.match(reuse, /UPPER\(COALESCE\(lj\.stage, ''\)\) <> 'DISBURSED'/)
})
