#!/usr/bin/env node
/**
 * Transactional Inquiry for one ICICI Composite IMPS transfer.
 *
 * When the bank answers a disbursal with an ambiguous error (e.g. HTTP 501 "Internal exception.
 * Please do status check after sometime"), the money may or may not have left the account.
 * Retrying Confirm Disbursal makes a NEW tranRefNo, so a blind retry can pay twice. Run this first.
 *
 * Usage (on the server, from kiosk-frontend/backend):
 *   node scripts/icici-transfer-status.js <transferReference>
 *
 * The transferReference is the tranRefNo printed by the disbursal attempt:
 *   grep "initiating ICICI Composite" ~/.pm2/logs/kiosk-backend-out-0.log | tail -3
 *
 * Read-only: it only calls the bank's status API (service 2008) and prints the mapped result.
 */
require('dotenv').config({ path: __dirname + '/../.env', quiet: true });
const { createBankTransferService } = require('../services/bankTransferService');

const transferReference = String(process.argv[2] || '').trim();
if (!transferReference) {
  console.error('Usage: node scripts/icici-transfer-status.js <transferReference>');
  process.exit(1);
}

// The vendor SDK console.logs its request DTO, including passCode and bcID. Keep that out of the
// terminal (and out of anything pasted into a chat); only this script's own summary is printed.
const quiet = { info() {}, warn() {}, error: console.error };
const originalLog = console.log;
console.log = () => {};

(async () => {
  const service = createBankTransferService({ env: process.env, logger: quiet });
  const result = await service.fetchTransferStatus({ transferReference });
  console.log = originalLog;
  const mapped = result?.mappedStatus || {};
  console.log(JSON.stringify({
    transferReference,
    status: mapped.status || null,
    providerStatusCode: mapped.providerStatusCode || null,
    providerStatusMessage: mapped.providerStatusMessage || null,
    bankRRN: mapped.providerReference || null,
    rawResponse: result?.responsePayload || null
  }, null, 2));
  const verdict = String(mapped.status || '').toUpperCase();
  if (verdict === 'SUCCESS') {
    console.log('\nVERDICT: money was sent. Do NOT retry Confirm Disbursal; mark the loan disbursed with this RRN.');
  } else if (verdict === 'FAILED') {
    console.log('\nVERDICT: the bank did not pay this reference. Confirm Disbursal can be retried.');
  } else {
    console.log('\nVERDICT: still ambiguous. Wait and run this again, or check the ICICI portal before retrying.');
  }
  process.exit(0);
})().catch((error) => {
  console.log = originalLog;
  console.error('Inquiry failed:', error.message);
  if (error.response?.data) console.error('Bank response:', JSON.stringify(error.response.data));
  process.exit(2);
});
