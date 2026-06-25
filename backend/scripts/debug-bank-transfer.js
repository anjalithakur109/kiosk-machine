require('dotenv').config({ path: __dirname + '/../.env' });
const { createBankTransferService } = require('../services/bankTransferService');
const crypto = require('crypto');
const https = require('https');
const http = require('http');

// Patch requestJson to log raw HTTP details
function rawRequest(requestUrl, options = {}, timeoutMs = 15000) {
  const url = new URL(requestUrl);
  const transport = url.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    const headers = { ...(options.headers || {}) };
    const bodyString = options.body
      ? (typeof options.body === 'string' ? options.body : options.body.toString())
      : '';

    if (bodyString && !headers['Content-Length']) {
      headers['Content-Length'] = Buffer.byteLength(bodyString);
    }

    console.log('\n--- RAW HTTP REQUEST ---');
    console.log('URL:', requestUrl);
    console.log('Method:', options.method || 'GET');
    console.log('Headers:', JSON.stringify(headers, null, 2));
    if (bodyString) {
      try {
        const parsed = JSON.parse(bodyString);
        console.log('Body (JSON):', JSON.stringify(parsed, null, 2));
      } catch {
        console.log('Body (raw):', bodyString.substring(0, 500));
      }
    }
    console.log('------------------------\n');

    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method: options.method || 'GET',
        headers,
        agent: options.agent,
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const rawText = Buffer.concat(chunks).toString('utf8');
          console.log('\n--- RAW HTTP RESPONSE ---');
          console.log('HTTP Status:', res.statusCode, res.statusMessage);
          console.log('Response Headers:', JSON.stringify(res.headers, null, 2));
          console.log('Response Body:', rawText);
          console.log('-------------------------\n');

          let payload = {};
          try { payload = JSON.parse(rawText); } catch { payload = { raw: rawText }; }
          res.ok = res.statusCode >= 200 && res.statusCode < 300;
          res.status = res.statusCode;
          resolve({ response: res, payload });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error(`Timeout after ${timeoutMs}ms`)));
    if (bodyString) req.write(bodyString);
    req.end();
  });
}

async function debugTransfer() {
  console.log('=== DEBUG BANK TRANSFER ===\n');

  const service = createBankTransferService({ env: process.env, logger: console });

  // Step 1: Show what fields are configured
  console.log('[CONFIG CHECK]');
  const envKeys = [
    'IDFC_API_BASE_URL', 'IDFC_TOKEN_URL', 'IDFC_FUND_TRANSFER_URL',
    'IDFC_CLIENT_ID', 'IDFC_KID', 'IDFC_AUD', 'IDFC_SCOPE', 'IDFC_SOURCE',
    'IDFC_DEBIT_ACCOUNT_NO', 'IDFC_AES_SECRET_HEX_KEY', 'IDFC_DEFAULT_TRANSFER_MODE',
    'IDFC_PAYMENT_REF', 'IDFC_RETAILER_CODE', 'IDFC_PASS_CODE', 'IDFC_BC_ID'
  ];
  for (const key of envKeys) {
    const val = process.env[key];
    if (!val) {
      console.log(`  ❌ ${key} = MISSING`);
    } else if (key.includes('KEY') || key.includes('SECRET')) {
      console.log(`  ✅ ${key} = [${val.length} chars, starts: ${val.slice(0, 6)}...]`);
    } else {
      console.log(`  ✅ ${key} = ${val}`);
    }
  }

  // Step 2: Show decrypted payload that will be sent
  console.log('\n[PLAINTEXT PAYLOAD TO ENCRYPT]');
  const timestamp = new Date().toISOString().replace(/[-T:.Z]/g, '').slice(0, 14);
  const samplePayload = {
    localTxnDtTime: timestamp,
    beneAccNo: '4458001500018048',
    beneName: 'ravi shekhar',
    beneIFSC: 'PUNB0445800',
    amount: '1.00',
    tranRefNo: 'IDFC-TEST-DEBUG-XXXX',
    paymentRef: process.env.IDFC_PAYMENT_REF || 'IMPSTransferP2A',
    senderName: process.env.IDFC_SENDER_NAME || 'Kiosk Disbursal',
    mobile: '8986566181',
    retailerCode: process.env.IDFC_RETAILER_CODE || '',
    passCode: process.env.IDFC_PASS_CODE || '',
    bcID: process.env.IDFC_BC_ID || '',
    debitAccountNo: process.env.IDFC_DEBIT_ACCOUNT_NO || '',
    transferMode: process.env.IDFC_DEFAULT_TRANSFER_MODE || 'IMPS',
    narration: 'Loan disbursal TEST-DEBUG'
  };
  console.log(JSON.stringify(samplePayload, null, 2));

  // Step 3: Encrypt and show encrypted result
  console.log('\n[ENCRYPTION TEST]');
  const encryptedData = service.encryptRequestPayload(samplePayload);
  console.log('Encrypted (first 50 chars):', encryptedData.slice(0, 50) + '...');
  console.log('Encrypted length:', encryptedData.length);

  // Step 4: Decrypt back to verify round-trip
  console.log('\n[DECRYPTION VERIFY]');
  try {
    const decrypted = service.decryptRequestPayload(encryptedData);
    const parsed = JSON.parse(decrypted);
    console.log('Round-trip OK:', JSON.stringify(parsed, null, 2));
  } catch (err) {
    console.error('Round-trip FAILED:', err.message);
  }

  // Step 5: Get token
  console.log('\n[TOKEN EXCHANGE]');
  let token;
  try {
    token = await service.exchangeBearerToken();
    console.log('Token OK, starts with:', token.slice(0, 15) + '...');
  } catch (err) {
    console.error('Token FAILED:', err.message);
    return;
  }

  // Step 6: Make raw HTTP call to transfer API with full logging
  console.log('\n[FUND TRANSFER - RAW CALL]');
  const transferUrl = process.env.IDFC_FUND_TRANSFER_URL ||
    (process.env.IDFC_API_BASE_URL && process.env.IDFC_FUND_TRANSFER_PATH
      ? process.env.IDFC_API_BASE_URL.replace(/\/$/, '') + '/' + process.env.IDFC_FUND_TRANSFER_PATH.replace(/^\//, '')
      : null);

  if (!transferUrl) {
    console.error('Cannot resolve transfer URL');
    return;
  }

  const correlationId = crypto.randomUUID();
  const requestBody = {
    requestId: `req_${Date.now()}_${correlationId.slice(0, 8)}`,
    encryptedData: service.encryptRequestPayload(samplePayload)
  };

  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    correlationId
  };
  if (process.env.IDFC_SOURCE) headers.source = process.env.IDFC_SOURCE;

  try {
    await rawRequest(transferUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody)
    });
  } catch (err) {
    console.error('HTTP call failed:', err.message);
  }
}

debugTransfer().catch(console.error);
