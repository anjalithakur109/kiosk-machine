const crypto = require('crypto');
const { loadEnv } = require('../loadEnv');

loadEnv();

function parseArgs(argv) {
    const options = {};
    for (let index = 0; index < argv.length; index += 1) {
        const token = argv[index];
        if (!token.startsWith('--')) continue;
        const key = token.slice(2);
        const value = argv[index + 1] && !argv[index + 1].startsWith('--') ? argv[index + 1] : 'true';
        options[key] = value;
        if (value !== 'true') index += 1;
    }
    return options;
}

function createSignature(rawBody, secret) {
    return crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const webhookUrl = String(
        args.url ||
        process.env.MONEYONE_WEBHOOK_TEST_URL ||
        'https://uat.finncube.com/api/moneyone/account-aggregators'
    ).trim();
    const webhookSecret = String(args.secret || process.env.MONEYONE_WEBHOOK_SECRET || '').trim();
    const accountNumber = String(args.account || args.accountNumber || '').replace(/\D/g, '');
    const ifscCode = String(args.ifsc || args.ifscCode || '').trim().toUpperCase();
    const mobile = String(args.mobile || '9999999999').trim();
    const email = String(args.email || 'test@finncube.com').trim().toLowerCase();

    if (!accountNumber) {
        throw new Error('Missing required --account argument');
    }
    if (!ifscCode) {
        throw new Error('Missing required --ifsc argument');
    }
    if (!webhookSecret) {
        throw new Error('Missing MONEYONE_WEBHOOK_SECRET or --secret');
    }

    const payload = {
        timestamp: new Date().toISOString(),
        consentHandle: `TEST-CH-${Date.now()}`,
        consentId: `TEST-CI-${Date.now()}`,
        eventType: 'FI_FETCH_READY',
        eventStatus: 'SUCCESS',
        sessionId: `TEST-S-${Date.now()}`,
        accountId: accountNumber.slice(-6),
        fetchType: 'PERIODIC',
        vua: `${mobile}@moneyone`,
        mobile,
        email,
        testData: {
            accountNumber,
            ifscCode,
            source: 'manual-script'
        }
    };

    const rawBody = JSON.stringify(payload);
    const signature = createSignature(rawBody, webhookSecret);

    const response = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-webhook-signature': signature
        },
        body: rawBody
    });

    const responseText = await response.text();
    console.log(JSON.stringify({
        webhookUrl,
        status: response.status,
        ok: response.ok,
        payload,
        response: responseText
    }, null, 2));

    if (!response.ok) {
        process.exitCode = 1;
    }
}

main().catch((error) => {
    console.error(error.message || error);
    process.exit(1);
});
