/**
 * Legacy offer rule engine.
 *
 * Status:
 * - kept for rollback and fallback safety
 * - not the primary source of truth for the current Finncube sheet rules
 *
 * The active detailed business rules now live in:
 * - `backend/businessRules/finncubeRuleEngine.v2.json`
 * - `backend/businessRules/eligibilityRuleEngine.js`
 *
 * This file should be treated as legacy fallback logic only.
 */

function envNumber(name, fallback) {
  const value = process.env[name];
  if (value === null || typeof value === 'undefined' || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const DEFAULT_OFFER_RULE_CONFIG = {
  lowScoreAmount: envNumber('BRE_OFFER_LOW_SCORE_AMOUNT', 10000),
  defaultAmount: envNumber('BRE_OFFER_DEFAULT_AMOUNT', 10000),
  highTierAmount: envNumber('BRE_OFFER_HIGH_TIER_AMOUNT', 50000),
  score700TierAmount: envNumber('BRE_OFFER_SCORE_700_PLUS_AMOUNT', 40000),
  score650TierAmount: envNumber('BRE_OFFER_SCORE_650_699_AMOUNT', 40000),
  score600TierAmount: envNumber('BRE_OFFER_SCORE_600_649_AMOUNT', 30000),
  minLargeLoanAmount: envNumber('BRE_MIN_LARGE_LOAN_AMOUNT', 500000),
  minHighTierScore: envNumber('BRE_MIN_HIGH_TIER_SCORE', 700),
  minScore510: envNumber('BRE_MIN_SCORE_510_TIER', 510),
  minScore650: envNumber('BRE_MIN_SCORE_650_TIER', 650),
  minScore600: envNumber('BRE_MIN_SCORE_600_TIER', 600),
  maxEligibleAge: envNumber('BRE_MAX_ELIGIBLE_AGE', 59)
};

function toNumber(value) {
  if (value === null || typeof value === 'undefined') return null;
  const numeric = Number(String(value).replace(/[^\d.-]/g, ''));
  return Number.isFinite(numeric) ? numeric : null;
}

function getPerformAttributesMap(accountSummary) {
  const attrs = Array.isArray(accountSummary?.['PERFORM-ATTRIBUTES'])
    ? accountSummary['PERFORM-ATTRIBUTES']
    : [];
  const map = {};
  for (const item of attrs) {
    const key = String(item?.['ATTR-NAME'] || '').trim().toUpperCase();
    if (!key) continue;
    map[key] = item?.['ATTR-VALUE'];
  }
  return map;
}

function computeNoCurrentOverdue(accountSummary) {
  const primary = accountSummary?.['PRIMARY-ACCOUNTS-SUMMARY'] || {};
  const overdueAccounts = toNumber(primary?.['OVERDUE-ACCOUNTS']);
  const totalOverdueAmount = toNumber(primary?.['TOTAL-AMT-OVERDUE']);

  const overdueAccountsOk = overdueAccounts === null || overdueAccounts <= 0;
  const overdueAmountOk = totalOverdueAmount === null || totalOverdueAmount <= 0;
  return overdueAccountsOk && overdueAmountOk;
}

function computeGoodRepaymentRecently(accountSummary) {
  const attrs = getPerformAttributesMap(accountSummary);
  const indicatorKeys = [
    'NEW-DELINQ-ACCOUNT-IN-LAST-SIX-MONTHS',
    'NUMBER-OF-LOANS-DELINQUENT-IN-LAST-12-MONTHS',
    'MAX-DELINQ-INCREASE-12-MONTHS',
    'TOTAL-DELINQ-INCREASE-12-MONTHS'
  ];

  let hasAnyIndicator = false;
  for (const key of indicatorKeys) {
    const value = toNumber(attrs[key]);
    if (value === null) continue;
    hasAnyIndicator = true;
    if (value > 0) return false;
  }

  // If CRIF does not return these indicators, do not auto-promote to high tier.
  return hasAnyIndicator;
}

function computeHasLargeAutoOrPersonalLoan(creditReport, config) {
  if (creditReport?.hasLargeAutoOrPersonalLoan === true) return true;
  const maxAutoOrPersonalLoanAmount = toNumber(creditReport?.maxAutoOrPersonalLoanAmount);
  return maxAutoOrPersonalLoanAmount !== null && maxAutoOrPersonalLoanAmount >= config.minLargeLoanAmount;
}

function parseDateOfBirth(rawValue) {
  if (!rawValue) return null;
  const value = String(rawValue).trim();
  if (!value) return null;

  const isoMatch = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoMatch) {
    const date = new Date(Date.UTC(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3])));
    return Number.isNaN(date.getTime()) ? null : date;
  }

  const slashMatch = value.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (slashMatch) {
    const date = new Date(Date.UTC(Number(slashMatch[3]), Number(slashMatch[2]) - 1, Number(slashMatch[1])));
    return Number.isNaN(date.getTime()) ? null : date;
  }

  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function computeAgeYears(rawDateOfBirth) {
  const dob = parseDateOfBirth(rawDateOfBirth);
  if (!dob) return null;

  const today = new Date();
  let age = today.getUTCFullYear() - dob.getUTCFullYear();
  const monthDiff = today.getUTCMonth() - dob.getUTCMonth();
  const dayDiff = today.getUTCDate() - dob.getUTCDate();
  if (monthDiff < 0 || (monthDiff === 0 && dayDiff < 0)) {
    age -= 1;
  }
  return age >= 0 ? age : null;
}

function evaluateOfferFromCreditReport(creditReport, config = DEFAULT_OFFER_RULE_CONFIG) {
  const score = toNumber(creditReport?.creditScore);
  const accountSummary = creditReport?.accountSummary || null;
  const age = computeAgeYears(creditReport?.dateOfBirth || creditReport?.dob);
  const noCurrentOverdue = computeNoCurrentOverdue(accountSummary);
  const goodRepaymentHistoryRecently = computeGoodRepaymentRecently(accountSummary);
  const hasLargeAutoOrPersonalLoan = computeHasLargeAutoOrPersonalLoan(creditReport, config);
  const hasHighScoreForTopTier = score !== null && score > config.minHighTierScore;

  if (age !== null && age > config.maxEligibleAge) {
    return {
      amount: 0,
      ruleCode: 'AGE_ABOVE_LIMIT',
      reason: 'Your age is above the limit',
      score,
      age,
      checks: {
        maxEligibleAge: config.maxEligibleAge
      }
    };
  }

  if (
    (hasLargeAutoOrPersonalLoan || hasHighScoreForTopTier) &&
    noCurrentOverdue &&
    goodRepaymentHistoryRecently
  ) {
    return {
      amount: config.highTierAmount,
      ruleCode: 'HIGH_TIER_50K',
      reason: 'Top-tier profile based on CRIF checks',
      score,
      age,
      checks: {
        hasLargeAutoOrPersonalLoan,
        hasHighScoreForTopTier,
        noCurrentOverdue,
        goodRepaymentHistoryRecently
      }
    };
  }

  if (score !== null && score >= config.minHighTierScore) {
    return {
      amount: config.score700TierAmount,
      ruleCode: 'SCORE_700_PLUS',
      reason: 'Score tier fallback for >= 700',
      score,
      age,
      checks: {
        hasLargeAutoOrPersonalLoan,
        hasHighScoreForTopTier,
        noCurrentOverdue,
        goodRepaymentHistoryRecently
      }
    };
  }

  if (score !== null && score >= config.minScore650) {
    return {
      amount: config.score650TierAmount,
      ruleCode: 'SCORE_650_699',
      reason: 'Score between 650 and 699',
      score,
      age,
      checks: {
        noCurrentOverdue,
        goodRepaymentHistoryRecently
      }
    };
  }

  if (score !== null && score >= config.minScore600) {
    return {
      amount: config.score600TierAmount,
      ruleCode: 'SCORE_600_649',
      reason: 'Score between 600 and 649',
      score,
      age,
      checks: {
        noCurrentOverdue,
        goodRepaymentHistoryRecently
      }
    };
  }

  if (score !== null && score < config.minScore510) {
    return {
      amount: config.lowScoreAmount,
      ruleCode: 'SCORE_BELOW_510',
      reason: 'Score below 510',
      score,
      age,
      checks: {
        noCurrentOverdue,
        goodRepaymentHistoryRecently
      }
    };
  }

  return {
    amount: config.defaultAmount,
    ruleCode: 'BASE_TIER_15K',
    reason: 'Score between 510 and 599 or score unavailable',
    score,
    age,
    checks: {
      noCurrentOverdue,
      goodRepaymentHistoryRecently
    }
  };
}

module.exports = {
  DEFAULT_OFFER_RULE_CONFIG,
  computeAgeYears,
  evaluateOfferFromCreditReport
};
