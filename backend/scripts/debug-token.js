require('dotenv').config({ path: __dirname + '/../.env' });
const crypto = require('crypto');
const https = require('https');

function base64UrlEncode(input) {
  return Buffer.from(input).toString('base64').replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
}

function normalizePem(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  return text.includes('\\n') ? text.replace(/\\n/g, '\n') : text;
}

const env = process.env;
const privateKey = normalizePem(env.IDFC_JWT_PRIVATE_KEY_PEM);
const clientId   = env.IDFC_CLIENT_ID;
const kid        = env.IDFC_KID;
const aud        = env.IDFC_AUD;
const scope      = env.IDFC_SCOPE;
const tokenUrl   = env.IDFC_TOKEN_URL;
const chaining   = env.IDFC_CHAINING_TOKEN;

console.log('\n=== CONFIG ===');
console.log('tokenUrl  :', tokenUrl);
console.log('clientId  :', clientId);
console.log('kid       :', kid);
console.log('aud       :', aud);
console.log('scope     :', scope);
console.log('chaining  :', chaining || '(empty)');
console.log('privateKey:', privateKey ? `OK (${privateKey.length} chars)` : 'MISSING');

const nowEpoch = Math.floor(Date.now() / 1000);
const jwtPayload = { jti: crypto.randomUUID(), sub: clientId, iss: clientId, aud, iat: nowEpoch, exp: nowEpoch + 300 };
const jwtHeader  = { typ: 'JWT', alg: 'RS256', kid };

const signingInput = `${base64UrlEncode(JSON.stringify(jwtHeader))}.${base64UrlEncode(JSON.stringify(jwtPayload))}`;
const signer = crypto.createSign('RSA-SHA256');
signer.update(signingInput);
signer.end();
const signature = signer.sign(privateKey);
const assertion = `${signingInput}.${base64UrlEncode(signature)}`;

console.log('\n=== JWT CLAIMS ===');
console.log(JSON.stringify(jwtPayload, null, 2));

const isV2 = tokenUrl.includes('session-management');
let bodyStr, contentType;

if (isV2) {
  const jsonBody = {
    grant_type: 'client_credentials',
    scope,
    client_id: clientId,
    client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    client_assertion: assertion
  };
  bodyStr = JSON.stringify(jsonBody);
  contentType = 'application/json';
} else {
  const params = new URLSearchParams();
  params.set('grant_type', 'client_credentials');
  params.set('scope', scope);
  params.set('client_id', clientId);
  params.set('client_assertion_type', 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
  params.set('client_assertion', assertion);
  bodyStr = params.toString();
  contentType = 'application/x-www-form-urlencoded';
}

const headers = {
  'Accept': 'application/json',
  'Content-Type': contentType,
  'Content-Length': Buffer.byteLength(bodyStr)
};
if (chaining) headers['X-TOKEN-CHAIN-KEY'] = chaining;

console.log('\n=== REQUEST ===');
console.log('POST', tokenUrl);
console.log('Content-Type:', contentType);
console.log('Headers:', JSON.stringify(headers, null, 2));
console.log('Body (truncated client_assertion):');
try {
  const parsed = JSON.parse(bodyStr);
  parsed.client_assertion = parsed.client_assertion.substring(0, 40) + '...';
  console.log(JSON.stringify(parsed, null, 2));
} catch {
  console.log(bodyStr.substring(0, 300));
}

const url = new URL(tokenUrl);
const req = https.request({
  hostname: url.hostname,
  port: url.port || 443,
  path: url.pathname,
  method: 'POST',
  headers
}, (res) => {
  const chunks = [];
  res.on('data', c => chunks.push(c));
  res.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    console.log('\n=== RESPONSE ===');
    console.log('Status:', res.statusCode, res.statusMessage);
    console.log('Body:', raw);
  });
});

req.on('error', err => console.error('Request error:', err.message));
req.write(bodyStr);
req.end();
