#!/usr/bin/env node
'use strict';

// Quick test: sends sanction letter email for a given loan
// Usage: node scripts/test-send-email.js <loanId> <recipientEmail>

const { loadEnv } = require('../loadEnv');
loadEnv();

const loanId = process.argv[2];
const recipientEmail = process.argv[3];

if (!loanId || !recipientEmail) {
    console.error('Usage: node scripts/test-send-email.js <loanId> <recipientEmail>');
    process.exit(1);
}

const crypto = require('crypto');
const http = require('http');

function base64UrlEncode(str) {
    return Buffer.from(str).toString('base64url');
}

function issueToken(secret, mobile) {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const payload = { mobile, iat: nowSeconds, exp: nowSeconds + 3600 };
    const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'UAT' }));
    const body = base64UrlEncode(JSON.stringify(payload));
    const signingInput = `${header}.${body}`;
    const sig = crypto.createHmac('sha256', secret).update(signingInput).digest('base64url');
    return `${signingInput}.${sig}`;
}

const secret = process.env.USER_ACCESS_TOKEN_SECRET;
if (!secret) { console.error('USER_ACCESS_TOKEN_SECRET not set'); process.exit(1); }

const token = issueToken(secret, '9999999999');
const port = Number(process.env.PORT || 5001);
const bodyStr = JSON.stringify({ loanId, recipientEmail });

const options = {
    hostname: 'localhost',
    port,
    path: '/api/loan-journey/send-sanction-email',
    method: 'POST',
    headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(bodyStr),
        'Authorization': `Bearer ${token}`
    }
};

const req = http.request(options, (res) => {
    let data = '';
    res.on('data', chunk => data += chunk);
    res.on('end', () => {
        console.log(`HTTP ${res.statusCode}`);
        try { console.log(JSON.stringify(JSON.parse(data), null, 2)); }
        catch (_) { console.log(data); }
        process.exit(res.statusCode === 200 ? 0 : 1);
    });
});

req.on('error', (e) => { console.error('Request error:', e.message); process.exit(1); });
req.write(bodyStr);
req.end();
