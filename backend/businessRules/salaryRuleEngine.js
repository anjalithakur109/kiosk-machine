/**
 * Salary detection from Account Aggregator (CAMS) bank transactions.
 *
 * One engine for every path (webhook ingest, eligibility, user-data, support, admin recompute):
 *
 *   1. Keep CREDIT rows >= MIN_SALARY_CREDIT_AMOUNT inside the lookback window, measured from the
 *      AA fetch date (`referenceDate`), never from the newest transaction in the data — a year-old
 *      statement must read as stale, not as current income.
 *   2. Exclude what can never be salary: UPI credits (policy), lender / BNPL disbursals, the
 *      customer's own transfers between their accounts, refunds / interest / cashback / rent etc.,
 *      round-trips (same counterparty paid back within days) and transfers with no identifiable payer
 *      ("BIL/INFT/<ref>/", "MONEY TRANSFER").
 *   3. Group the rest by payer, merge credits that land within a few days of each other into one
 *      pay event (split salary), and look for a run of consecutive monthly pay events (15–45 days
 *      apart, each >= 75% of the run median) ending inside the recency window.
 *   4. A run needs at least 2 events when the payer is the declared employer, carries a salary
 *      keyword or looks like a company, and 3 events when it is only an identifiable name. A single
 *      credit is never salary.
 *
 * `analyzeAaSalaryTransactions` keeps the legacy return shape (null when nothing qualifies);
 * `analyzeAaSalaryDetailed` also returns why nothing qualified and what else recurs, for reviewers.
 */

const MIN_SALARY_CREDIT_AMOUNT = 10000
const MAX_SALARY_LOOKBACK_MONTHS = 6
const SALARY_RECENCY_DAYS = 45
const PAY_EVENT_MERGE_DAYS = 18
// Payroll dates can shift at a month boundary (for example, 30 Sep followed by 16 Oct).
// These are still separate monthly salary events, so accept the documented 15-day lower bound.
const MIN_PAY_GAP_DAYS = 15
const MAX_PAY_GAP_DAYS = 45
const AMOUNT_TOLERANCE = 0.25
const MIN_EVENTS_STRONG = 2
const MIN_EVENTS_WEAK = 3
// Payroll sends one or two transfers a cycle, weekly wages four or five. A payer that lands more
// than this many salary-sized credits inside one cycle is settling a business (a payment gateway
// paying a merchant's collections out, "PAYSWITCH TECHNOLOGIES" eight times in a week), not paying
// a salary, however regular the months look once the credits are added up.
const MAX_CREDITS_PER_PAY_EVENT = 5
const ROUND_TRIP_DAYS = 3
const ROUND_TRIP_TOLERANCE = 0.1
const DAY_MS = 24 * 60 * 60 * 1000

const EVIDENCE_RANK = { EMPLOYER_MATCH: 4, SALARY_KEYWORD: 3, COMPANY_LIKE: 2, NAMED_SOURCE: 1 }

// ---------------------------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------------------------

function normalizeDecimal(value) {
  if (value === null || typeof value === 'undefined' || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function parseFlexibleTimestamp(value) {
  if (!value) return null
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  const raw = String(value).trim()
  if (!raw) return null

  // "YYYY-MM-DD HH:MM:SS" has no timezone — V8 parses it as local time, but month grouping uses UTC.
  const spaceDatetimeMatch = raw.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})/)
  if (spaceDatetimeMatch) {
    const parsed = new Date(`${spaceDatetimeMatch[1]}T${spaceDatetimeMatch[2]}Z`)
    if (!Number.isNaN(parsed.getTime())) return parsed
  }

  const direct = new Date(raw)
  if (!Number.isNaN(direct.getTime())) return direct

  const compactMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (compactMatch) {
    const parsed = new Date(`${compactMatch[1]}-${compactMatch[2]}-${compactMatch[3]}T00:00:00Z`)
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }

  const dmyMatch = raw.match(/^(\d{2})[/-](\d{2})[/-](\d{4})$/)
  if (dmyMatch) {
    const parsed = new Date(`${dmyMatch[3]}-${dmyMatch[2]}-${dmyMatch[1]}T00:00:00Z`)
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }

  return null
}

function getUtcMonthKey(date) {
  if (!date || Number.isNaN(date.getTime())) return null
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  return `${date.getUTCFullYear()}-${month}`
}

function monthKeyToIndex(monthKey) {
  if (!monthKey || !/^\d{4}-\d{2}$/.test(String(monthKey))) return null
  const [year, month] = String(monthKey).split('-').map(Number)
  if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) return null
  return (year * 12) + (month - 1)
}

function monthIndexToKey(monthIndex) {
  if (!Number.isFinite(monthIndex)) return null
  const year = Math.floor(monthIndex / 12)
  const month = String((monthIndex % 12) + 1).padStart(2, '0')
  return `${year}-${month}`
}

function isWithinSalaryLookbackWindow(transactionDate, referenceDate = new Date(), lookbackMonths = MAX_SALARY_LOOKBACK_MONTHS) {
  const txnMonthIndex = monthKeyToIndex(getUtcMonthKey(transactionDate))
  const currentMonthIndex = monthKeyToIndex(getUtcMonthKey(referenceDate))
  if (txnMonthIndex === null || currentMonthIndex === null) return false
  const monthsAgo = currentMonthIndex - txnMonthIndex
  return monthsAgo >= 0 && monthsAgo < lookbackMonths
}

function daysBetween(later, earlier) {
  return Math.round((later.getTime() - earlier.getTime()) / DAY_MS)
}

function median(values = []) {
  const numbers = values
    .map((value) => normalizeDecimal(value))
    .filter((value) => value != null)
    .sort((a, b) => a - b)
  if (!numbers.length) return null
  const mid = Math.floor(numbers.length / 2)
  if (numbers.length % 2 === 1) return numbers[mid]
  return Number(((numbers[mid - 1] + numbers[mid]) / 2).toFixed(2))
}

// One total per calendar month across the lookback, including months with nothing — a missing
// month is income evidence, not an absence of data. Used for the reviewer-facing breakdown.
function buildMonthlySalaryBreakdown(credits = [], referenceDate = new Date(), lookbackMonths = MAX_SALARY_LOOKBACK_MONTHS) {
  const currentMonthIndex = monthKeyToIndex(getUtcMonthKey(referenceDate))
  if (currentMonthIndex === null) return []

  const totalsByMonth = new Map()
  for (const credit of Array.isArray(credits) ? credits : []) {
    const date = parseFlexibleTimestamp(credit?.transactionDate)
    if (!date || !isWithinSalaryLookbackWindow(date, referenceDate, lookbackMonths)) continue
    const amount = Number(credit?.amount)
    if (!Number.isFinite(amount) || amount <= 0) continue
    const monthKey = getUtcMonthKey(date)
    totalsByMonth.set(monthKey, (totalsByMonth.get(monthKey) || 0) + amount)
  }

  const breakdown = []
  for (let monthsAgo = 0; monthsAgo < lookbackMonths; monthsAgo += 1) {
    const monthKey = monthIndexToKey(currentMonthIndex - monthsAgo)
    const total = totalsByMonth.get(monthKey) || 0
    breakdown.push({ month: monthKey, total: Number(total.toFixed(2)), hasCredit: total > 0 })
  }
  return breakdown
}

// Median rather than mean: one unusually good or bad month cannot carry the figure.
function medianMonthlySalary(breakdown = []) {
  const totals = (Array.isArray(breakdown) ? breakdown : [])
    .map((item) => Number(item?.total))
    .filter((value) => Number.isFinite(value))
  if (!totals.length) return null
  return median(totals)
}

function normalizeSalaryBracketRange(bracket = '') {
  if (bracket && typeof bracket === 'object' && (bracket.min != null || bracket.max != null)) {
    return { min: Number(bracket.min) || 0, max: bracket.max == null ? null : Number(bracket.max), label: String(bracket.label || '').trim() || 'DECLARED' }
  }
  const normalized = String(bracket || '').trim().toUpperCase()
  if (normalized === '25K_40K') return { min: 25000, max: 40000, label: '25K_40K' }
  if (normalized === '40K_60K') return { min: 40000, max: 60000, label: '40K_60K' }
  if (normalized === '60K_80K') return { min: 60000, max: 80000, label: '60K_80K' }
  if (normalized === 'ABOVE_80K') return { min: 80000, max: null, label: 'ABOVE_80K' }
  return null
}

// ---------------------------------------------------------------------------------------------
// Text classification
// ---------------------------------------------------------------------------------------------

const RAIL_WORDS = new Set([
  'neft', 'imps', 'rtgs', 'upi', 'ach', 'nach', 'ecs', 'mmt', 'inft', 'bil', 'inb', 'mb', 'ift', 'ft',
  'cr', 'dr', 'by', 'to', 'from', 'via', 'ref', 'txn', 'trf', 'tfr', 'transfer', 'transfers', 'credit',
  'payment', 'paid', 'pay', 'sent', 'rev', 'p2a', 'p2p', 'fttransferp2a', 'fttransfer', 'online', 'net',
  'banking', 'mobile', 'internet', 'money', 'fund', 'funds', 'others', 'other', 'misc', 'nil', 'na',
  'and', 'the', 'of', 'for', 'in', 'at', 'sbin', 'hdfc', 'icic', 'icici', 'utib', 'axis', 'kkbk', 'kotak',
  'ubin', 'union', 'punb', 'pnb', 'indb', 'indusind', 'idfb', 'idfc', 'fdrl', 'federal', 'yesb', 'yes',
  'bark', 'barb', 'baroda', 'cnrb', 'canara', 'ioba', 'iob', 'maha', 'bkid', 'boi', 'sbi', 'bank', 'ltd',
  'pvt', 'private', 'limited', 'limite', 'limit', 'llp',
  // words that describe the payment, not the payer — "SALARY SEP 2026" and "SALARY OCT 2026" are one payer
  'salary', 'sal', 'salaries', 'salry', 'wages', 'payroll', 'stipend', 'remuneration', 'month', 'monthly',
  'part', 'final', 'advance', 'arrear', 'arrears', 'bonus', 'incentive', 'reimbursement', 'reimb', 'expense',
  'expenses', 'jan', 'january', 'feb', 'february', 'mar', 'march', 'apr', 'april', 'may', 'jun', 'june', 'jul',
  'july', 'aug', 'august', 'sep', 'sept', 'september', 'oct', 'october', 'nov', 'november', 'dec', 'december',
  // more rail / bulk-transfer markers seen in CAMS counterparties
  'blkift', 'bulk', 'ift', 'dep', 'tfr', 'trfr', 'recd', 'rec', 'pymt', 'pmt', 'neftinw', 'neftin', 'impsin',
  'inward', 'inw', 'cms', 'mob', 'cr', 'crd', 'clg', 'clearing', 'rtn', 'ecsin', 'achcr', 'nach', 'ach',
  // junk that statement parsers put in the counterparty column
  'www', 'com', 'hdfcbank', 'icicibank', 'axisbank', 'kotakbank', 'sbibank', 'yesbank', 'idfcbank', 'http', 'https'
])

const MONTH_SUFFIX = /(jan|january|feb|february|mar|march|apr|april|may|jun|june|jul|july|aug|august|sep|sept|september|oct|october|nov|november|dec|december)\d{0,4}$/
const PAY_DESCRIPTOR = /^(sal|salary|salaries|wages|payroll|stipend)(ary)?(payment|pay|pmt|credit|cr|for|of|month|monthly|the)*$/
// "MAYSA", "AUGSAL", "FEBSALARY": the month glued to a pay word with no digits (Kotak IMPS
// narrations), and a month written out on its own ("AUGUST", "SEPT"). Neither names a payer.
// Three-letter months stay unless glued, because JAN and MAY are also people's names.
const MONTH_PAY_CYCLE = /^(jan|january|feb|february|mar|march|apr|april|may|jun|june|jul|july|aug|august|sep|sept|september|oct|october|nov|november|dec|december)(sa|sal|sly|salary|pay|wages)$/
const LONG_MONTH_NAME = /^(january|february|march|april|june|july|august|sept|september|october|november|december)$/

// "SEP26", "SALJULY26", "SALARYPAYMENTFORAUG2026" describe the pay cycle, not the payer; they are
// dropped so every month's credit lands in the same group. Person names are left alone ("kumar").
function normalizePayerToken(token = '') {
  let normalized = token.replace(/\d+$/, '')
  const hadDigits = normalized !== token
  if ((hadDigits || /^(sal|salary|wages|payroll)/.test(normalized)) && MONTH_SUFFIX.test(normalized)) {
    normalized = normalized.replace(MONTH_SUFFIX, '')
  }
  if (!normalized || PAY_DESCRIPTOR.test(normalized)) return ''
  if (MONTH_PAY_CYCLE.test(normalized) || LONG_MONTH_NAME.test(normalized)) return ''
  return normalized
}

const GENERIC_SOURCE_LABELS = new Set([
  '', 'money transfer', 'transfer', 'transfers', 'fund transfer', 'funds transfer', 'bank transfer',
  'inb', 'mb', 'inft', 'bil', 'imps', 'neft', 'rtgs', 'upi', 'by transfer', 'others', 'other', 'misc',
  'credit', 'cr', 'self', 'cash', 'deposit', 'cash deposit', 'income', 'salary', 'sal', 'payroll'
])

// A payer whose name says it lends money is a lender, not an employer, unless the customer declared
// it as their employer or the credit is explicitly marked as salary.
const LENDER_TERMS = [
  'finance', 'financial', 'finserv', 'fincorp', 'fincap', 'finvest', 'lending', 'loans', 'nbfc', 'microfinance',
  'micro finance', 'leasing', 'finlease'
]
const LENDER_TERM_PATTERNS = LENDER_TERMS.map((term) => new RegExp(`\\b${term.replace(/\s+/g, '\\s+')}\\b`))

const COMPANY_TERMS = [
  // Narrations cut the legal form wherever the field ends: "PRIVATE LIMIT", "PRIVATE LI", "PVT LT".
  'pvt ltd', 'pvt lt', 'private limited', 'private limite', 'private limit', 'private li', 'limited', ' ltd', 'llp', 'opc', ' inc', 'corp', 'corporation',
  'company', 'technologies', 'technology', 'tech', 'infotech', 'software', 'solutions', 'solution', 'services',
  'service', 'systems', 'system', 'industries', 'industry', 'enterprise', 'enterprises', 'consulting', 'consultants',
  'consultancy', 'labs', 'ventures', 'logistics', 'transport', 'fintech', 'payments', 'media', 'network', 'networks',
  'group', 'infra', 'infrastructure', 'developers', 'builders', 'constructions', 'construction', 'realty',
  'properties', 'motors', 'automobiles', 'manufacturing', 'holdings', 'international', 'global', 'exports',
  'imports', 'traders', 'trading', 'retail', 'mart', 'stores', 'telecom', 'foods', 'beverages', 'hospital',
  'hospitals', 'healthcare', 'clinic', 'pharma', 'pharmaceuticals', 'chemicals', 'engineering', 'engineers',
  'electricals', 'electronics', 'textiles', 'garments', 'fashions', 'jewellers', 'school', 'college',
  'university', 'institute', 'academy', 'foundation', 'trust', 'society', 'hotels', 'hotel', 'restaurant',
  'security', 'manpower', 'placement', 'placements', 'staffing', 'outsourcing', 'bpo', 'kpo', 'agency',
  'agencies', 'associates', 'studio', 'productions', 'events', 'digital', 'computers', 'innovision',
  'razorpay', 'razorpayx', 'cashfree', 'zoho payroll', 'greythr', 'keka', 'payroll'
]

// Curated from recurring payer labels seen in processed AA data.
const KNOWN_SALARY_EMPLOYER_PATTERNS = [
  'naman finlease', 'naman finl', 'brandloom consulting', 'aint sterling software', 'sterling software',
  'works llp', 'fintech cloud', 'dreampurse technologies', 'idfbn fintech', 'digitos'
]

// Lenders / BNPL / pay-later brands whose credits are loan money, never salary. "FlexSalary" and
// "EarlySalary" contain the word salary, so this list is checked before the keyword test.
const LENDER_BRANDS = [
  'flexsalary', 'flex salary', 'earlysalary', 'early salary', 'fibe', 'moneyview', 'money view', 'kreditbee',
  'krazybee', 'navi ', 'navi technologies', 'navi finserv', 'mpokket', 'cashe', 'kissht', 'stashfin',
  'truebalance', 'true balance', 'lazypay', 'lazy pay', 'slice', 'simpl', 'zestmoney', 'zest money',
  'paysense', 'lendenclub', 'lenden', 'faircent', 'rupeek', 'smartcoin', 'olyv', 'kreditzy', 'nira',
  'loantap', 'upwards', 'prefr', 'dhani', 'moneytap', 'freo', 'payme', 'rupeeredee', 'cashbean', 'finnable',
  'kreditone', 'stucred', 'fatakpay', 'fairmoney', 'lendbox', 'i2ifunding', 'fincfriends', 'vivifi',
  'flexpay', 'snapmint', 'kreditkart', 'pocketly', 'zype', 'axio', 'capital float', 'incred', 'dmi finance',
  'bajaj fin', 'hero fincorp', 'iifl', 'poonawalla', 'fullerton', 'smfg', 'tata capital', 'aditya birla fin',
  'home credit', 'paytm postpaid', 'amazon pay later', 'ola money', 'bharatpe', 'finncube', 'pawansut'
]

const NON_SALARY_PATTERNS = [
  /\brefund\b/, /\breversal\b/, /\breversed\b/, /\bchargeback\b/, /\bcashback\b/, /\bcash back\b/,
  /\binterest\b/, /\bint\.? ?pd\b/, /\bint\.? ?credit\b/, /\bdividend\b/, /\b(fd|td|rd) ?(maturity|matured|closure|closed|proceeds|prematur\w*|int|interest)\b/,
  /\bmaturity\b/, /\bsweep\b/, /\bredemption\b/, /\bredeem\b/, /\bmutual fund\b/, /\bmf\b/, /\bsip\b/, /\bzerodha\b/,
  /\bgroww\b/, /\bupstox\b/, /\bangel\b/, /\bbrokerage\b/, /\binsurance\b/, /\bclaim\b/, /\blic\b/,
  /\bpension\b/, /\bgratuity\b/, /\bpf\b/, /\bepf\b/, /\bprovident\b/, /\brent\b/, /\brental\b/,
  /\batm\b/, /\bcash\b/, /\bcsh\b/, /\bdbt\b/, /\bpm ?kisan\b/, /\bsubsidy\b/, /\bscholarship\b/,
  /\bwallet\b/, /\bcred\b/, /\bdream11\b/, /\bwinzo\b/, /\bmpl\b/, /\brummy\b/, /\bpoker\b/, /\bcasino\b/,
  /\bcrypto\b/, /\bbinance\b/, /\bwazirx\b/, /\bcoindcx\b/, /\bpenny ?drop\b/, /\bverification\b/,
  /\bloan\b/, /\bdisburs\w*/, /\bbnpl\b/, /\bpay ?later\b/, /\bcredit ?line\b/, /\badvance ?salary\b/,
  /\bsalary ?advance\b/, /\bemi\b/, /\bsettlement\b/, /\brefunds?\b/, /\border ?cancel\w*/
]

const SELF_PATTERNS = [/\bself\b/, /\bown (a\/?c|acct|account)\b/, /\bself transfer\b/, /\bown funds?\b/]

// PFMS is the government's payroll / payment rail; its credits are salary unless marked as DBT or
// subsidy, which the non-salary filter catches first.
const SALARY_KEYWORD_PATTERN = /\b(sal|salary|salaries|salry|payroll|wages|stipend|remuneration|pfms)\b/

function stripNoise(text = '') {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9@ ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function detectRail({ narration, counterParty, classification, purpose, txnMode, instrument }) {
  const text = stripNoise([narration, counterParty, classification, purpose, txnMode, instrument].join(' '))
  if (/\bupi\b/.test(text) || /@[a-z]{2,}/.test(text) || /\b(okaxis|okhdfcbank|okicici|oksbi|ybl|ibl|axl|paytm)\b/.test(text)) return 'UPI'
  if (/\bneft\b/.test(text)) return 'NEFT'
  if (/\brtgs\b/.test(text)) return 'RTGS'
  if (/\b(imps|mmt)\b/.test(text)) return 'IMPS'
  if (/\b(ach|nach|ecs)\b/.test(text)) return 'ACH'
  if (/\b(inft|ift|inb|mb|bil)\b/.test(text) || /\bfund transfer\b/.test(text)) return 'INTERNAL'
  if (/\b(cash|csh|atm)\b/.test(text)) return 'CASH'
  if (/\b(chq|cheque|clg)\b/.test(text)) return 'CHEQUE'
  return 'OTHER'
}

// Names do not contain digits; anything that does is a reference, IFSC, date or cycle marker
// ("BNPAH2627", "3EAUI", "SEP26", "SALARYPAYMENTFORSEP2").
function isReferenceToken(token) {
  if (!token) return true
  if (/\d/.test(token)) return true
  return token.length <= 2
}

function nameTokens(value = '') {
  return stripNoise(value).split(' ').filter((token) => token.length >= 3)
}

function buildCustomerNameTokens(customerName = '') {
  return nameTokens(customerName).filter((token) => !RAIL_WORDS.has(token))
}

// The payer's name as it appears in the narration / counterparty, with rails, bank codes, references
// and the customer's own name stripped. Empty when the credit cannot be attributed to anyone.
function extractPayerName({ counterParty, narration, classification, purpose }, customerTokens = []) {
  const candidates = []
  const counter = stripNoise(counterParty)
  if (counter && !GENERIC_SOURCE_LABELS.has(counter)) candidates.push(counter)

  const segments = String(narration || '')
    .split(/[/\-*~:|_,;]+|\s{2,}/)
    .map((segment) => stripNoise(segment))
    .filter(Boolean)
  for (const segment of segments) {
    if (GENERIC_SOURCE_LABELS.has(segment)) continue
    candidates.push(segment)
  }
  if (!candidates.length) {
    const fallback = stripNoise([classification, purpose].join(' '))
    if (fallback && !GENERIC_SOURCE_LABELS.has(fallback)) candidates.push(fallback)
  }

  const kept = []
  const seen = new Set()
  for (const candidate of candidates) {
    for (const rawToken of candidate.split(' ')) {
      if (isReferenceToken(rawToken) || RAIL_WORDS.has(rawToken)) continue
      const token = normalizePayerToken(rawToken)
      if (!token || token.length < 3 || RAIL_WORDS.has(token) || seen.has(token)) continue
      if (customerTokens.some((own) => isSameNameToken(own, token))) continue
      seen.add(token)
      kept.push(token)
    }
  }
  return kept.join(' ').trim()
}

// Bank narrations truncate names ("Ankit Chou" for Choudhary), so a 4+ letter prefix on either side
// counts as the same name token.
function isSameNameToken(own, word) {
  if (!own || !word) return false
  if (own === word) return true
  if (word.length >= 4 && own.startsWith(word)) return true
  return own.length >= 4 && word.startsWith(own)
}

function matchesCustomerName(text = '', customerTokens = []) {
  if (!customerTokens.length) return false
  const words = stripNoise(text).split(' ')
  const hits = customerTokens.filter((token) => words.some((word) => isSameNameToken(token, word)))
  if (customerTokens.length === 1) return hits.length === 1
  return hits.length >= 2
}

// Brand names are matched on word boundaries. A bare substring test flagged ordinary words as
// lenders ("SALARY PAYMENT" contains "payme", "SIMPLE" contains "simpl", "NIRAV" contains "nira"),
// which turned real salary credits into LENDER_CREDIT. Only multi-word brands also get the
// space-stripped comparison, so "EARLYSALARY" still matches "early salary".
function matchesLender(text = '') {
  const normalized = stripNoise(text)
  const padded = ` ${normalized} `
  const compact = normalized.replace(/\s+/g, '')
  return LENDER_BRANDS.some((rawBrand) => {
    const brand = rawBrand.trim()
    // Short brands must be a whole word; longer ones may carry a suffix ("KREDITBEEFINSERV").
    const startsWord = padded.includes(` ${brand}`)
    if (brand.length <= 6 && !brand.includes(' ')) return padded.includes(` ${brand} `)
    if (startsWord) return true
    return brand.includes(' ') && compact.includes(brand.replace(/\s+/g, ''))
  })
}

function hasSalaryKeyword(text = '') {
  return SALARY_KEYWORD_PATTERN.test(stripNoise(text))
}

const COMPANY_TERM_PATTERNS = COMPANY_TERMS.map((term) => new RegExp(`\\b${term.trim().replace(/\s+/g, '\\s+')}\\b`))

function looksLikeCompanySource(text = '') {
  const normalized = stripNoise(text)
  if (!normalized) return false
  if (KNOWN_SALARY_EMPLOYER_PATTERNS.some((pattern) => normalized.includes(pattern))) return true
  return COMPANY_TERM_PATTERNS.some((pattern) => pattern.test(normalized))
}

const HINT_STOP_WORDS = new Set([
  'pvt', 'ltd', 'limited', 'private', 'public', 'company', 'co', 'the', 'and', 'of', 'india', 'corp', 'inc', 'llp'
])

// Industry words shared by thousands of employers. They help confirm a match but cannot make one
// on their own: "Fintech Cloud" must not match "IDFBN Fintech" just because both are fintechs.
const WEAK_COMPANY_TOKENS = new Set([
  'services', 'service', 'solutions', 'solution', 'group', 'technologies', 'technology', 'tech', 'infotech',
  'info', 'software', 'systems', 'system', 'enterprises', 'enterprise', 'industries', 'industry',
  'international', 'global', 'digital', 'consulting', 'consultancy', 'consultants', 'fintech', 'finance',
  'financial', 'capital', 'media', 'network', 'networks', 'logistics', 'pharma', 'pharmaceuticals', 'motors',
  'engineering', 'engineers', 'healthcare', 'hospital', 'hospitals', 'retail', 'foods', 'textiles', 'exports',
  'trading', 'traders', 'labs', 'holdings', 'ventures', 'payments', 'bank', 'insurance', 'life', 'general',
  'sales', 'marketing', 'manufacturing', 'products', 'works', 'associates', 'agency', 'agencies', 'school',
  'college', 'university', 'institute', 'academy', 'foundation', 'trust', 'hotels', 'hotel', 'motor',
  'automobiles', 'constructions', 'construction', 'builders', 'developers', 'infra', 'realty', 'projects'
])

function buildCompanyTokens(companyName = '') {
  return stripNoise(companyName).split(' ').filter((token) => token.length >= 3 && !HINT_STOP_WORDS.has(token))
}

function levenshtein(a, b) {
  const m = a.length
  const n = b.length
  const dp = Array.from({ length: m + 1 }, (_, i) => Array.from({ length: n + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)))
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1])
    }
  }
  return dp[m][n]
}

// A declared-employer token matches a word in the payer text exactly, as a prefix of a truncated
// word ("limite"), or within one edit for words of 5+ letters (typos, "fintch").
function companyTokenMatches(token, text) {
  const words = stripNoise(text).split(' ')
  return words.some((word) => {
    if (word === token) return true
    if (token.length >= 5 && word.startsWith(token)) return true
    if (token.length >= 5 && word.length >= 5 && token.startsWith(word)) return true
    if (token.length >= 5 && Math.abs(word.length - token.length) <= 2 && levenshtein(token, word) <= 1) return true
    return false
  })
}

// The distinctive part of the declared employer must appear: at least half of its distinctive
// words ("Volkswagen Group Sales India" matches a truncated "VOLKSWAGEN GROU"), and when the name
// is made only of industry words, every one of them ("Tech Solutions").
function matchesDeclaredEmployer(text, companyTokens = []) {
  if (!companyTokens.length) return false
  const compactText = stripNoise(text).replace(/\s+/g, '')
  const compactCompany = companyTokens.join('')
  if (compactCompany.length >= 6 && compactText.includes(compactCompany)) return true
  const strongTokens = companyTokens.filter((token) => !WEAK_COMPANY_TOKENS.has(token))
  if (strongTokens.length) {
    // Two distinctive words are enough however long the registered name is; a name with only
    // two needs both ("Jublee Dealers" must not match every "... Dealers").
    const matched = strongTokens.filter((token) => companyTokenMatches(token, text))
    return matched.length >= Math.min(2, strongTokens.length)
  }
  return companyTokens.every((token) => companyTokenMatches(token, text))
}

// ---------------------------------------------------------------------------------------------
// Normalisation and exclusion
// ---------------------------------------------------------------------------------------------

// Uploaded-statement parsers sometimes glue the page footer onto the last narration of a page.
const STATEMENT_FOOTER_PATTERN = /\b(contents of this statement|this is a (computer|system) generated|statement of account|page \d+ of \d+|registered office)\b.*$/i
// The account's own bank naming itself in every row ("HDFC BANK LIMITED") must not make an
// individual payer look like a company.
const BANK_NAME_PATTERN = /\b(hdfc|icici|axis|kotak( mahindra)?|sbi|state bank of india|yes|idfc( first)?|federal|indusind|bandhan|rbl|dcb|karnataka|south indian|city union|bank of (baroda|india|maharashtra)|canara|union|punjab national|pnb|indian|uco|central|idbi|au small finance|equitas|ujjivan|jana small finance|standard chartered|citi|hsbc|dbs|deutsche|barclays|jammu and kashmir|karur vysya|tamilnad mercantile) bank( limited| ltd| of india)?\b/gi

function stripBankBoilerplate(value = '') {
  return String(value || '').replace(STATEMENT_FOOTER_PATTERN, '').replace(BANK_NAME_PATTERN, ' ').replace(/\s+/g, ' ').trim()
}

function normalizeTransaction(txn = {}) {
  const amount = normalizeDecimal(txn.amount)
  const transactionDate = parseFlexibleTimestamp(txn.transactionTimestamp ?? txn.transaction_timestamp ?? txn.transactionDate)
  const narration = stripBankBoilerplate(txn.narration)
  const counterParty = stripBankBoilerplate(txn.counterParty ?? txn.counter_party)
  const classification = String(txn.classification || '').trim()
  const purpose = String(txn.purpose || '').trim()
  const txnMode = String(txn.txnMode ?? txn.txn_mode ?? '').trim()
  const instrument = String(txn.instrument || '').trim()
  const txnType = String(txn.txnType ?? txn.txn_type ?? '').trim().toUpperCase()
  return {
    sourceId: txn.id ?? txn.transactionId ?? txn.txnId ?? txn.txn_id ?? null,
    amount,
    transactionDate,
    transactionTimestamp: txn.transactionTimestamp ?? txn.transaction_timestamp ?? null,
    txnType,
    narration,
    counterParty,
    classification,
    purpose,
    txnMode,
    instrument,
    combinedText: [narration, counterParty, classification, purpose].join(' '),
    rail: detectRail({ narration, counterParty, classification, purpose, txnMode, instrument })
  }
}

function classifyCredit(txn, context) {
  const { customerTokens, companyTokens, debits } = context
  const text = txn.combinedText
  const normalizedText = stripNoise(text)
  const classificationText = stripNoise(`${txn.classification} ${txn.purpose}`)
  const employerMatch = matchesDeclaredEmployer(text, companyTokens)

  if (txn.rail === 'UPI') return { exclusion: 'UPI_RAIL' }
  if (txn.rail === 'CASH') return { exclusion: 'CASH' }
  if (SELF_PATTERNS.some((pattern) => pattern.test(normalizedText))) return { exclusion: 'SELF_TRANSFER' }
  // The aggregator's own LOAN / BNPL classification is final — a declared employer whose name
  // happens to match a lender's ("Rajdhani Tubes" vs "RAJDHANI FINLEASE", category LOAN) does not
  // turn a disbursal into pay.
  if (/\b(pennydrop|penny drop|verification)\b/.test(classificationText)) {
    return { exclusion: 'LENDER_CREDIT' }
  }
  // The aggregator's LOAN / BNPL / LIABILITY tag is a guess made from the payer's name and is often
  // wrong for real salary. It stays final unless the credit itself says it is pay: a salary keyword
  // or the declared employer, with no lender brand, lender word or loan wording anywhere in it. A
  // lender that happens to share the employer's name ("RAJDHANI FINLEASE") still fails that test.
  let filterText = normalizedText
  if (/\b(bnpl|loan|liability)\b/.test(classificationText)) {
    // Judge the narration and payer only: the classification text itself contains "loan".
    const payerText = stripNoise(`${txn.narration} ${txn.counterParty}`)
    const looksLikeLoan = matchesLender(payerText)
      || LENDER_TERM_PATTERNS.some((pattern) => pattern.test(payerText))
      || /\b(loan|disburs\w*|emi|bnpl|pay ?later|credit ?line|advance ?salary|salary ?advance|penny ?drop|verification|flexsalary|earlysalary)\b/.test(payerText)
    const markedAsPay = (employerMatch || hasSalaryKeyword(payerText)) && !looksLikeLoan
    if (!markedAsPay) return { exclusion: 'LENDER_CREDIT' }
    // The tag that brought us here must not exclude the credit again through the keyword filters.
    filterText = payerText
  }
  // Beyond that, a payer that is the declared employer is trusted over keyword heuristics ("XYZ Home
  // Loans Pvt Ltd" can pay a salary); everything else goes through the lender and non-salary filters.
  if (!employerMatch) {
    if (matchesLender(text)) return { exclusion: 'LENDER_CREDIT' }
    if (NON_SALARY_PATTERNS.some((pattern) => pattern.test(filterText))) return { exclusion: 'NON_SALARY_KEYWORD' }
  }

  let payerName = extractPayerName(txn, customerTokens)
  const ownNameInText = matchesCustomerName(text, customerTokens)
  const knownEmployer = KNOWN_SALARY_EMPLOYER_PATTERNS.some((pattern) => normalizedText.includes(pattern))
  if (!employerMatch && !knownEmployer && !hasSalaryKeyword(text) && LENDER_TERM_PATTERNS.some((pattern) => pattern.test(filterText))) {
    return { exclusion: 'LENDER_CREDIT' }
  }
  const companyLike = looksLikeCompanySource(payerName) || looksLikeCompanySource(text)
  const payerTokens = payerName.split(' ').filter(Boolean)

  // The customer's own name as payer, with no company behind it, is money moved between their
  // own accounts ("Sent via Jupiter/Ankit Chou"), not income. The one exception is a same-bank bulk
  // payout marked as salary ("BLKIFT/Sal-Bank-sep-26/<employee name>"): employers address those to
  // the employee, and a customer cannot send themselves a bulk transfer.
  // The same holds for an interbank NEFT/RTGS whose own narration says salary ("NEFT CR-ICIC0000104-
  // SALARY OCT-AKSHAY BALIYAN"): the beneficiary field carries the employee's name and the employer's
  // name often does not survive at all. Such a credit is attributed to an anonymous "salary via neft"
  // payer here and folded into the employer's group by mergeCompanyGroups when the amounts agree.
  const bankPaidSalary = (txn.rail === 'NEFT' || txn.rail === 'RTGS') && hasSalaryKeyword(txn.narration)
  const bulkSalaryPayout = (txn.rail === 'INTERNAL' || bankPaidSalary) && hasSalaryKeyword(text)
  if (ownNameInText && !companyLike && !employerMatch && !bulkSalaryPayout && payerTokens.length <= 1) {
    return { exclusion: 'SELF_TRANSFER' }
  }
  if (!payerTokens.length) {
    // "SALARY" with no payer at all still groups as one keyword-only source; a bare transfer does not.
    if (hasSalaryKeyword(text) && (!ownNameInText || bulkSalaryPayout)) payerName = `salary via ${txn.rail.toLowerCase()}`
    else return { exclusion: 'UNIDENTIFIED_SOURCE' }
  }

  const roundTrip = debits.some((debit) => (
    debit.payerName
    && debit.payerName === payerName
    && Math.abs(daysBetween(debit.transactionDate, txn.transactionDate)) <= ROUND_TRIP_DAYS
    && Math.abs(debit.amount - txn.amount) <= txn.amount * ROUND_TRIP_TOLERANCE
  ))
  if (roundTrip) return { exclusion: 'ROUND_TRIP' }

  return { exclusion: null, payerName, companyLike }
}

// ---------------------------------------------------------------------------------------------
// Pay events and recurring runs
// ---------------------------------------------------------------------------------------------

// Credits from one payer inside one pay cycle are one pay event (salary paid in two parts, weekly
// wages, an arrear beside the regular credit). Do not merge across calendar months merely because
// the dates are close: a normal month-end salary followed by an early/partial next-month credit
// must remain two events for recurrence analysis.
function buildPayEvents(credits = []) {
  const sorted = [...credits].sort((a, b) => b.transactionDate.getTime() - a.transactionDate.getTime())
  const events = []
  for (const credit of sorted) {
    const current = events[events.length - 1]
    const gapDays = current ? daysBetween(current.date, credit.transactionDate) : null
    const sameCalendarMonth = getUtcMonthKey(current?.date) === getUtcMonthKey(credit.transactionDate)
    // Weekly wages can straddle a month end, so retain the short-gap merge in that case. A gap
    // which is long enough to be a separate monthly event (15+ days) must not be collapsed just
    // because it crosses the date boundary.
    const crossesMonthWithinSamePayCycle = gapDays != null && gapDays < MIN_PAY_GAP_DAYS
    if (current && (sameCalendarMonth || crossesMonthWithinSamePayCycle) && gapDays <= PAY_EVENT_MERGE_DAYS) {
      current.amount = Number((current.amount + credit.amount).toFixed(2))
      current.firstDate = credit.transactionDate
      current.credits.push(credit)
      continue
    }
    events.push({ date: credit.transactionDate, lastDate: credit.transactionDate, firstDate: credit.transactionDate, amount: credit.amount, credits: [credit] })
  }
  return events
}

// Walks back from the newest event while the gap stays monthly. The run is about cadence; amount
// stability is judged afterwards so one short month (leave, mid-cycle joining) does not cut a
// year of salary down to a single event.
function findRecurringRun(events = []) {
  if (!events.length) return []
  const run = [events[0]]
  for (let index = 1; index < events.length; index += 1) {
    const gap = daysBetween(run[run.length - 1].date, events[index].date)
    if (gap < MIN_PAY_GAP_DAYS || gap > MAX_PAY_GAP_DAYS) break
    run.push(events[index])
  }
  return run
}

// Events at or above 75% of the run's median are the regular pay; anything lower is a partial
// month and is neither counted towards stability nor allowed to drag the figure down.
function regularPayEvents(run = []) {
  if (!run.length) return []
  const runMedian = median(run.map((event) => event.amount))
  return run.filter((event) => event.amount >= runMedian * (1 - AMOUNT_TOLERANCE))
}

// Banks truncate and prefix company names differently from month to month ("FBPT LIVPURE SMART H"
// one month, "LIVPURE SMART HOMES" the next). Company payers whose distinctive words nest inside
// each other are one payer. Individuals keep exact keys, so two people sharing a surname stay apart.
// Words that identify nothing on their own when looking for one company inside another's narration:
// industry and legal-form words, and the pieces of bank names that ride along in NEFT/IMPS
// narrations ("IDFC FIRST", "UNION BANK"): "SECURITIES FIRST" is not "EPIMONEY FIRST".
const MERGE_NOISE_TOKENS = new Set([
  ...WEAK_COMPANY_TOKENS, ...HINT_STOP_WORDS,
  'online', 'limite', 'limit', 'payment', 'payments', 'transfer', 'account', 'credit', 'salary',
  'first', 'federal', 'union', 'central', 'indian', 'small', 'mahindra', 'national', 'standard',
  'chartered', 'baroda', 'maharashtra', 'karnataka', 'kashmir', 'mercantile', 'vysya', 'bandhan',
  'canara', 'equitas', 'ujjivan', 'jammu', 'south', 'state', 'kotak', 'indusind', 'axis', 'icici', 'hdfc'
])

function mergeCompanyGroups(groups = [], companyTokens = []) {
  const distinctive = (key) => new Set(key.split(' ').filter((token) => token.length > 4))
  const needlesOf = (key) => [...distinctive(key)].filter((token) => !MERGE_NOISE_TOKENS.has(token))
  const compactTextOf = (group) => group.credits.map((credit) => stripNoise(credit.combinedText).replace(/ /g, '')).join('|')
  const isEmployerGroup = (group) => matchesDeclaredEmployer(group.credits.map((credit) => credit.combinedText).join(' | '), companyTokens)
  // A payer the bank or narration itself calls salary is an employer too, however little of its
  // name survived the narration ("AIRIQ B2B" by IMPS, category SALARY).
  const isCompanyGroup = (group) => group.credits.some((credit) => credit.companyLike || hasSalaryKeyword(credit.combinedText))
    || isEmployerGroup(group)
  const merged = []
  for (const group of [...groups].sort((a, b) => b.credits.length - a.credits.length)) {
    const tokens = distinctive(group.key)
    const needles = needlesOf(group.key)
    const text = compactTextOf(group)
    const companyGroup = isCompanyGroup(group)
    const employerGroup = companyGroup && isEmployerGroup(group)
    const target = companyGroup
      ? merged.find((existing) => {
        if (!existing.companyGroup) return false
        // Every credit the declared employer sent is one payer, however the bank spells it that month.
        if (employerGroup && existing.employerGroup) return true
        const existingTokens = distinctive(existing.key)
        if (tokens.size && existingTokens.size) {
          const [small, large] = tokens.size <= existingTokens.size ? [tokens, existingTokens] : [existingTokens, tokens]
          if ([...small].every((token) => large.has(token))) return true
        }
        // "AIR IQ ONLINE PRIVATE LIMITED" by NEFT one month, "AIRIQ B2B ONL" by IMPS the next: a
        // distinctive word of one payer sits inside the other's narration once spaces are removed.
        return existing.needles.some((needle) => text.includes(needle))
          || needles.some((needle) => existing.text.includes(needle))
      })
      : null
    if (target) {
      target.credits.push(...group.credits)
      target.text += `|${text}`
      for (const needle of needles) if (!target.needles.includes(needle)) target.needles.push(needle)
      target.employerGroup = target.employerGroup || employerGroup
      continue
    }
    merged.push({ key: group.key, credits: [...group.credits], companyGroup, employerGroup, needles, text })
  }
  return foldAnonymousSalaryGroups(merged)
}

// "salary via neft" is a credit whose narration says salary but whose payer name was lost. It has no
// words to match the employer's group on, so it is attributed by amount instead: when exactly one
// named company payer pays within ANONYMOUS_SALARY_AMOUNT_TOLERANCE of it, they are the same payroll.
// Left unfolded, one real salary splits across two payer keys and neither shows a monthly cadence.
const ANONYMOUS_SALARY_AMOUNT_TOLERANCE = 0.1
function foldAnonymousSalaryGroups(groups = []) {
  const isAnonymous = (group) => /^salary via [a-z]+$/.test(group.key)
  const named = groups.filter((group) => !isAnonymous(group) && group.companyGroup)
  const result = []
  for (const group of groups) {
    if (!isAnonymous(group)) { result.push(group); continue }
    const groupMedian = median(group.credits.map((credit) => credit.amount))
    const matches = named.filter((candidate) => {
      const candidateMedian = median(candidate.credits.map((credit) => credit.amount))
      return groupMedian > 0 && Math.abs(candidateMedian - groupMedian) <= groupMedian * ANONYMOUS_SALARY_AMOUNT_TOLERANCE
    })
    if (matches.length !== 1) { result.push(group); continue }
    matches[0].credits.push(...group.credits)
    matches[0].text += `|${group.text}`
  }
  return result
}

function circularDayMean(days = []) {
  if (!days.length) return null
  const radians = days.map((day) => ((day - 1) / 31) * 2 * Math.PI)
  const x = radians.reduce((sum, value) => sum + Math.cos(value), 0) / radians.length
  const y = radians.reduce((sum, value) => sum + Math.sin(value), 0) / radians.length
  let angle = Math.atan2(y, x)
  if (angle < 0) angle += 2 * Math.PI
  return Math.min(31, Math.max(1, Math.round((angle / (2 * Math.PI)) * 31) + 1))
}

function evidenceLevelFor(group, companyTokens) {
  const texts = group.credits.map((credit) => `${credit.combinedText} ${credit.payerName}`)
  if (matchesDeclaredEmployer(texts.join(' | '), companyTokens)) return 'EMPLOYER_MATCH'
  if (texts.some((text) => hasSalaryKeyword(text))) return 'SALARY_KEYWORD'
  if (group.credits.some((credit) => credit.companyLike)) return 'COMPANY_LIKE'
  return 'NAMED_SOURCE'
}

function minEventsFor(evidenceLevel) {
  return evidenceLevel === 'NAMED_SOURCE' ? MIN_EVENTS_WEAK : MIN_EVENTS_STRONG
}

function confidenceFor(evidenceLevel, eventCount) {
  if (evidenceLevel === 'EMPLOYER_MATCH' || evidenceLevel === 'SALARY_KEYWORD') return eventCount >= 3 ? 'HIGH' : 'MEDIUM'
  if (evidenceLevel === 'COMPANY_LIKE') return eventCount >= 3 ? 'MEDIUM' : 'LOW'
  return 'LOW'
}

function modeFor(evidenceLevel, eventCount) {
  const label = {
    EMPLOYER_MATCH: 'EMPLOYER_MATCH',
    SALARY_KEYWORD: 'SALARY_KEYWORD',
    COMPANY_LIKE: 'COMPANY_PATTERN',
    NAMED_SOURCE: 'FIXED_CREDIT_PATTERN'
  }[evidenceLevel]
  return `AA_${Math.min(eventCount, 6)}M_${label}`
}

// ---------------------------------------------------------------------------------------------
// Main analysis
// ---------------------------------------------------------------------------------------------

function resolveOptions(options = {}) {
  const referenceDate = parseFlexibleTimestamp(options.referenceDate) || new Date()
  return {
    referenceDate,
    lookbackMonths: Number(options.lookbackMonths) || MAX_SALARY_LOOKBACK_MONTHS,
    recencyDays: Number(options.recencyDays) || SALARY_RECENCY_DAYS,
    minSalaryCreditAmount: Number(options.minSalaryCreditAmount) || MIN_SALARY_CREDIT_AMOUNT,
    companyTokens: buildCompanyTokens(options.hintCompanyName || ''),
    hintCompanyName: String(options.hintCompanyName || '').trim() || null,
    hintSalaryBracket: normalizeSalaryBracketRange(options.hintSalaryBracket),
    customerTokens: buildCustomerNameTokens(options.customerName || '')
  }
}

function analyzeAaSalaryDetailed(transactions = [], options = {}) {
  const resolved = resolveOptions(options)
  const { referenceDate, lookbackMonths, recencyDays, minSalaryCreditAmount, companyTokens, customerTokens } = resolved

  const includeVerdicts = Boolean(options.includeTransactionVerdicts)
  const normalized = (Array.isArray(transactions) ? transactions : [])
    .map((txn, sourceIndex) => ({ ...normalizeTransaction(txn), sourceIndex }))
    .filter((txn) => txn.amount != null && txn.amount > 0 && txn.transactionDate)
  // Per-credit explanation (why each credit was or was not treated as salary), keyed by the
  // caller's row index/id. Only built on request: the BRE snapshot does not need it.
  const verdicts = new Map()
  const recordVerdict = (txn, verdict) => {
    if (!includeVerdicts || txn.txnType !== 'CREDIT') return
    verdicts.set(txn.sourceIndex, { index: txn.sourceIndex, id: txn.sourceId, ...verdict })
  }

  const newestTransaction = normalized.reduce((latest, txn) => (!latest || txn.transactionDate > latest ? txn.transactionDate : latest), null)
  const oldestTransaction = normalized.reduce((earliest, txn) => (!earliest || txn.transactionDate < earliest ? txn.transactionDate : earliest), null)
  const dataCoverage = {
    referenceDate: referenceDate.toISOString(),
    transactionCount: normalized.length,
    oldestTransaction: oldestTransaction ? oldestTransaction.toISOString() : null,
    newestTransaction: newestTransaction ? newestTransaction.toISOString() : null,
    daysSinceNewestTransaction: newestTransaction ? daysBetween(referenceDate, newestTransaction) : null,
    monthsCovered: oldestTransaction && newestTransaction
      ? (monthKeyToIndex(getUtcMonthKey(newestTransaction)) - monthKeyToIndex(getUtcMonthKey(oldestTransaction)) + 1)
      : 0,
    stale: Boolean(newestTransaction) && daysBetween(referenceDate, newestTransaction) > recencyDays
  }

  const empty = (rejectionReason) => ({
    salary: null,
    rejectionReason,
    dataCoverage,
    candidates: [],
    otherRecurringIncome: [],
    staleSalary: null,
    exclusionCounts: {},
    ...(includeVerdicts ? { transactionVerdicts: [...verdicts.values()] } : {})
  })

  if (!normalized.length) return empty('NO_TRANSACTIONS')

  const debits = normalized
    .filter((txn) => txn.txnType === 'DEBIT')
    .map((txn) => ({ ...txn, payerName: extractPayerName(txn, customerTokens) }))

  const credits = []
  for (const txn of normalized) {
    if (txn.txnType !== 'CREDIT') continue
    if (!isWithinSalaryLookbackWindow(txn.transactionDate, referenceDate, lookbackMonths)) {
      recordVerdict(txn, { status: 'OUTSIDE_LOOKBACK' })
      continue
    }
    if (txn.amount < minSalaryCreditAmount) {
      recordVerdict(txn, { status: 'BELOW_MIN_AMOUNT' })
      continue
    }
    credits.push(txn)
  }

  const exclusionCounts = {}
  const eligible = []
  const context = { customerTokens, companyTokens, debits }
  for (const credit of credits) {
    const verdict = classifyCredit(credit, context)
    if (verdict.exclusion) {
      exclusionCounts[verdict.exclusion] = (exclusionCounts[verdict.exclusion] || 0) + 1
      recordVerdict(credit, { status: 'EXCLUDED', exclusion: verdict.exclusion })
      continue
    }
    recordVerdict(credit, { status: 'ELIGIBLE', payer: verdict.payerName, companyLike: Boolean(verdict.companyLike) })
    eligible.push({ ...credit, payerName: verdict.payerName, companyLike: verdict.companyLike })
  }

  const groups = new Map()
  for (const credit of eligible) {
    const key = credit.payerName
    if (!groups.has(key)) groups.set(key, { key, credits: [] })
    groups.get(key).credits.push(credit)
  }
  const mergedGroups = mergeCompanyGroups([...groups.values()], companyTokens)

  const candidates = []
  for (const group of mergedGroups) {
    const events = buildPayEvents(group.credits)
    const cadenceRun = findRecurringRun(events)
    const run = regularPayEvents(cadenceRun)
    const latestEvent = cadenceRun[0]
    const evidenceLevel = evidenceLevelFor(group, companyTokens)
    const requiredEvents = minEventsFor(evidenceLevel)
    const daysSinceLatest = daysBetween(referenceDate, latestEvent.lastDate)
    const recent = daysSinceLatest <= recencyDays
    const enoughEvents = run.length >= requiredEvents
    const runMedian = median(run.map((event) => event.amount))
    const busiestEventCredits = Math.max(0, ...cadenceRun.map((event) => event.credits.length))
    let status = 'SALARY'
    if (busiestEventCredits > MAX_CREDITS_PER_PAY_EVENT) status = 'BUSINESS_RECEIPTS'
    else if (!enoughEvents) status = 'INSUFFICIENT_EVENTS'
    else if (!recent) status = 'STALE'
    candidates.push({
      payer: group.key,
      evidenceLevel,
      status,
      eventCount: run.length,
      partialEventCount: cadenceRun.length - run.length,
      requiredEvents,
      medianAmount: runMedian,
      latestDate: latestEvent.lastDate.toISOString(),
      daysSinceLatest,
      rail: latestEvent.credits[0].rail,
      events: run.map((event) => ({
        date: event.date.toISOString(),
        amount: event.amount,
        narration: (event.credits[0].narration || event.credits[0].counterParty || '').slice(0, 120)
      })),
      run,
      group
    })
  }

  if (includeVerdicts) {
    for (const candidate of candidates) {
      const runCredits = new Set(candidate.run.flatMap((event) => event.credits))
      const cadenceCredits = new Set(findRecurringRun(buildPayEvents(candidate.group.credits)).flatMap((event) => event.credits))
      for (const credit of candidate.group.credits) {
        const existing = verdicts.get(credit.sourceIndex) || {}
        const status = runCredits.has(credit) ? 'CANDIDATE_EVENT' : (cadenceCredits.has(credit) ? 'PARTIAL_EVENT' : 'OUTSIDE_RUN')
        recordVerdict(credit, { ...existing, status, payer: candidate.payer, evidenceLevel: candidate.evidenceLevel, candidateStatus: candidate.status })
      }
    }
  }

  const rank = (candidate) => [
    EVIDENCE_RANK[candidate.evidenceLevel],
    candidate.eventCount,
    -candidate.daysSinceLatest,
    candidate.medianAmount
  ]
  const better = (a, b) => {
    const ra = rank(a)
    const rb = rank(b)
    for (let index = 0; index < ra.length; index += 1) {
      if (ra[index] !== rb[index]) return rb[index] - ra[index]
    }
    return 0
  }
  candidates.sort(better)

  // Guards on the winning candidate:
  //  - an unnamed individual's transfers are not the salary when a better-evidenced payer (the
  //    declared employer, or any recurring keyword / company payer) is in the statement — that
  //    payer's credits are the salary and must qualify on their own;
  //  - a payer earning less than half of what the declared employer paid is not a replacement job;
  //  - an individual's transfers must sit inside the declared income band.
  const employerCandidate = candidates.find((candidate) => candidate.evidenceLevel === 'EMPLOYER_MATCH') || null
  const rankOf = (candidate) => EVIDENCE_RANK[candidate.evidenceLevel]
  let best = candidates.find((candidate) => candidate.status === 'SALARY') || null
  let blockedBy = null
  let blockedReason = null
  if (best) {
    const stronger = candidates.find((candidate) => (
      candidate !== best
      && rankOf(candidate) > rankOf(best)
      && (candidate.evidenceLevel === 'EMPLOYER_MATCH' || candidate.eventCount >= 2)
    ))
    const bracket = resolved.hintSalaryBracket
    if (best.evidenceLevel === 'NAMED_SOURCE' && stronger) {
      blockedBy = stronger
    } else if (best.evidenceLevel !== 'EMPLOYER_MATCH' && employerCandidate && employerCandidate.medianAmount > best.medianAmount * 2) {
      blockedBy = employerCandidate
    } else if (bracket && bracket.min && best.evidenceLevel !== 'EMPLOYER_MATCH' && best.evidenceLevel !== 'SALARY_KEYWORD') {
      // Individuals must sit inside the declared band; a company that is not the declared employer
      // may pay less (a smaller new job) but not wildly more.
      const ceiling = bracket.max ? bracket.max * 2 : bracket.min * 5
      const belowFloor = best.evidenceLevel === 'NAMED_SOURCE' && best.medianAmount < bracket.min * 0.5
      if (belowFloor || best.medianAmount > ceiling) {
        blockedBy = best
        blockedReason = 'INCOME_OUTSIDE_DECLARED_BRACKET'
      }
    }
    if (blockedBy) {
      blockedReason = blockedReason || (blockedBy.daysSinceLatest > recencyDays ? 'SALARY_STALE' : 'INSUFFICIENT_SALARY_MONTHS')
      best = null
    }
  }
  const staleSalary = candidates.find((candidate) => candidate.status === 'STALE') || null
  const otherRecurringIncome = candidates
    .filter((candidate) => candidate !== best && candidate.status !== 'SALARY')
    .map(({ run, group, ...rest }) => rest)

  const publicCandidates = candidates.slice(0, 5).map(({ run, group, ...rest }) => rest)

  if (!best) {
    // Most specific reason first: a dormant account, a salary that stopped, a payer that recurs
    // too few times, then why every large credit was thrown out.
    let rejectionReason = 'NO_SALARY_CREDIT_FOUND'
    if (dataCoverage.stale) rejectionReason = 'AA_DATA_STALE'
    else if (blockedReason) rejectionReason = blockedReason
    else if (employerCandidate && employerCandidate.status === 'BUSINESS_RECEIPTS') rejectionReason = 'BUSINESS_RECEIPTS'
    else if (employerCandidate && employerCandidate.status !== 'SALARY') {
      rejectionReason = employerCandidate.daysSinceLatest > recencyDays ? 'SALARY_STALE' : 'INSUFFICIENT_SALARY_MONTHS'
    }
    else if (staleSalary) rejectionReason = 'SALARY_STALE'
    else if (candidates.length && candidates.every((candidate) => candidate.status === 'BUSINESS_RECEIPTS')) rejectionReason = 'BUSINESS_RECEIPTS'
    else if (candidates.length) rejectionReason = 'INSUFFICIENT_SALARY_MONTHS'
    else if (!credits.length) rejectionReason = 'NO_LARGE_CREDITS'
    else if (exclusionCounts.UPI_RAIL === credits.length) rejectionReason = 'ONLY_UPI_CREDITS'
    else rejectionReason = 'NO_IDENTIFIABLE_PAYER'
    return {
      ...empty(rejectionReason),
      candidates: publicCandidates,
      otherRecurringIncome,
      staleSalary: staleSalary ? { ...staleSalary, run: undefined, group: undefined } : null,
      exclusionCounts
    }
  }

  const run = best.run
  const latestEvent = run[0]
  const latestCredit = [...latestEvent.credits].sort((a, b) => b.transactionDate - a.transactionDate)[0]
  const runCredits = run.flatMap((event) => event.credits)
  for (const credit of runCredits) {
    recordVerdict(credit, { ...(verdicts.get(credit.sourceIndex) || {}), status: 'SALARY' })
  }
  const threeMonthsAgo = new Date(referenceDate.getTime() - 92 * DAY_MS)
  const breakdown = buildMonthlySalaryBreakdown(
    runCredits.map((credit) => ({ transactionDate: credit.transactionDate, amount: credit.amount })),
    referenceDate,
    lookbackMonths
  )
  // Paid by someone other than the declared employer (payroll vendor, group company — or a story
  // that does not add up): kept, but never above LOW confidence and flagged for the reviewer.
  const employerMismatch = Boolean(companyTokens.length) && best.evidenceLevel !== 'EMPLOYER_MATCH'
  // "SALARY" credits with no payer name at all can come from anyone; never more than MEDIUM.
  const payerUnidentified = best.payer.startsWith('salary via ')
  const baseConfidence = confidenceFor(best.evidenceLevel, run.length)
  const confidence = employerMismatch ? 'LOW' : (payerUnidentified && baseConfidence === 'HIGH' ? 'MEDIUM' : baseConfidence)

  const salary = {
    monthlySalary: best.medianAmount,
    totalSalary: best.medianAmount,
    salarySource: 'ACCOUNT_AGGREGATOR',
    salaryDetectionMode: modeFor(best.evidenceLevel, run.length),
    salaryCreditCountLast3Months: run.filter((event) => event.date >= threeMonthsAgo).length,
    salaryCreditCountLastWindowMonths: run.length,
    salaryWindowMonths: Math.min(run.length, lookbackMonths),
    matchedMonthCount: run.length,
    salaryMonthlyBreakdown: breakdown,
    salaryMonthsWithCredit: breakdown.filter((item) => item.hasCredit).length,
    inferredEmployerName: best.evidenceLevel === 'EMPLOYER_MATCH' ? resolved.hintCompanyName : best.payer,
    latestSalaryAmount: latestEvent.amount,
    latestSalaryDate: latestCredit.transactionTimestamp || latestCredit.transactionDate.toISOString(),
    latestSalaryNarration: latestCredit.narration || latestCredit.counterParty || null,
    meanSalaryCreditDayOfMonth: circularDayMean(run.map((event) => event.date.getUTCDate())),
    confidence,
    salaryEvidence: {
      payer: best.payer,
      evidenceLevel: best.evidenceLevel,
      rail: best.rail,
      eventCount: run.length,
      events: best.events,
      declaredEmployer: resolved.hintCompanyName,
      declaredBracket: resolved.hintSalaryBracket?.label || null,
      employerMismatch,
      payerUnidentified,
      bracketMismatch: Boolean(
        resolved.hintSalaryBracket
        && (best.medianAmount < resolved.hintSalaryBracket.min * 0.5
          || (resolved.hintSalaryBracket.max && best.medianAmount > resolved.hintSalaryBracket.max * 2))
      ),
      exclusionCounts
    }
  }

  return {
    salary,
    rejectionReason: null,
    dataCoverage,
    candidates: publicCandidates,
    otherRecurringIncome,
    staleSalary: null,
    exclusionCounts,
    ...(includeVerdicts ? { transactionVerdicts: [...verdicts.values()] } : {})
  }
}

function analyzeAaSalaryTransactions(transactions = [], options = {}) {
  return analyzeAaSalaryDetailed(transactions, options).salary
}

// Count of salary-looking credits (employer / keyword / company-like payer) in the lookback, used
// as weak evidence that an account carries income even when no recurring run qualifies.
function buildSalaryEvidence(transactions = [], options = {}) {
  const detailed = analyzeAaSalaryDetailed(transactions, options)
  const strong = detailed.candidates.filter((candidate) => candidate.evidenceLevel !== 'NAMED_SOURCE')
  if (!strong.length) return null
  const latest = strong.reduce((best, candidate) => (!best || candidate.latestDate > best.latestDate ? candidate : best), null)
  return {
    salaryLikeCreditCount: strong.reduce((sum, candidate) => sum + candidate.eventCount, 0),
    latestSalaryLikeAmount: latest.events[0]?.amount ?? null,
    latestSalaryLikeDate: latest.latestDate,
    latestSalaryLikeNarration: latest.events[0]?.narration || null,
    inferredEmployerName: latest.payer
  }
}

module.exports = {
  MIN_SALARY_CREDIT_AMOUNT,
  MAX_SALARY_LOOKBACK_MONTHS,
  SALARY_RECENCY_DAYS,
  analyzeAaSalaryTransactions,
  analyzeAaSalaryDetailed,
  buildMonthlySalaryBreakdown,
  buildSalaryEvidence,
  medianMonthlySalary,
  normalizeSalaryBracketRange,
  // exported for tests
  _internal: { extractPayerName, detectRail, classifyCredit, matchesDeclaredEmployer, looksLikeCompanySource, normalizeTransaction, matchesLender, LENDER_BRANDS }
}
