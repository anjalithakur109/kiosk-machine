/**
 * Discovery script for ICICI Composite Pay / CIB (NEFT & RTGS) — NOT the IMPS P2A
 * provider in services/bankTransfer/iciciProvider.js, which is a different ICICI
 * product with its own spec and its own ICICI_SPEC_VERIFIED guard.
 *
 * No technical wire-format spec was available for Composite Pay when this was written
 * (only onboarding paperwork). Field names below are a best-effort guess, reusing the
 * PassCode/BCID vocabulary from ICICI's IMPS P2A spec since Composite Pay is the same
 * bank's Business Correspondent API family. Treat the first live call as a discovery
 * test, not a confirmed integration — read whatever error comes back and adjust.
 *
 * Also note: registration is PENDING SELF-APPROVAL on the CIB portal (Dashboard ->
 * Connected Banking -> Connected Banking Approvals) per the notes in backend/.env.
 * Calls may fail for that reason alone, independent of payload correctness.
 *
 * Usage:
 *   node scripts/test-icici-composite-transfer.js                (dry run, default)
 *   node scripts/test-icici-composite-transfer.js --live          (sends the real request)
 *   node scripts/test-icici-composite-transfer.js --status=<TranRefNo>
 *
 * Mode is IMPS, not NEFT/RTGS: per Ravi (2026-07-27), IMPS does not require the pending
 * CIB-portal self-approval step (Dashboard -> Connected Banking -> Connected Banking
 * Approvals), which NEFT/RTGS does. Using IMPS sidesteps that blocker.
 */

require('dotenv').config({ path: __dirname + '/../.env' });
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { requestJson } = require('../services/bankTransfer/shared');

const args = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const [key, value] = arg.replace(/^--/, '').split('=');
    return [key, value ?? true];
  })
);

const BENEFICIARY_ACCOUNT_NUMBER = '4458001500018048';
const DEFAULT_BENEFICIARY_IFSC = 'PUNB0445800';
const BENEFICIARY_NAME = 'ravi shekhar';
const MOBILE_NUMBER = '8986566181';
const AMOUNT = 1; // hard test cap — this script refuses anything else, see assertSafeAmount()

function resolvePath(p) {
  return path.isAbsolute(p) ? p : path.join(__dirname, '..', '..', p);
}

function loadFile(envVar) {
  const value = process.env[envVar];
  if (!value) return null;
  const resolved = resolvePath(value);
  if (!fs.existsSync(resolved)) {
    console.warn(`⚠️  ${envVar}=${value} does not exist at ${resolved}`);
    return null;
  }
  return fs.readFileSync(resolved, 'utf8');
}

function maskSecret(value) {
  if (!value) return null;
  return `[${value.length} chars, starts: ${value.slice(0, 4)}...]`;
}

function istTransactionDate() {
  const now = new Date(Date.now() + 330 * 60000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
}

function assertSafeAmount(amount) {
  if (amount !== 1) {
    throw new Error(`This discovery script only permits a ₹1 test transfer. Refusing amount=${amount}.`);
  }
}

function buildCompositePaymentRequest({ beneficiaryAccountNumber, beneficiaryIFSC }) {
  const tranRefNo = `ICICOMP${Date.now()}`.slice(0, 50);
  return {
    BeneAccNo: beneficiaryAccountNumber,
    BeneIFSC: beneficiaryIFSC,
    Amount: String(AMOUNT),
    Mode: 'IMPS', // IMPS chosen to avoid the pending NEFT/RTGS CIB self-approval step
    TranRefNo: tranRefNo,
    PaymentRef: 'ICICompositeTest',
    SenderName: 'Kiosk Disbursal',
    Mobile: MOBILE_NUMBER,
    BeneficiaryName: BENEFICIARY_NAME,
    PassCode: process.env.ICICI_COMPOSITE_PASS_CODE,
    BCID: process.env.ICICI_COMPOSITE_BCID,
    TransactionDate: istTransactionDate()
  };
}

function buildMtlsAgent(requestUrl) {
  const certPem = loadFile('ICICI_COMPOSITE_MTLS_CERT_PATH');
  const keyPem = loadFile('ICICI_COMPOSITE_MTLS_KEY_PATH');
  if (!certPem || !keyPem) return undefined;
  if (new URL(requestUrl).protocol !== 'https:') return undefined;
  return new https.Agent({ cert: certPem, key: keyPem, rejectUnauthorized: true });
}

async function runStatusCheck(transRefNo) {
  const url = process.env.ICICI_COMPOSITE_STATUS_URL;
  if (!url) throw new Error('ICICI_COMPOSITE_STATUS_URL is not set');

  const body = JSON.stringify({
    TranRefNo: transRefNo,
    PassCode: process.env.ICICI_COMPOSITE_PASS_CODE,
    BCID: process.env.ICICI_COMPOSITE_BCID
  });

  console.log('\n[STATUS CHECK]', url);
  console.log('Body:', body);

  const { response, payload } = await requestJson(
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: '*/*',
        apikey: process.env.ICICI_COMPOSITE_API_KEY,
        cibApikey: process.env.ICICI_CIB_API_KEY
      },
      agent: buildMtlsAgent(url),
      body
    },
    15000
  );

  console.log('HTTP status:', response.status);
  console.log('Response:', JSON.stringify(payload, null, 2));
}

async function main() {
  console.log('=== ICICI Composite Pay — discovery test (UNVERIFIED field mapping) ===\n');

  if (args.status) {
    await runStatusCheck(args.status);
    return;
  }

  const beneficiaryIFSC = String(args.ifsc || DEFAULT_BENEFICIARY_IFSC).trim().toUpperCase();
  if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(beneficiaryIFSC)) {
    console.error('❌ Pass a valid beneficiary IFSC: --ifsc=XXXX0XXXXXX');
    process.exit(1);
  }

  assertSafeAmount(AMOUNT);

  console.log('[CONFIG CHECK]');
  const checks = {
    ICICI_COMPOSITE_PAYMENT_URL: process.env.ICICI_COMPOSITE_PAYMENT_URL,
    ICICI_COMPOSITE_STATUS_URL: process.env.ICICI_COMPOSITE_STATUS_URL,
    ICICI_CIB_NEFT_STATUS_URL: process.env.ICICI_CIB_NEFT_STATUS_URL,
    ICICI_COMPOSITE_BCID: process.env.ICICI_COMPOSITE_BCID,
    ICICI_COMPOSITE_PASS_CODE: maskSecret(process.env.ICICI_COMPOSITE_PASS_CODE),
    ICICI_COMPOSITE_API_KEY: maskSecret(process.env.ICICI_COMPOSITE_API_KEY),
    ICICI_CIB_API_KEY: maskSecret(process.env.ICICI_CIB_API_KEY)
  };
  for (const [key, value] of Object.entries(checks)) {
    console.log(`  ${value ? '✅' : '❌'} ${key} = ${value ?? 'MISSING'}`);
  }

  const url = process.env.ICICI_COMPOSITE_PAYMENT_URL;
  if (!url) {
    console.error('\n❌ ICICI_COMPOSITE_PAYMENT_URL is not set');
    process.exit(1);
  }

  const requestBody = buildCompositePaymentRequest({
    beneficiaryAccountNumber: BENEFICIARY_ACCOUNT_NUMBER,
    beneficiaryIFSC
  });

  const agent = buildMtlsAgent(url);
  console.log(`\n[mTLS] ${agent ? 'client cert loaded (may still be rejected — see README note on EKU)' : 'no client cert configured, plain HTTPS'}`);

  console.log('\n[REQUEST PAYLOAD — UNVERIFIED FIELD NAMES]');
  console.log(JSON.stringify(requestBody, null, 2));

  if (!args.live) {
    console.log('\n🛑 DRY RUN — request was NOT sent. Re-run with --live to actually call ICICI.');
    return;
  }

  console.log('\n⚠️  LIVE MODE — sending real ₹1 request to production ICICI Composite Pay endpoint now...');

  const { response, payload } = await requestJson(
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: '*/*',
        apikey: process.env.ICICI_COMPOSITE_API_KEY,
        cibApikey: process.env.ICICI_CIB_API_KEY
      },
      agent,
      body: JSON.stringify(requestBody)
    },
    15000
  );

  console.log('\n[RESPONSE]');
  console.log('HTTP status:', response.status);
  console.log('Body:', JSON.stringify(payload, null, 2));
  console.log('\nTranRefNo for status follow-up:', requestBody.TranRefNo);
}

main().catch((error) => {
  console.error('\n❌ Failed:', error.message);
  if (error.code) console.error('Code:', error.code);
  process.exit(1);
});
