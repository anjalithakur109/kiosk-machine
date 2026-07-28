/**
 * ICICI Composite Pay — IMPS test transfer using ICICI's OFFICIAL Node SDK (vendored into
 * backend/vendor/icici-sdk/, delivered as node-composite-sv-build/composite_node_sdk_uat.zip).
 *
 * Supersedes scripts/test-icici-composite-transfer.js, which hand-rolled plain-JSON requests
 * and got HTTP 401 — the real SDK reveals requests must be an AES+RSA encrypted envelope
 * with a signed X-ID-Fingerprint header (see SdkClient.execute in vendor/icici-sdk/http-core),
 * not plain JSON with apikey headers. Field names below (beneAccNo, tranRefNo, etc.) come
 * straight from the SDK's IMPSPaymentRequestDto — confirmed by reading the bundle, not guessed.
 *
 * Still unconfirmed / needs a real bank response to verify:
 *   - retailerCode value (no default — must be passed explicitly, see --retailerCode)
 *   - whether ICICI holds the public key matching COMPOSITE_PRIVATE_PEM_PATH (needed only to
 *     decrypt a genuine 200 response — a 401 won't touch this since it isn't encrypted)
 *   - exact format expected for localTxnDtTime (SDK only enforces "non-empty string")
 *
 * Usage:
 *   node scripts/test-icici-sdk-transfer.js --retailerCode=XXXX                (dry run, default)
 *   node scripts/test-icici-sdk-transfer.js --retailerCode=XXXX --live         (sends the real ₹1 request)
 *   node scripts/test-icici-sdk-transfer.js --status=<TranRefNo>               (status check)
 */

require('dotenv').config({ path: __dirname + '/../.env' });
const path = require('path');
const https = require('https');
const axios = require('axios');

// --- Patch: the vendored SDK's Crypto.encrypt() hardcodes oaepHashingAlgorithm to "" ---
// The Composite API doc says this field must be "NONE" (RSA/PKCS1, which is what the SDK
// actually uses) or "SHA1" (OAEP) -- "" isn't a documented value. Got HTTP 400 / response
// 8016 "Decryption failed" from ICICI with the SDK's unpatched envelope (auth passed, only
// decryption failed), so this mismatch is a strong suspect. We can't cleanly post-process
// the SDK's own axios instance (its encryption runs in a request interceptor we have no
// handle on), so instead we replace the terminal adapter -- interceptors have already run
// and config.data is the final encrypted JSON string by the time an adapter sees it -- patch
// the one field and perform the real HTTPS call ourselves.
axios.defaults.adapter = (config) =>
  new Promise((resolve, reject) => {
    let body = config.data;
    try {
      const parsed = JSON.parse(body);
      if (parsed && parsed.oaepHashingAlgorithm === '') parsed.oaepHashingAlgorithm = 'NONE';
      body = JSON.stringify(parsed);
    } catch (_error) {
      // not JSON (or not our envelope) -- send as-is
    }

    const url = new URL(config.baseURL ? config.baseURL + config.url : config.url);
    const bodyBuffer = Buffer.from(body, 'utf8');
    const headers = { ...(config.headers && config.headers.toJSON ? config.headers.toJSON() : config.headers) };
    headers['Content-Length'] = bodyBuffer.length;

    const request = https.request(
      { method: (config.method || 'post').toUpperCase(), hostname: url.hostname, path: url.pathname + url.search, headers },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let data;
          try {
            data = JSON.parse(raw);
          } catch (_error) {
            data = raw;
          }
          const result = { data, status: response.statusCode, statusText: response.statusMessage, headers: response.headers, config, request };
          const isOk = config.validateStatus ? config.validateStatus(result.status) : (result.status >= 200 && result.status < 300);
          if (isOk) {
            resolve(result);
          } else {
            reject(Object.assign(new Error(`Request failed with status code ${result.status}`), { response: result, config }));
          }
        });
      }
    );
    request.on('error', reject);
    request.write(bodyBuffer);
    request.end();
  });

const { SdkClient } = require(path.join(__dirname, '../vendor/icici-sdk/http-core/dist/index.cjs'));

const args = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const [key, value] = arg.replace(/^--/, '').split('=');
    return [key, value ?? true];
  })
);

const BENEFICIARY_ACCOUNT_NUMBER = '4458001500018048';
const BENEFICIARY_IFSC = 'PUNB0445800';
const SENDER_NAME = 'Kiosk Disbursal';
const MOBILE_NUMBER = '8986566181';
const AMOUNT = '1'; // hard test cap — this script refuses anything else, see assertSafeAmount()

function istTimestamp() {
  const now = new Date(Date.now() + 330 * 60000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
}

function istDate() {
  const now = new Date(Date.now() + 330 * 60000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
}

function assertSafeAmount(amount) {
  if (amount !== '1') {
    throw new Error(`This discovery script only permits a ₹1 test transfer. Refusing amount=${amount}.`);
  }
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required env var: ${name}`);
  return value;
}

function buildImpsPaymentPayload({ retailerCode, tranRefNo }) {
  return {
    localTxnDtTime: istTimestamp(),
    beneAccNo: BENEFICIARY_ACCOUNT_NUMBER,
    beneIFSC: BENEFICIARY_IFSC,
    amount: AMOUNT,
    tranRefNo,
    paymentRef: 'ICICompositeSDKTest',
    senderName: SENDER_NAME,
    mobile: MOBILE_NUMBER,
    retailerCode,
    passCode: requireEnv('ICICI_COMPOSITE_PASS_CODE'),
    bcID: requireEnv('ICICI_COMPOSITE_BCID'),
    aggrId: requireEnv('ICICI_COMPOSITE_AGGR_ID'),
    crpId: requireEnv('ICICI_COMPOSITE_CORP_ID'),
    crpUsr: requireEnv('ICICI_COMPOSITE_USER_ID')
  };
}

async function runStatusCheck(transRefNo) {
  const payload = {
    transRefNo,
    date: istDate(),
    recon360: 'N',
    passCode: requireEnv('ICICI_COMPOSITE_PASS_CODE'),
    bcID: requireEnv('ICICI_COMPOSITE_BCID')
  };
  console.log('\n[STATUS CHECK PAYLOAD]');
  console.log(JSON.stringify(payload, null, 2));

  const response = await SdkClient.execute('2008', 'composite', payload);
  console.log('\n[STATUS RESPONSE]');
  console.log(JSON.stringify(response, null, 2));
}

async function main() {
  console.log('=== ICICI Composite Pay (IMPS) — official SDK test ===\n');

  if (args.status) {
    await runStatusCheck(String(args.status));
    return;
  }

  const retailerCode = String(args.retailerCode || '').trim();
  if (!retailerCode) {
    console.error('❌ Pass --retailerCode=<value> — no default available, must come from ICICI.');
    process.exit(1);
  }

  assertSafeAmount(AMOUNT);

  const tranRefNo = `ICISDK${Date.now()}`.slice(0, 50);
  const payload = buildImpsPaymentPayload({ retailerCode, tranRefNo });

  console.log('[PLAINTEXT PAYLOAD — will be AES/RSA-encrypted by the SDK before sending]');
  console.log(JSON.stringify(payload, null, 2));
  console.log('\n[ENV CHECK]');
  console.log('  ENV_TYPE:', process.env.ENV_TYPE || '(unset — defaults to production host)');
  console.log('  COMPOSITE_API_KEY:', process.env.COMPOSITE_API_KEY ? `[${process.env.COMPOSITE_API_KEY.length} chars]` : 'MISSING');
  console.log('  COMPOSITE_PRIVATE_PEM_PATH:', process.env.COMPOSITE_PRIVATE_PEM_PATH || '(unset — decrypting a real 200 response will fail)');

  if (!args.live) {
    console.log('\n🛑 DRY RUN — SdkClient.execute was NOT called. Re-run with --live to actually call ICICI.');
    return;
  }

  console.log('\n⚠️  LIVE MODE — sending real ₹1 IMPS request via ICICI Composite Pay SDK...');

  try {
    const response = await SdkClient.execute('2006', 'composite', payload);
    console.log('\n[RESPONSE]');
    console.log(JSON.stringify(response, null, 2));
    console.log('\nTranRefNo for status follow-up:', tranRefNo);
  } catch (error) {
    console.error('\n❌ SdkClient.execute failed:', error.message);
    if (error.response) {
      console.error('HTTP status:', error.response.status);
      console.error('Body:', JSON.stringify(error.response.data, null, 2));
    }
    console.error('\nTranRefNo (for reference, may not have reached the bank):', tranRefNo);
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('\n❌ Failed:', error.message);
    process.exit(1);
  });
