/**
 * Captures the exact raw HTTP request the ICICI SDK would send for our IMPS payment call —
 * real headers, real encrypted envelope — WITHOUT sending it over the network.
 *
 * How: axios applies all request interceptors (including the SDK's AES/RSA encryption) and
 * request serialization BEFORE calling the transport adapter. We swap in a fake adapter that
 * captures the fully-built config and throws instead of opening a socket, so nothing ever
 * leaves this machine.
 *
 * Usage: node scripts/debug-icici-sdk-request.js
 */

require('dotenv').config({ path: __dirname + '/../.env' });
const path = require('path');
const axios = require('axios');

let captured = null;
axios.defaults.adapter = async (config) => {
  captured = config;
  throw Object.assign(new Error('BLOCKED_BEFORE_SEND (intentional, no request was sent)'), { config });
};

const { SdkClient } = require(path.join(__dirname, '../vendor/icici-sdk/http-core/dist/index.cjs'));

function istTimestamp() {
  const now = new Date(Date.now() + 330 * 60000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
}

const payload = {
  localTxnDtTime: istTimestamp(),
  beneAccNo: '4458001500018048',
  beneIFSC: 'PUNB0445800',
  amount: '1',
  tranRefNo: `ICISDK${Date.now()}`.slice(0, 50),
  paymentRef: 'ICICompositeSDKTest',
  senderName: 'Kiosk Disbursal',
  mobile: '8986566181',
  retailerCode: '<AWAITING_FROM_ICICI>',
  passCode: process.env.ICICI_COMPOSITE_PASS_CODE,
  bcID: process.env.ICICI_COMPOSITE_BCID,
  aggrId: process.env.ICICI_COMPOSITE_AGGR_ID,
  crpId: process.env.ICICI_COMPOSITE_CORP_ID,
  crpUsr: process.env.ICICI_COMPOSITE_USER_ID
};

async function main() {
  try {
    await SdkClient.execute('2006', 'composite', payload);
    console.log('Unexpected: request was not blocked.');
  } catch (error) {
    if (!captured) {
      console.error('Failed before reaching the network layer:', error.message);
      return;
    }

    console.log('=== CAPTURED REQUEST (never sent) ===\n');
    console.log('Method:', (captured.method || 'post').toUpperCase());
    console.log('URL:', (captured.baseURL || '') + captured.url);
    console.log('\nHeaders:');
    console.log(JSON.stringify(captured.headers, null, 2));
    console.log('\nBody:');
    console.log(typeof captured.data === 'string' ? captured.data : JSON.stringify(captured.data, null, 2));

    const bodyStr = typeof captured.data === 'string' ? captured.data : JSON.stringify(captured.data);
    const headers = captured.headers || {};
    const headerFlags = Object.entries(headers)
      .filter(([k]) => !/^(common|get|post|put|patch|delete|head)$/i.test(k))
      .map(([k, v]) => `  -H '${k}: ${v}'`)
      .join(' \\\n');

    console.log('\n=== CURL ===\n');
    console.log(
      `curl -X POST '${(captured.baseURL || '') + captured.url}' \\\n${headerFlags} \\\n  -d '${bodyStr}'`
    );
  }
}

main();
