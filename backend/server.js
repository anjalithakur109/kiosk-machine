const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const db = require('./db');
const multer = require('multer');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const nodemailer = require('nodemailer');
const HTMLtoDOCX = require('html-to-docx');
const { loadEnv } = require('./loadEnv');
const { DEFAULT_OFFER_RULE_CONFIG, evaluateOfferFromCreditReport } = require('./businessRules/offerRuleEngine');

// Load env for local development. Vercel injects env vars at runtime.
loadEnv();

const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const PRE_APPROVED_LOAN_AMOUNT = 50000;
const PROCESSING_FEE_RATE = 0.10;
const GST_ON_FEE_RATE = 0.18;

function toProviderBoolean(value) {
    return Boolean(value);
}

function toProviderBooleanString(value) {
    return value ? 'true' : 'false';
}

function extractProviderErrorMessage(payload, fallbackMessage) {
    const queue = [payload];
    const visited = new Set();

    while (queue.length) {
        const current = queue.shift();
        if (!current || typeof current !== 'object' || visited.has(current)) continue;
        visited.add(current);

        if (typeof current.message === 'string' && current.message.trim()) return current.message.trim();
        if (typeof current.Message === 'string' && current.Message.trim()) return current.Message.trim();
        if (typeof current.error === 'string' && current.error.trim()) return current.error.trim();
        if (typeof current.reason === 'string' && current.reason.trim()) return current.reason.trim();
        if (typeof current.code === 'string' && current.code.trim()) return current.code.trim();
        if (typeof current.Code === 'string' && current.Code.trim()) return current.Code.trim();
        if (typeof current.__type === 'string' && current.__type.trim()) return current.__type.trim();

        if (current.message && typeof current.message === 'object') queue.push(current.message);
        if (current.Message && typeof current.Message === 'object') queue.push(current.Message);
        if (current.error && typeof current.error === 'object') queue.push(current.error);
        if (current.reason && typeof current.reason === 'object') queue.push(current.reason);
        if (current.result && typeof current.result === 'object') queue.push(current.result);
    }

    return fallbackMessage;
}

function findNestedFirstValue(payload, matcher, visited = new Set()) {
    if (payload == null) return null;
    if (typeof payload !== 'object') return null;
    if (visited.has(payload)) return null;
    visited.add(payload);

    if (Array.isArray(payload)) {
        for (const item of payload) {
            const nested = findNestedFirstValue(item, matcher, visited);
            if (nested != null) return nested;
        }
        return null;
    }

    for (const [key, value] of Object.entries(payload)) {
        if (matcher(key, value, payload)) {
            return value;
        }
    }

    for (const value of Object.values(payload)) {
        const nested = findNestedFirstValue(value, matcher, visited);
        if (nested != null) return nested;
    }

    return null;
}

function collectNestedMatches(payload, matcher, visited = new Set(), matches = []) {
    if (payload == null || typeof payload !== 'object') return matches;
    if (visited.has(payload)) return matches;
    visited.add(payload);

    if (Array.isArray(payload)) {
        if (payload.some((item) => matcher(item))) {
            matches.push(payload);
        }
        payload.forEach((item) => collectNestedMatches(item, matcher, visited, matches));
        return matches;
    }

    Object.values(payload).forEach((value) => collectNestedMatches(value, matcher, visited, matches));
    return matches;
}

function decodeJwtExpiryEpoch(token) {
    const raw = String(token || '').trim();
    if (!raw || !raw.includes('.')) return 0;
    try {
        const payload = raw.split('.')[1];
        const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
        const decoded = JSON.parse(Buffer.from(normalized, 'base64').toString('utf8'));
        return Number(decoded?.exp || 0);
    } catch (_error) {
        return 0;
    }
}

function buildMoneyoneUrl(endpointPath) {
    if (!MONEYONE_BASE_URL) {
        throw new Error('Legacy AA provider base URL is not configured');
    }
    return new URL(endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`, MONEYONE_BASE_URL).toString();
}

function getMoneyoneHeaders() {
    if (!MONEYONE_CLIENT_ID || !MONEYONE_CLIENT_SECRET || !MONEYONE_ORGANISATION_ID || !MONEYONE_APP_IDENTIFIER) {
        throw new Error('Legacy AA provider credentials are not configured');
    }

    return {
        'Content-Type': 'application/json',
        client_id: MONEYONE_CLIENT_ID,
        client_secret: MONEYONE_CLIENT_SECRET,
        organisationId: MONEYONE_ORGANISATION_ID,
        appIdentifier: MONEYONE_APP_IDENTIFIER
    };
}

async function parseJsonOrText(response) {
    const rawText = await response.text();
    try {
        return rawText ? JSON.parse(rawText) : {};
    } catch (_error) {
        return { raw: rawText };
    }
}

async function callMoneyoneApi({ endpointPath, method = 'POST', body, headers = {} } = {}) {
    const response = await fetch(buildMoneyoneUrl(endpointPath), {
        method,
        headers: {
            ...getMoneyoneHeaders(),
            ...headers
        },
        body: body == null ? undefined : JSON.stringify(body)
    });

    const payload = await parseJsonOrText(response);
    if (!response.ok) {
        const message = extractProviderErrorMessage(payload, `Legacy AA provider request failed with status ${response.status}`);
        const error = new Error(message);
        error.statusCode = response.status;
        error.payload = payload;
        throw error;
    }

    return payload;
}

function buildFinduitUrl(endpointPath) {
    if (!FINDUIT_BASE_URL) {
        throw new Error('Finduit base URL is not configured');
    }
    return new URL(endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`, FINDUIT_BASE_URL).toString();
}

async function callFinduitApi({ endpointPath, method = 'POST', body, token = '', headers = {} } = {}) {
    const response = await fetch(buildFinduitUrl(endpointPath), {
        method,
        headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...headers
        },
        body: body == null ? undefined : JSON.stringify(body)
    });

    const payload = await parseJsonOrText(response);
    if (!response.ok) {
        const message = extractProviderErrorMessage(payload, `Finduit request failed with status ${response.status}`);
        const error = new Error(message);
        error.statusCode = response.status;
        error.payload = payload;
        throw error;
    }

    return payload;
}

function buildHubbleUrl(endpointPath) {
    if (!HUBBLE_BASE_URL) {
        throw new Error('Hubble base URL is not configured');
    }
    return new URL(endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`, HUBBLE_BASE_URL).toString();
}

function createRequestTrackingId(prefix = 'req') {
    return `${prefix}_${Date.now()}_${crypto.randomUUID()}`;
}

function getHubbleWebhookAllowlist() {
    return HUBBLE_WEBHOOK_IP_ALLOWLIST
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
}

function parseIpAllowlist(value) {
    return String(value || '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
}

function isRequestFromAllowedIp(req, allowlist = []) {
    if (!allowlist.length) return true;
    const clientIp = String(getClientIp(req) || '').trim();
    if (!clientIp) return false;
    return allowlist.some((allowedIp) => clientIp === allowedIp || clientIp.endsWith(`:${allowedIp}`));
}

async function authenticateHubble() {
    if (!HUBBLE_CLIENT_ID || !HUBBLE_CLIENT_SECRET) {
        throw new Error('Hubble credentials are not configured');
    }

    const nowEpoch = Math.floor(Date.now() / 1000);
    if (hubbleAuthCache.token && hubbleAuthCache.expiresAtEpoch > nowEpoch + 60) {
        return hubbleAuthCache.token;
    }

    const requestId = createRequestTrackingId('hubble_auth');
    const response = await fetch(buildHubbleUrl('/v1/partners/auth/login'), {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-REQUEST-ID': requestId
        },
        body: JSON.stringify({
            clientId: HUBBLE_CLIENT_ID,
            clientSecret: HUBBLE_CLIENT_SECRET
        })
    });

    const payload = await parseJsonOrText(response);
    if (!response.ok) {
        const message = extractProviderErrorMessage(payload, `Hubble auth failed with status ${response.status}`);
        const error = new Error(message);
        error.statusCode = response.status;
        error.payload = payload;
        throw error;
    }

    const token = String(payload?.token || '').trim();
    const expiresInSecs = Math.max(60, Number(payload?.expiresInSecs || 0) || 0);
    if (!token) {
        throw new Error('Hubble auth did not return a token');
    }

    hubbleAuthCache = {
        token,
        expiresAtEpoch: nowEpoch + expiresInSecs
    };
    return token;
}

async function callHubbleApi({ endpointPath, method = 'GET', body, requestId, headers = {} } = {}) {
    const token = await authenticateHubble();
    const resolvedRequestId = String(requestId || createRequestTrackingId('hubble')).trim();
    const response = await fetch(buildHubbleUrl(endpointPath), {
        method,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'X-REQUEST-ID': resolvedRequestId,
            ...headers
        },
        body: body == null ? undefined : JSON.stringify(body)
    });

    const payload = await parseJsonOrText(response);
    if (!response.ok) {
        const message = extractProviderErrorMessage(payload, `Hubble request failed with status ${response.status}`);
        const error = new Error(message);
        error.statusCode = response.status;
        error.payload = payload;
        error.requestId = resolvedRequestId;
        throw error;
    }

    return {
        payload,
        requestId: resolvedRequestId
    };
}

function extractFinduitToken(payload = {}) {
    const directCandidates = [
        payload?.token,
        payload?.accessToken,
        payload?.access_token,
        payload?.jwt,
        payload?.bearerToken,
        payload?.data?.token,
        payload?.data?.accessToken,
        payload?.data?.access_token
    ];

    for (const candidate of directCandidates) {
        const normalized = String(candidate || '').trim();
        if (normalized) return normalized;
    }

    return findNestedFirstValue(payload, (_key, value) => {
        const normalized = String(value || '').trim();
        return normalized.split('.').length === 3 && normalized.length > 50;
    });
}

function extractFinduitRedirectUrl(payload = {}) {
    const directCandidates = [
        payload?.redirectUrl,
        payload?.redirectionUrl,
        payload?.redirectURL,
        payload?.url,
        payload?.redirecturl,
        payload?.data?.redirectUrl,
        payload?.data?.redirectionUrl,
        payload?.data?.url
    ];

    for (const candidate of directCandidates) {
        const normalized = String(candidate || '').trim();
        if (/^https?:\/\//i.test(normalized)) return normalized;
    }

    const nested = findNestedFirstValue(payload, (key, value) => {
        const normalized = String(value || '').trim();
        return /^https?:\/\//i.test(normalized) && /redirect|aa|finduit|webrd/i.test(String(key || ''));
    });
    return String(nested || '').trim() || null;
}

function extractFinduitConsentId(payload = {}) {
    const nested = findNestedFirstValue(payload, (key, value) => {
        const normalizedKey = String(key || '').toLowerCase();
        const normalizedValue = String(value || '').trim();
        return normalizedValue && normalizedKey === 'consentid';
    });
    return String(nested || '').trim() || null;
}

function extractFinduitSessionId(payload = {}) {
    const nested = findNestedFirstValue(payload, (key, value) => {
        const normalizedKey = String(key || '').toLowerCase();
        const normalizedValue = String(value || '').trim();
        return normalizedValue && normalizedKey === 'sessionid';
    });
    return String(nested || '').trim() || null;
}

function extractFinduitStatus(payload = {}) {
    const directCandidates = [
        payload?.status,
        payload?.eventStatus,
        payload?.message,
        payload?.data?.status,
        payload?.data?.eventStatus,
        payload?.data?.message
    ];

    for (const candidate of directCandidates) {
        const normalized = String(candidate || '').trim();
        if (normalized) return normalized;
    }

    return String(findNestedFirstValue(payload, (key, value) => {
        const normalizedKey = String(key || '').toLowerCase();
        const normalizedValue = String(value || '').trim();
        return normalizedValue && (normalizedKey === 'status' || normalizedKey === 'eventstatus');
    }) || '').trim() || null;
}

function extractFinduitFiItems(payload = {}) {
    const arrays = collectNestedMatches(
        payload,
        (item) => item && typeof item === 'object' && (
            item.Profile ||
            item.Summary ||
            item.Transactions ||
            item.maskedAccountNumber ||
            item.linkReferenceNumber ||
            item.linkRefNumber ||
            item.fiType
        )
    );

    if (!arrays.length) return [];

    const seen = new Set();
    return arrays
        .flatMap((items) => items)
        .filter((item) => item && typeof item === 'object')
        .filter((item) => {
            const key = JSON.stringify({
                linkReferenceNumber: item.linkReferenceNumber || item.linkRefNumber || null,
                maskedAccountNumber: item.maskedAccountNumber || null,
                fiType: item.fiType || null,
                bank: item.bank || null
            });
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
}

async function authenticateFinduit() {
    if (!FINDUIT_FIU_ID || !FINDUIT_REDIRECTION_KEY || !FINDUIT_USER_ID) {
        throw new Error('Finduit credentials are not configured');
    }

    if (FINDUIT_BEARER_TOKEN) {
        return FINDUIT_BEARER_TOKEN;
    }

    const nowEpoch = Math.floor(Date.now() / 1000);
    if (finduitAuthCache.token && finduitAuthCache.expiresAtEpoch > nowEpoch + 60) {
        return finduitAuthCache.token;
    }

    const payload = await callFinduitApi({
        endpointPath: FINDUIT_AUTH_PATH,
        method: 'POST',
        body: {
            fiuID: FINDUIT_FIU_ID,
            redirection_key: FINDUIT_REDIRECTION_KEY,
            userId: FINDUIT_USER_ID
        }
    });

    const token = extractFinduitToken(payload);
    if (!token) {
        throw new Error('Finduit authentication did not return a bearer token');
    }

    const exp = decodeJwtExpiryEpoch(token);
    finduitAuthCache = {
        token,
        expiresAtEpoch: exp || (Math.floor(Date.now() / 1000) + 900)
    };
    return token;
}

function isFinduitProviderActive() {
    return AA_PROVIDER === 'finduit';
}

function normalizeMoneyoneEventPayload(payload = {}) {
    return {
        timestamp: String(payload.timestamp || '').trim() || null,
        consentHandle: String(payload.consentHandle || '').trim() || null,
        eventType: String(payload.eventType || '').trim() || null,
        eventStatus: String(payload.eventStatus || payload.consentStatus || '').trim() || null,
        consentId: String(payload.consentId || '').trim() || null,
        vua: String(payload.vua || '').trim() || null,
        eventMessage: String(payload.eventMessage || '').trim() || null,
        productId: String(payload.productID || payload.productId || '').trim() || null,
        accountId: String(payload.accountID || payload.accountId || '').trim() || null,
        fetchType: String(payload.fetchType || '').trim() || null,
        consentExpiry: String(payload.consentExpiry || '').trim() || null,
        dataExpiry: String(payload.dataExpiry || '').trim() || null,
        sessionId: String(payload.sessionId || '').trim() || null,
        clientTxnId: String(payload.clienttxnid || payload.clientTxnId || '').trim() || null
    };
}

function getNestedTransactions(node) {
    if (!node || typeof node !== 'object') return [];
    if (Array.isArray(node)) return node.flatMap((item) => getNestedTransactions(item));

    const directTransactions = Array.isArray(node.Transaction) ? node.Transaction : [];
    const nested = Object.values(node).flatMap((value) => getNestedTransactions(value));
    return [...directTransactions, ...nested];
}

function analyzeMoneyoneFiData(payload = {}) {
    const dataItems = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.data?.data) ? payload.data.data : [];
    const allTransactions = dataItems.flatMap((item) => getNestedTransactions(item?.Transactions || item));

    const normalizedCredits = allTransactions
        .map((txn) => {
            const amount = Number.parseFloat(String(txn?.amount || txn?.Amount || '0').replace(/,/g, ''));
            const narration = String(txn?.narration || txn?.description || txn?.type || '').trim();
            return {
                amount: Number.isFinite(amount) ? amount : 0,
                narration,
                transactionDateTime: txn?.transactionDateTime || txn?.valueDate || null
            };
        })
        .filter((txn) => txn.amount > 0);

    const salaryCredits = normalizedCredits.filter((txn) => {
        const text = txn.narration.toLowerCase();
        return text.includes('salary') || text.includes('sal') || text.includes('payroll') || text.includes('salary credit');
    });

    const averageSalaryCredit = salaryCredits.length
        ? Number((salaryCredits.reduce((sum, item) => sum + item.amount, 0) / salaryCredits.length).toFixed(2))
        : 0;

    return {
        accountsDetected: dataItems.length,
        transactionCount: allTransactions.length,
        salaryCreditCount: salaryCredits.length,
        averageSalaryCredit,
        latestSalaryCredit: salaryCredits[0] || null,
        salaryCredits: salaryCredits.slice(0, 10)
    };
}

function computeMoneyoneWebhookSignature(rawBody, secret) {
    return crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
}

function computeGenericWebhookSignature(rawBody, secret) {
    return crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
}

function verifyMoneyoneWebhookSignature(rawBody, providedSignature) {
    if (!MONEYONE_WEBHOOK_SECRET || !rawBody || !providedSignature) return false;
    const expectedSignature = computeMoneyoneWebhookSignature(rawBody, MONEYONE_WEBHOOK_SECRET);
    const expectedBuffer = Buffer.from(expectedSignature);
    const providedBuffer = Buffer.from(String(providedSignature).trim());
    if (expectedBuffer.length !== providedBuffer.length) return false;
    return crypto.timingSafeEqual(expectedBuffer, providedBuffer);
}

function getMoneyoneWebhookVerification(rawBody, providedSignature) {
    const signatureRequired = Boolean(MONEYONE_WEBHOOK_SECRET);
    if (!signatureRequired) {
        return {
            signatureRequired: false,
            verified: true,
            reason: 'signature_not_configured'
        };
    }

    if (!rawBody) {
        return {
            signatureRequired: true,
            verified: false,
            reason: 'missing_raw_body'
        };
    }

    if (!providedSignature) {
        return {
            signatureRequired: true,
            verified: false,
            reason: 'missing_signature'
        };
    }

    return {
        signatureRequired: true,
        verified: verifyMoneyoneWebhookSignature(rawBody, providedSignature),
        reason: 'checked'
    };
}

function verifyGenericWebhookSignature(rawBody, providedSignature) {
    if (!GENERAL_WEBHOOK_SECRET || !rawBody || !providedSignature) return false;
    const expectedSignature = computeGenericWebhookSignature(rawBody, GENERAL_WEBHOOK_SECRET);
    const expectedBuffer = Buffer.from(expectedSignature);
    const providedBuffer = Buffer.from(String(providedSignature).trim());
    if (expectedBuffer.length !== providedBuffer.length) return false;
    return crypto.timingSafeEqual(expectedBuffer, providedBuffer);
}

function getGeneralWebhookVerification(rawBody, providedSignature) {
    const signatureRequired = Boolean(GENERAL_WEBHOOK_SECRET);
    if (!signatureRequired) {
        return {
            signatureRequired: false,
            verified: true,
            reason: 'signature_not_configured'
        };
    }

    if (!rawBody) {
        return {
            signatureRequired: true,
            verified: false,
            reason: 'missing_raw_body'
        };
    }

    if (!providedSignature) {
        return {
            signatureRequired: true,
            verified: false,
            reason: 'missing_signature'
        };
    }

    return {
        signatureRequired: true,
        verified: verifyGenericWebhookSignature(rawBody, providedSignature),
        reason: 'checked'
    };
}

function verifyCamsWebhookSignature(rawBody, providedSignature) {
    if (!CAMS_WEBHOOK_SECRET || !rawBody || !providedSignature) return false;
    const expectedSignature = computeGenericWebhookSignature(rawBody, CAMS_WEBHOOK_SECRET);
    const expectedBuffer = Buffer.from(expectedSignature);
    const providedBuffer = Buffer.from(String(providedSignature).trim());
    if (expectedBuffer.length !== providedBuffer.length) return false;
    return crypto.timingSafeEqual(expectedBuffer, providedBuffer);
}

function getCamsWebhookVerification(rawBody, providedSignature) {
    const signatureRequired = Boolean(CAMS_WEBHOOK_SECRET);
    if (!signatureRequired) {
        return {
            signatureRequired: false,
            verified: true,
            reason: 'signature_not_configured'
        };
    }

    if (!rawBody) {
        return {
            signatureRequired: true,
            verified: false,
            reason: 'missing_raw_body'
        };
    }

    if (!providedSignature) {
        return {
            signatureRequired: true,
            verified: false,
            reason: 'missing_signature'
        };
    }

    return {
        signatureRequired: true,
        verified: verifyCamsWebhookSignature(rawBody, providedSignature),
        reason: 'checked'
    };
}

function extractMoneyoneRedirectUrl(payload = {}) {
    const candidates = [
        payload?.data?.webRedirectionUrl,
        payload?.data?.redirectUrl,
        payload?.data?.url,
        payload?.webRedirectionUrl,
        payload?.redirectUrl,
        payload?.url
    ];
    return candidates.map((value) => String(value || '').trim()).find(Boolean) || null;
}

function formatPayuAmount(amount) {
    const numeric = Number(amount || 0);
    return Number.isFinite(numeric) ? numeric.toFixed(2) : '0.00';
}

function addMonthsPreservingIso(date, monthsToAdd) {
    const value = new Date(date);
    if (Number.isNaN(value.getTime())) return null;
    value.setUTCMonth(value.getUTCMonth() + Math.max(0, Number(monthsToAdd || 0)));
    return value;
}

function buildDefaultFinduitConsentWindow(months = 6) {
    const start = new Date();
    const end = addMonthsPreservingIso(start, months);
    return {
        consentStartDate: start.toISOString(),
        consentEndDate: end ? end.toISOString() : null
    };
}

function buildPayuHash({
    key,
    txnid,
    amount,
    productinfo,
    firstname,
    email,
    udf1 = '',
    udf2 = '',
    udf3 = '',
    udf4 = '',
    udf5 = ''
}) {
    const hashString = `${key}|${txnid}|${amount}|${productinfo}|${firstname}|${email}|${udf1}|${udf2}|${udf3}|${udf4}|${udf5}||||||${PAYU_SALT}`;
    return crypto.createHash('sha512').update(hashString).digest('hex');
}

function verifyPayuResponseHash(payload = {}) {
    if (!PAYU_SALT) return false;
    const status = String(payload.status || '').trim();
    const udf1 = String(payload.udf1 || '').trim();
    const udf2 = String(payload.udf2 || '').trim();
    const udf3 = String(payload.udf3 || '').trim();
    const udf4 = String(payload.udf4 || '').trim();
    const udf5 = String(payload.udf5 || '').trim();
    const email = String(payload.email || '').trim();
    const firstname = String(payload.firstname || '').trim();
    const productinfo = String(payload.productinfo || '').trim();
    const amount = formatPayuAmount(payload.amount || 0);
    const txnid = String(payload.txnid || '').trim();
    const key = String(payload.key || '').trim();
    const providedHash = String(payload.hash || '').trim().toLowerCase();

    const reverseHash = crypto.createHash('sha512')
        .update(`${PAYU_SALT}|${status}||||||${udf5}|${udf4}|${udf3}|${udf2}|${udf1}|${email}|${firstname}|${productinfo}|${amount}|${txnid}|${key}`)
        .digest('hex')
        .toLowerCase();

    return reverseHash === providedHash;
}

function buildDigilockerSmsMessage(url) {
    return `Finncube Aadhaar verification link: ${url} Open this secure link to continue Digilocker authorization.`;
}

function isDigilockerAuthorizationPendingError(error) {
    const message = String(error?.message || '').trim().toLowerCase();
    if (!message) return false;

    const pendingMarkers = [
        'pending',
        'authorize',
        'authorise',
        'consent',
        'not completed',
        'not complete',
        'try again later',
        'request not found',
        'no data found',
        'not found',
        'expired'
    ];

    return pendingMarkers.some((marker) => message.includes(marker));
}
const DIGITAP_PAN_URL = String(process.env.DIGITAP_PAN_URL || '').trim();
const DIGITAP_PAN_AUTHORIZATION = String(process.env.DIGITAP_PAN_AUTHORIZATION || '').trim();
const SIGNZY_BANK_VERIFICATION_URL = String(process.env.SIGNZY_BANK_VERIFICATION_URL || '').trim();
const SIGNZY_PENNY_DROP_URL = String(process.env.SIGNZY_PENNY_DROP_URL || '').trim();
const SIGNZY_UPLOAD_DOC_SIGN_CONFIG_URL = String(process.env.SIGNZY_UPLOAD_DOC_SIGN_CONFIG_URL || '').trim();
const SIGNZY_BANK_VERIFICATION_AUTH_TOKEN = String(process.env.SIGNZY_BANK_VERIFICATION_AUTH_TOKEN || '').trim();
const SIGNZY_DOC_SIGNER_URL = String(process.env.SIGNZY_DOC_SIGNER_URL || '').trim();
const SIGNZY_DOC_SIGNER_AUTH_TOKEN = String(process.env.SIGNZY_DOC_SIGNER_AUTH_TOKEN || '').trim();
const SIGNZY_DIGILOCKER_GET_EAADHAAR_URL = String(process.env.SIGNZY_DIGILOCKER_GET_EAADHAAR_URL || '').trim();
const SIGNZY_DIGILOCKER_CREATE_URL = String(process.env.SIGNZY_DIGILOCKER_CREATE_URL || '').trim();
const SIGNZY_DIGILOCKER_AUTH_TOKEN = String(process.env.SIGNZY_DIGILOCKER_AUTH_TOKEN || '').trim();
const SIGNZY_DIGILOCKER_SIGNUP = String(process.env.SIGNZY_DIGILOCKER_SIGNUP || 'true').trim().toLowerCase() !== 'false';
const SIGNZY_DIGILOCKER_CALLBACK_URL = String(process.env.SIGNZY_DIGILOCKER_CALLBACK_URL || '').trim();
const SIGNZY_DIGILOCKER_SUCCESS_REDIRECT_URL = String(process.env.SIGNZY_DIGILOCKER_SUCCESS_REDIRECT_URL || '').trim();
const SIGNZY_DIGILOCKER_SUCCESS_REDIRECT_TIME = Number(process.env.SIGNZY_DIGILOCKER_SUCCESS_REDIRECT_TIME || 5);
const GENERAL_WEBHOOK_DB_NAME = String(process.env.GENERAL_WEBHOOK_DB_NAME || 'general_webhook').trim();
const HUBBLE_WEBHOOK_DB_NAME = String(process.env.HUBBLE_WEBHOOK_DB_NAME || 'hubble_webhook').trim();
const GENERAL_WEBHOOK_SECRET = String(process.env.GENERAL_WEBHOOK_SECRET || '').trim();
const WEBHOOK_SECRET = String(process.env.WEBHOOK_SECRET || process.env.GENERAL_WEBHOOK_SECRET || '').trim();
const SIGNZY_DIGILOCKER_FAILURE_REDIRECT_URL = String(process.env.SIGNZY_DIGILOCKER_FAILURE_REDIRECT_URL || '').trim();
const SIGNZY_DIGILOCKER_FAILURE_REDIRECT_TIME = Number(process.env.SIGNZY_DIGILOCKER_FAILURE_REDIRECT_TIME || 5);
const SIGNZY_DIGILOCKER_LOGO_VISIBLE = String(process.env.SIGNZY_DIGILOCKER_LOGO_VISIBLE || 'true').trim().toLowerCase() !== 'false';
const SIGNZY_DIGILOCKER_LOGO = String(process.env.SIGNZY_DIGILOCKER_LOGO || '').trim();
const SIGNZY_DIGILOCKER_DOC_TYPES = String(process.env.SIGNZY_DIGILOCKER_DOC_TYPES || 'ADHAR')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
const SIGNZY_DIGILOCKER_PURPOSE = String(process.env.SIGNZY_DIGILOCKER_PURPOSE || 'kyc').trim();
const SIGNZY_DIGILOCKER_GET_SCOPE = String(process.env.SIGNZY_DIGILOCKER_GET_SCOPE || 'true').trim().toLowerCase() !== 'false';
const SIGNZY_DIGILOCKER_PERSIST_PASSWORD = String(process.env.SIGNZY_DIGILOCKER_PERSIST_PASSWORD || '').trim();
const SIGNZY_DIGILOCKER_PINLESS_AUTHENTICATION = String(process.env.SIGNZY_DIGILOCKER_PINLESS_AUTHENTICATION || 'false').trim().toLowerCase() === 'true';
const SIGNZY_DIGILOCKER_EXTRA_CERT_PARAMS = String(process.env.SIGNZY_DIGILOCKER_EXTRA_CERT_PARAMS || 'true').trim().toLowerCase() !== 'false';
const SIGNZY_DIGILOCKER_GET_PDF = String(process.env.SIGNZY_DIGILOCKER_GET_PDF || 'true').trim().toLowerCase() !== 'false';
const SIGNZY_DIGILOCKER_GET_JPEG = String(process.env.SIGNZY_DIGILOCKER_GET_JPEG || 'true').trim().toLowerCase() !== 'false';
const SIGNZY_DIGILOCKER_GET_BASE64_FILES = String(process.env.SIGNZY_DIGILOCKER_GET_BASE64_FILES || 'false').trim().toLowerCase() === 'true';
const SIGNZY_DOC_SIGNER_SIGNATURE_OPTION = String(process.env.SIGNZY_DOC_SIGNER_SIGNATURE_OPTION || 'docSignerClass3').trim();
const SIGNZY_DOC_SIGNER_LOGO_URL = String(process.env.SIGNZY_DOC_SIGNER_LOGO_URL || '').trim();
const SIGNZY_DOC_SIGNER_SIGNER_NAME = String(process.env.SIGNZY_DOC_SIGNER_SIGNER_NAME || '').trim();
const SIGNZY_DOC_SIGNER_SIGNER_DESIGNATION = String(process.env.SIGNZY_DOC_SIGNER_SIGNER_DESIGNATION || '').trim();
const SIGNZY_DOC_SIGNER_CERTIFICATE_TYPE = String(process.env.SIGNZY_DOC_SIGNER_CERTIFICATE_TYPE || 'ORG').trim().toUpperCase();
const SIGNZY_DOC_SIGNER_FILE_TTL = String(process.env.SIGNZY_DOC_SIGNER_FILE_TTL || '2 days').trim();
const SIGNZY_DOC_SIGNER_REASON = String(process.env.SIGNZY_DOC_SIGNER_REASON || 'Loan Sanction Letter').trim();
const SIGNZY_DOC_SIGNER_LOCATION = String(process.env.SIGNZY_DOC_SIGNER_LOCATION || 'Bangalore').trim();
const SIGNZY_DOC_SIGNER_PAGE_NO = String(process.env.SIGNZY_DOC_SIGNER_PAGE_NO || 'LAST').trim();
const SIGNZY_DOC_SIGNER_SIGNATURE_POSITION = String(process.env.SIGNZY_DOC_SIGNER_SIGNATURE_POSITION || 'BOTTOMRIGHT').trim();
const SIGNZY_DOC_SIGNER_X = Number.isFinite(Number.parseInt(process.env.SIGNZY_DOC_SIGNER_X, 10)) ? Number.parseInt(process.env.SIGNZY_DOC_SIGNER_X, 10) : 10;
const SIGNZY_DOC_SIGNER_Y = Number.isFinite(Number.parseInt(process.env.SIGNZY_DOC_SIGNER_Y, 10)) ? Number.parseInt(process.env.SIGNZY_DOC_SIGNER_Y, 10) : 10;
const SIGNZY_DOC_SIGNER_HEIGHT = Math.max(70, Number.isFinite(Number.parseInt(process.env.SIGNZY_DOC_SIGNER_HEIGHT, 10)) ? Number.parseInt(process.env.SIGNZY_DOC_SIGNER_HEIGHT, 10) : 70);
const SIGNZY_DOC_SIGNER_WIDTH = Math.max(130, Number.isFinite(Number.parseInt(process.env.SIGNZY_DOC_SIGNER_WIDTH, 10)) ? Number.parseInt(process.env.SIGNZY_DOC_SIGNER_WIDTH, 10) : 130);
const FACE_MATCH_AWS_REGION = String(process.env.FACE_MATCH_AWS_REGION || process.env.AWS_REGION || 'ap-south-1').trim();
const FACE_MATCH_SIMILARITY_THRESHOLD = Math.min(99, Math.max(50, Number(process.env.FACE_MATCH_SIMILARITY_THRESHOLD || 50) || 50));
const FACE_MATCH_ENABLED = String(process.env.FACE_MATCH_ENABLED || 'true').trim().toLowerCase() !== 'false';
const MONEYONE_BASE_URL = String(process.env.MONEYONE_BASE_URL || '').trim();
const MONEYONE_CLIENT_ID = String(process.env.MONEYONE_CLIENT_ID || '').trim();
const MONEYONE_CLIENT_SECRET = String(process.env.MONEYONE_CLIENT_SECRET || '').trim();
const MONEYONE_ORGANISATION_ID = String(process.env.MONEYONE_ORGANISATION_ID || '').trim();
const MONEYONE_APP_IDENTIFIER = String(process.env.MONEYONE_APP_IDENTIFIER || '').trim();
const MONEYONE_PRODUCT_ID = String(process.env.MONEYONE_PRODUCT_ID || '').trim();
const MONEYONE_WEBHOOK_SECRET = String(process.env.MONEYONE_WEBHOOK_SECRET || '').trim();
const MONEYONE_ACCOUNT_AGGREGATOR_LIST_PATH = String(process.env.MONEYONE_ACCOUNT_AGGREGATOR_LIST_PATH || '/accountaggregatorlist').trim();
const MONEYONE_FIP_LIST_PATH = String(process.env.MONEYONE_FIP_LIST_PATH || '/list/fips').trim();
const MONEYONE_CHECK_PROFILE_PATH = String(process.env.MONEYONE_CHECK_PROFILE_PATH || '/profile').trim();
const MONEYONE_CONSENT_REQUEST_PATH = String(process.env.MONEYONE_CONSENT_REQUEST_PATH || '/consent').trim();
const MONEYONE_FI_REQUEST_PATH = String(process.env.MONEYONE_FI_REQUEST_PATH || '/fi/request').trim();
const MONEYONE_FI_REQUEST_STATUS_PATH = String(process.env.MONEYONE_FI_REQUEST_STATUS_PATH || '/fi/request/status').trim();
const MONEYONE_FI_DATA_PATH = String(process.env.MONEYONE_FI_DATA_PATH || '/fidata').trim();
const AA_PROVIDER = String(process.env.AA_PROVIDER || 'moneyone').trim().toLowerCase();
const FINDUIT_BASE_URL = String(process.env.FINDUIT_BASE_URL || 'https://services.finduit.in').trim();
const FINDUIT_FIU_ID = String(process.env.FINDUIT_FIU_ID || '').trim();
const FINDUIT_REDIRECTION_KEY = String(process.env.FINDUIT_REDIRECTION_KEY || '').trim();
const FINDUIT_USER_ID = String(process.env.FINDUIT_USER_ID || '').trim();
const SIMPLE_AA_STATUS = Object.freeze({
    VERIFIED: 'VERIFIED',
    PENDING: 'PENDING',
    NOT_VERIFIED: 'NOT_VERIFIED'
});
const queryWebhookDb = (sql, params = []) => db.queryOnDatabase(GENERAL_WEBHOOK_DB_NAME, sql, params);
const executeWebhookDb = (sql, params = []) => db.executeOnDatabase(GENERAL_WEBHOOK_DB_NAME, sql, params);
const queryHubbleDb = (sql, params = []) => db.queryOnDatabase(HUBBLE_WEBHOOK_DB_NAME, sql, params);
const executeHubbleDb = (sql, params = []) => db.executeOnDatabase(HUBBLE_WEBHOOK_DB_NAME, sql, params);

const isWithinLast24Hours = (value) => {
    if (!value) return false;
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return false;
    return (Date.now() - parsed.getTime()) <= 24 * 60 * 60 * 1000;
};

const hasCamsPdfData = (pushDataRecord = {}) => {
    const pdfBase64 = normalizePdfBase64Value(pushDataRecord?.pdf_base64 || pushDataRecord?.pdfBase64);
    const pdfBinary = normalizePdfBase64Value(pushDataRecord?.pdf_binary || pushDataRecord?.pdfBinary);
    return Boolean(pdfBase64 || pdfBinary);
};

const getSimpleAaStatus = ({ camsProfile, pushDataRecord, session } = {}) => {
    if (camsProfile?.created_at && isWithinLast24Hours(camsProfile.created_at)) {
        return SIMPLE_AA_STATUS.VERIFIED;
    }
    if (pushDataRecord?.created_at && isWithinLast24Hours(pushDataRecord.created_at) && hasCamsPdfData(pushDataRecord)) {
        return SIMPLE_AA_STATUS.VERIFIED;
    }

    const status = String(session?.last_event_status || session?.status || '').trim().toUpperCase();
    const hasSessionTrail = Boolean(
        session?.consent_id ||
        session?.consent_handle ||
        session?.session_id ||
        status
    );
    const terminalFailureStatuses = new Set([
        'DATA_DENIED',
        'SESSION_FAILED',
        'SESSION_EXPIRED',
        'CONSENT_REJECTED',
        'CONSENT_REVOKED',
        'CONSENT_EXPIRED',
        'FAILED'
    ]);
    const pendingStatuses = new Set([
        'PENDING',
        'CONSENT',
        'CONSENT_PENDING',
        'WAITING_FOR_CONSENT',
        'CONSENT_CREATED',
        'CONSENT_APPROVED',
        'CONSENT_CALLBACK_RECEIVED',
        'FI_REQUESTED',
        'FI_STATUS_POLLED',
        'DATA_READY',
        'FI_DATA_READY',
        'WEBHOOK_RECEIVED'
    ]);

    if (status && terminalFailureStatuses.has(status)) {
        return SIMPLE_AA_STATUS.NOT_VERIFIED;
    }

    if (hasSessionTrail && (!status || pendingStatuses.has(status))) {
        return SIMPLE_AA_STATUS.PENDING;
    }

    return SIMPLE_AA_STATUS.NOT_VERIFIED;
};
const FINDUIT_USE_CASE_ID = String(process.env.FINDUIT_USE_CASE_ID || '').trim();
const FINDUIT_FIP_ID = String(process.env.FINDUIT_FIP_ID || '').trim();
const FINDUIT_BEARER_TOKEN = String(process.env.FINDUIT_BEARER_TOKEN || '').trim();
const FINDUIT_AUTH_PATH = String(process.env.FINDUIT_AUTH_PATH || '/api/FIU/Authentication').trim();
const FINDUIT_REDIRECT_AA_PATH = String(process.env.FINDUIT_REDIRECT_AA_PATH || '/api/FIU/RedirectAA').trim();
const FINDUIT_GET_CONSENT_DATA_PATH = String(process.env.FINDUIT_GET_CONSENT_DATA_PATH || '/api/fidata/GetConsentData').trim();
const FINDUIT_FETCH_PERIODIC_DATA_PATH = String(process.env.FINDUIT_FETCH_PERIODIC_DATA_PATH || '/api/FIData/v2/FetchPeriodicData').trim();
const CAMS_WEBHOOK_SECRET = String(process.env.CAMS_WEBHOOK_SECRET || process.env.GENERAL_WEBHOOK_SECRET || '').trim();
const FINDUIT_CONSENT_DEFAULT_MONTHS = Math.max(1, Number(process.env.FINDUIT_CONSENT_DEFAULT_MONTHS || 6));
const FINDUIT_CONSENT_DEFAULT_FETCH_TYPE = String(process.env.FINDUIT_CONSENT_DEFAULT_FETCH_TYPE || 'PERIODIC').trim().toUpperCase();
const FINDUIT_CONSENT_DEFAULT_FREQUENCY_UNIT = String(process.env.FINDUIT_CONSENT_DEFAULT_FREQUENCY_UNIT || 'MONTH').trim().toUpperCase();
const FINDUIT_CONSENT_DEFAULT_FREQUENCY_VALUE = Math.max(1, Number(process.env.FINDUIT_CONSENT_DEFAULT_FREQUENCY_VALUE || 1));
const PAYU_KEY = String(process.env.PAYU_KEY || '').trim();
const PAYU_SALT = String(process.env.PAYU_SALT || '').trim();
const PAYU_PAYMENT_URL = String(process.env.PAYU_PAYMENT_URL || 'https://test.payu.in/_payment').trim();
const PAYU_CALLBACK_BASE_URL = String(process.env.PAYU_CALLBACK_BASE_URL || 'http://localhost:5001').trim().replace(/\/+$/, '');
const PAYU_SUCCESS_REDIRECT_URL = String(process.env.PAYU_SUCCESS_REDIRECT_URL || 'http://localhost:3000/payment-success').trim();
const PAYU_FAILURE_REDIRECT_URL = String(process.env.PAYU_FAILURE_REDIRECT_URL || 'http://localhost:3000/payment-failure').trim();
const CRIF_API_URL = String(process.env.CRIF_API_URL || '').trim();
const CRIF_CUSTOMER_ID = String(process.env.CRIF_CUSTOMER_ID || '').trim();
const CRIF_PRODUCT_TYPE = String(process.env.CRIF_PRODUCT_TYPE || 'CIR PRO V2').trim();
const CRIF_PRODUCT_VER = String(process.env.CRIF_PRODUCT_VER || '2.0').trim();
const CRIF_PASSWORD = String(process.env.CRIF_PASSWORD || '').trim();
const CRIF_USER_ID = String(process.env.CRIF_USER_ID || '').trim();
const CRIF_REQ_MBR = String(process.env.CRIF_REQ_MBR || 'NB').trim();
const CRIF_REQ_VOL_TYPE = String(process.env.CRIF_REQ_VOL_TYPE || 'C04').trim();
const CRIF_REQ_ACTN_TYPE = String(process.env.CRIF_REQ_ACTN_TYPE || 'AT01').trim();
const CRIF_RES_FRMT = String(process.env.CRIF_RES_FRMT || 'HTML').trim();
const CRIF_RES_FRMT_EMBD = String(process.env.CRIF_RES_FRMT_EMBD || 'Y').trim();
const CRIF_REQ_SERVICES_TYPE = String(process.env.CRIF_REQ_SERVICES_TYPE || 'CIR').trim();
const CRIF_PHONE_TYPE = String(process.env.CRIF_PHONE_TYPE || 'P03').trim();
const CRIF_ADDRESS_TYPE = String(process.env.CRIF_ADDRESS_TYPE || 'D05').trim();
const CRIF_ID_TYPE = String(process.env.CRIF_ID_TYPE || 'ID07').trim();
const CRIF_CREDIT_PURPOSE_TYPE = String(process.env.CRIF_CREDIT_PURPOSE_TYPE || 'CP04').trim();
const CRIF_LOAN_TYPE = String(process.env.CRIF_LOAN_TYPE || 'A01').trim();
const CRIF_CACHE_HOURS = Number(process.env.CRIF_CACHE_HOURS || 168);
const CRIF_ALLOW_ADDRESS_FALLBACK = String(process.env.CRIF_ALLOW_ADDRESS_FALLBACK || 'true').trim().toLowerCase() !== 'false';
const CRIF_FALLBACK_ADDRESS_TEXT = String(process.env.CRIF_FALLBACK_ADDRESS_TEXT || 'GURGAON').trim();
const CRIF_FALLBACK_CITY = String(process.env.CRIF_FALLBACK_CITY || 'GURGAON').trim();
const CRIF_FALLBACK_STATE = String(process.env.CRIF_FALLBACK_STATE || 'HR').trim();
const CRIF_FALLBACK_PIN = String(process.env.CRIF_FALLBACK_PIN || '122001').trim();
const CRIF_FALLBACK_COUNTRY = String(process.env.CRIF_FALLBACK_COUNTRY || 'INDIA').trim();
const SANCTION_EMAIL_RETRY_MAX_ATTEMPTS = Math.max(1, Number(process.env.SANCTION_EMAIL_RETRY_MAX_ATTEMPTS || 5));
const SANCTION_EMAIL_RETRY_BASE_MINUTES = Math.max(1, Number(process.env.SANCTION_EMAIL_RETRY_BASE_MINUTES || 5));
const SANCTION_EMAIL_RETRY_POLL_MS = Math.max(30000, Number(process.env.SANCTION_EMAIL_RETRY_POLL_MS || 120000));
const HUBBLE_BASE_URL = String(process.env.HUBBLE_BASE_URL || 'https://api.dev.myhubble.money').trim();
const HUBBLE_CLIENT_ID = String(process.env.HUBBLE_CLIENT_ID || '').trim();
const HUBBLE_CLIENT_SECRET = String(process.env.HUBBLE_CLIENT_SECRET || '').trim();
const HUBBLE_WEBHOOK_SECRET = String(process.env.HUBBLE_WEBHOOK_SECRET || '').trim();
const HUBBLE_WEBHOOK_IP_ALLOWLIST = String(process.env.HUBBLE_WEBHOOK_IP_ALLOWLIST || '').trim();
const CAMS_GENERAL_INGEST_IP_ALLOWLIST = String(process.env.CAMS_GENERAL_INGEST_IP_ALLOWLIST || '3.109.145.80').trim();
const HUBBLE_ORDER_STATUS_POLL_MS = Math.max(30 * 1000, Number(process.env.HUBBLE_ORDER_STATUS_POLL_MS || 60 * 1000));
const HUBBLE_ORDER_MAX_POLL_ATTEMPTS = Math.max(1, Math.min(10, Number(process.env.HUBBLE_ORDER_MAX_POLL_ATTEMPTS || 5)));
const HUBBLE_ORDER_MAX_AGE_MINUTES = Math.max(5, Number(process.env.HUBBLE_ORDER_MAX_AGE_MINUTES || 15));
const HUBBLE_EMAIL_FROM_NAME = String(process.env.HUBBLE_EMAIL_FROM_NAME || process.env.SENDCLEAN_FROM_NAME || 'Finncube').trim();
const logDir = process.env.VERCEL ? '/tmp/backend-logs' : path.join(__dirname, 'logs');
let finduitAuthCache = {
    token: '',
    expiresAtEpoch: 0
};
let hubbleAuthCache = {
    token: '',
    expiresAtEpoch: 0
};

if (!fs.existsSync(logDir)) {
    try {
        fs.mkdirSync(logDir, { recursive: true });
    } catch (e) {
        // Keep startup alive even if file logging is unavailable.
    }
}

const originalConsole = {
    log: console.log.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
    info: console.info.bind(console)
};

const getLogFilePathForToday = () => {
    const date = new Date().toISOString().slice(0, 10);
    return path.join(logDir, `${date}.log`);
};

const serializeForFileLog = (value, depth = 0) => {
    if (depth > 4) return '[MaxDepth]';
    if (value instanceof Error) {
        return {
            name: value.name,
            message: value.message,
            stack: value.stack
        };
    }
    if (Buffer.isBuffer(value)) return `[Buffer length=${value.length}]`;
    if (typeof value === 'string') return value;
    if (value === undefined) return 'undefined';
    if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`;
    try {
        return JSON.parse(JSON.stringify(value));
    } catch (_error) {
        try {
            return String(value);
        } catch (_stringifyError) {
            return '[Unserializable]';
        }
    }
};

const appendLineToDailyLog = (level, args) => {
    try {
        const timestamp = new Date().toISOString();
        const message = args
            .map((arg) => {
                const serialized = serializeForFileLog(arg);
                return typeof serialized === 'string' ? serialized : JSON.stringify(serialized);
            })
            .join(' ');
        fs.appendFileSync(getLogFilePathForToday(), `${timestamp} [${level}] ${message}\n`, 'utf8');
    } catch (_error) {
        // Avoid recursive logging failures.
    }
};

console.log = (...args) => {
    appendLineToDailyLog('LOG', args);
    originalConsole.log(...args);
};
console.warn = (...args) => {
    appendLineToDailyLog('WARN', args);
    originalConsole.warn(...args);
};
console.error = (...args) => {
    appendLineToDailyLog('ERROR', args);
    originalConsole.error(...args);
};
console.info = (...args) => {
    appendLineToDailyLog('INFO', args);
    originalConsole.info(...args);
};

const warnMissingEnvVars = (names) => {
    const missing = names.filter((name) => !String(process.env[name] || '').trim());
    if (missing.length) {
        console.warn(`[CONFIG] Missing env vars: ${missing.join(', ')}`);
    }
};

warnMissingEnvVars([
    'DB_HOST',
    'DB_USER',
    'DB_PASSWORD',
    'DB_NAME',
    'DIGITAP_PAN_URL',
    'DIGITAP_PAN_AUTHORIZATION',
    'CRIF_API_URL',
    'CRIF_CUSTOMER_ID',
    'CRIF_PASSWORD',
    'CRIF_USER_ID',
    'SIGNZY_BANK_VERIFICATION_URL',
    'SIGNZY_BANK_VERIFICATION_AUTH_TOKEN',
    'SIGNZY_PENNY_DROP_URL',
    'SIGNZY_DIGILOCKER_CREATE_URL',
    'SIGNZY_DIGILOCKER_GET_EAADHAAR_URL',
    'SIGNZY_DIGILOCKER_AUTH_TOKEN',
    'SIGNZY_UPLOAD_DOC_SIGN_CONFIG_URL',
    'SIGNZY_DOC_SIGNER_URL',
    'SIGNZY_DOC_SIGNER_AUTH_TOKEN',
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_USER',
    'SMTP_PASS',
    'SMTP_FROM',
    'SENDCLEAN_API_URL',
    'SENDCLEAN_OWNER_ID',
    'SENDCLEAN_TOKEN',
    'SMS_PROVIDER_URL',
    'SMS_API_ID',
    'SMS_API_PASSWORD',
    'SMS_TEMPLATE_ID_SIGNUP',
    'SMS_TEMPLATE_ID_LOGIN'
]);

// Ensure uploads directory exists - safer for serverless
const uploadDir = process.env.VERCEL ? '/tmp/uploads' : path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
    try {
        fs.mkdirSync(uploadDir, { recursive: true });
    } catch (e) {
        console.warn('Could not create uploads directory:', e.message);
    }
}
const app = express();
const port = Number(process.env.PORT || 5001);
app.set('trust proxy', 1);

const parseAllowedOrigins = () => {
    const configured = String(process.env.CORS_ALLOWED_ORIGINS || '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);

    const defaults = [
        'http://localhost:3000',
        'http://127.0.0.1:3000'
    ];

    const fromApiBase = String(process.env.REACT_APP_API_BASE_URL || '').trim();
    try {
        if (fromApiBase) {
            const parsed = new URL(fromApiBase);
            defaults.push(parsed.origin);
        }
    } catch (_e) {
        // Ignore invalid URL in env.
    }

    return new Set([...defaults, ...configured]);
};

const allowedOrigins = parseAllowedOrigins();
app.use(helmet({
    crossOriginResourcePolicy: false
}));
app.use(cors({
    origin(origin, callback) {
        if (!origin) return callback(null, true); // curl/postman/no-origin
        if (allowedOrigins.has(origin)) return callback(null, true);
        return callback(null, false);
    }
}));

const ADMIN_DB_NAME = String(process.env.ADMIN_DB_NAME || 'admin').trim() || 'admin';
const RATE_LIMIT_SETTINGS_CACHE_TTL_MS = Math.max(5 * 1000, Number(process.env.RATE_LIMIT_SETTINGS_CACHE_TTL_MS || 15 * 1000));
const DEFAULT_RATE_LIMIT_CONFIG = {
    globalApiRateLimitWindowMs: Math.max(30 * 1000, Number(process.env.RATE_LIMIT_WINDOW_MS || 30 * 1000)),
    globalApiRateLimitMax: Math.max(300, Number(process.env.API_RATE_LIMIT_MAX || 600)),
    authApiRateLimitWindowMs: Math.max(30 * 1000, Number(process.env.RATE_LIMIT_WINDOW_MS || 30 * 1000)),
    authApiRateLimitMax: Math.max(20, Number(process.env.AUTH_RATE_LIMIT_MAX || 60)),
    otpApiRateLimitWindowMs: Math.max(30 * 1000, Number(process.env.RATE_LIMIT_WINDOW_MS || 30 * 1000)),
    otpApiRateLimitMax: Math.max(30, Number(process.env.OTP_RATE_LIMIT_MAX || 80)),
    verificationApiRateLimitWindowMs: Math.max(30 * 1000, Number(process.env.RATE_LIMIT_WINDOW_MS || 30 * 1000)),
    verificationApiRateLimitMax: Math.max(20, Number(process.env.VERIFICATION_RATE_LIMIT_MAX || 80)),
    journeyApiRateLimitWindowMs: Math.max(30 * 1000, Number(process.env.RATE_LIMIT_WINDOW_MS || 30 * 1000)),
    journeyApiRateLimitMax: Math.max(20, Number(process.env.JOURNEY_RATE_LIMIT_MAX || 80)),
    smsOtpRequestWindowMs: Math.max(30 * 1000, Number(process.env.OTP_RATE_WINDOW_MS || 30 * 1000)),
    smsOtpRequestMax: 5,
    emailOtpRequestWindowMs: Math.max(30 * 1000, Number(process.env.OTP_RATE_WINDOW_MS || 30 * 1000)),
    emailOtpRequestMax: 5,
    emailOtpVerifyWindowMs: Math.max(30 * 1000, Number(process.env.VERIFICATION_RATE_WINDOW_MS || 30 * 1000)),
    emailOtpVerifyMax: 12,
    loginAttemptWindowMs: Math.max(30 * 1000, Number(process.env.VERIFICATION_RATE_WINDOW_MS || 30 * 1000)),
    loginAttemptMax: 12,
    authLockWindowMs: Math.max(30 * 1000, Number(process.env.AUTH_LOCK_WINDOW_MS || 30 * 1000)),
    authLockMaxFailures: 5,
    otpExpiryMinutes: Math.max(1, Number(process.env.OTP_EXPIRY_MINUTES || 3))
};
const RATE_LIMIT_SETTING_DEFINITIONS = {
    globalApiRateLimitWindowMs: { category: 'global', valueType: 'number', min: 1000, description: 'Window for general /api rate limiting in milliseconds' },
    globalApiRateLimitMax: { category: 'global', valueType: 'number', min: 1, description: 'Maximum general /api requests allowed per window' },
    authApiRateLimitWindowMs: { category: 'auth', valueType: 'number', min: 1000, description: 'Window for /api/signup and /api/login route-group limiting in milliseconds' },
    authApiRateLimitMax: { category: 'auth', valueType: 'number', min: 1, description: 'Maximum auth route-group requests allowed per window' },
    otpApiRateLimitWindowMs: { category: 'otp', valueType: 'number', min: 1000, description: 'Window for OTP route-group limiting in milliseconds' },
    otpApiRateLimitMax: { category: 'otp', valueType: 'number', min: 1, description: 'Maximum OTP route-group requests allowed per window' },
    verificationApiRateLimitWindowMs: { category: 'verification', valueType: 'number', min: 1000, description: 'Window for verification route-group limiting in milliseconds' },
    verificationApiRateLimitMax: { category: 'verification', valueType: 'number', min: 1, description: 'Maximum verification route-group requests allowed per window' },
    journeyApiRateLimitWindowMs: { category: 'journey', valueType: 'number', min: 1000, description: 'Window for Digilocker/eSign journey route-group limiting in milliseconds' },
    journeyApiRateLimitMax: { category: 'journey', valueType: 'number', min: 1, description: 'Maximum journey route-group requests allowed per window' },
    smsOtpRequestWindowMs: { category: 'otp', valueType: 'number', min: 1000, description: 'Window for send OTP retries in milliseconds' },
    smsOtpRequestMax: { category: 'otp', valueType: 'number', min: 1, description: 'Maximum SMS OTP sends allowed in the send OTP window' },
    emailOtpRequestWindowMs: { category: 'otp', valueType: 'number', min: 1000, description: 'Window for email OTP retries in milliseconds' },
    emailOtpRequestMax: { category: 'otp', valueType: 'number', min: 1, description: 'Maximum email OTP sends allowed in the send window' },
    emailOtpVerifyWindowMs: { category: 'otp', valueType: 'number', min: 1000, description: 'Window for email OTP verification attempts in milliseconds' },
    emailOtpVerifyMax: { category: 'otp', valueType: 'number', min: 1, description: 'Maximum email OTP verification attempts allowed per window' },
    loginAttemptWindowMs: { category: 'auth', valueType: 'number', min: 1000, description: 'Window for login OTP verification attempts in milliseconds' },
    loginAttemptMax: { category: 'auth', valueType: 'number', min: 1, description: 'Maximum OTP login verification attempts allowed per window' },
    authLockWindowMs: { category: 'auth', valueType: 'number', min: 1000, description: 'Temporary lock duration after repeated failed auth or OTP verification attempts in milliseconds' },
    authLockMaxFailures: { category: 'auth', valueType: 'number', min: 1, description: 'Number of failed attempts before temporary auth lock is applied' },
    otpExpiryMinutes: { category: 'otp', valueType: 'number', min: 1, description: 'OTP validity duration in minutes for SMS and email OTPs' }
};
const requestCounters = new Map();
const authFailures = new Map();
const rateLimitSettingsCache = {
    config: { ...DEFAULT_RATE_LIMIT_CONFIG },
    loadedAt: 0,
    loading: null
};
const captureRawBody = (req, _res, buf) => {
    if (buf?.length) req.rawBody = buf.toString('utf8');
};

app.use(bodyParser.json({ limit: '25mb', verify: captureRawBody }));
app.use(bodyParser.urlencoded({ extended: true, limit: '25mb', verify: captureRawBody }));

const getRateLimitIdentity = (req) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const query = req.query && typeof req.query === 'object' ? req.query : {};

    const identityCandidates = [
        body.mobile,
        body.mobileNumber,
        body.beneficiaryMobile,
        body.email,
        body.userId,
        body.internalId,
        body.consentHandle,
        body.consentId,
        body.sessionId,
        query.mobile,
        query.email,
        query.userId,
        query.consentHandle
    ]
        .map((value) => String(value || '').trim().toLowerCase())
        .filter(Boolean);

    if (identityCandidates.length) return identityCandidates[0];
    return String(getClientIp(req) || 'unknown').trim().toLowerCase();
};

const getRateLimitKey = (req) => {
    const routeKey = String(req.baseUrl || req.path || req.originalUrl || 'unknown').split('?')[0];
    return `${req.method}:${routeKey}:${getRateLimitIdentity(req)}`;
};

function hitRateLimit(key, maxRequests, windowMs) {
    const now = Date.now();
    const state = requestCounters.get(key);
    if (!state || state.windowStart + windowMs <= now) {
        requestCounters.set(key, { count: 1, windowStart: now });
        return { blocked: false, retryAfterSec: 0 };
    }
    state.count += 1;
    if (state.count > maxRequests) {
        const retryAfterSec = Math.max(1, Math.ceil((state.windowStart + windowMs - now) / 1000));
        return { blocked: true, retryAfterSec };
    }
    return { blocked: false, retryAfterSec: 0 };
}

function getLockState(key) {
    const now = Date.now();
    const state = authFailures.get(key);
    if (!state) return { locked: false, retryAfterSec: 0 };
    if (!state.lockedUntil || state.lockedUntil <= now) return { locked: false, retryAfterSec: 0 };
    return { locked: true, retryAfterSec: Math.max(1, Math.ceil((state.lockedUntil - now) / 1000)) };
}

function noteAuthFailure(key, maxFailures, lockMs) {
    const now = Date.now();
    const state = authFailures.get(key) || { count: 0, firstFailureAt: now, lockedUntil: 0 };
    if (state.firstFailureAt + lockMs <= now) {
        state.count = 0;
        state.firstFailureAt = now;
        state.lockedUntil = 0;
    }
    state.count += 1;
    if (state.count >= maxFailures) {
        state.lockedUntil = now + lockMs;
        state.count = 0;
        state.firstFailureAt = now;
    }
    authFailures.set(key, state);
}

function clearAuthFailures(key) {
    authFailures.delete(key);
}

function normalizeRateLimitSettingValue(settingKey, rawValue) {
    const definition = RATE_LIMIT_SETTING_DEFINITIONS[settingKey];
    if (!definition) {
        throw new Error(`Unsupported rate limit setting: ${settingKey}`);
    }
    const parsed = Number(rawValue);
    if (!Number.isFinite(parsed)) {
        throw new Error(`Invalid numeric value for ${settingKey}`);
    }
    if (typeof definition.min === 'number' && parsed < definition.min) {
        throw new Error(`${settingKey} must be at least ${definition.min}`);
    }
    return String(Math.round(parsed));
}

async function ensureRateLimitSettingsTable() {
    await db.executeOnDatabase(ADMIN_DB_NAME, `
        CREATE TABLE IF NOT EXISTS rate_limit_settings (
            setting_key VARCHAR(100) PRIMARY KEY,
            setting_value VARCHAR(255) NOT NULL,
            value_type ENUM('number') NOT NULL DEFAULT 'number',
            category VARCHAR(100) NULL,
            description VARCHAR(500) NULL,
            updated_by VARCHAR(100) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )
    `);

    for (const [settingKey, definition] of Object.entries(RATE_LIMIT_SETTING_DEFINITIONS)) {
        await db.executeOnDatabase(
            ADMIN_DB_NAME,
            `INSERT INTO rate_limit_settings (setting_key, setting_value, value_type, category, description, updated_by)
             VALUES (?, ?, 'number', ?, ?, 'system_seed')
             ON DUPLICATE KEY UPDATE
                value_type = VALUES(value_type),
                category = VALUES(category),
                description = VALUES(description)`,
            [settingKey, String(DEFAULT_RATE_LIMIT_CONFIG[settingKey]), definition.category, definition.description]
        );
    }
}

async function loadRateLimitConfigFromDb() {
    const rows = await db.queryOnDatabase(
        ADMIN_DB_NAME,
        `SELECT setting_key, setting_value
         FROM rate_limit_settings
         WHERE setting_key IN (?)`,
        [Object.keys(RATE_LIMIT_SETTING_DEFINITIONS)]
    );

    const config = { ...DEFAULT_RATE_LIMIT_CONFIG };
    for (const row of rows) {
        const key = String(row.setting_key || '').trim();
        if (!Object.prototype.hasOwnProperty.call(DEFAULT_RATE_LIMIT_CONFIG, key)) continue;
        const parsed = Number(row.setting_value);
        if (Number.isFinite(parsed)) {
            config[key] = parsed;
        }
    }
    return config;
}

async function refreshRateLimitSettingsCache(force = false) {
    const now = Date.now();
    if (!force && rateLimitSettingsCache.loadedAt && (now - rateLimitSettingsCache.loadedAt) < RATE_LIMIT_SETTINGS_CACHE_TTL_MS) {
        return rateLimitSettingsCache.config;
    }
    if (rateLimitSettingsCache.loading) {
        return rateLimitSettingsCache.loading;
    }
    rateLimitSettingsCache.loading = (async () => {
        try {
            const config = await loadRateLimitConfigFromDb();
            rateLimitSettingsCache.config = config;
            rateLimitSettingsCache.loadedAt = Date.now();
            return config;
        } catch (error) {
            console.error('Rate limit settings load failed:', error.message);
            return rateLimitSettingsCache.config;
        } finally {
            rateLimitSettingsCache.loading = null;
        }
    })();
    return rateLimitSettingsCache.loading;
}

function getRateLimitConfigSnapshot() {
    const now = Date.now();
    if (!rateLimitSettingsCache.loadedAt || (now - rateLimitSettingsCache.loadedAt) >= RATE_LIMIT_SETTINGS_CACHE_TTL_MS) {
        refreshRateLimitSettingsCache().catch(() => {});
    }
    return rateLimitSettingsCache.config || DEFAULT_RATE_LIMIT_CONFIG;
}

function getConfiguredRateLimitNumber(settingKey) {
    const config = getRateLimitConfigSnapshot();
    const definition = RATE_LIMIT_SETTING_DEFINITIONS[settingKey];
    const fallback = DEFAULT_RATE_LIMIT_CONFIG[settingKey];
    const parsed = Number(config[settingKey]);
    if (!Number.isFinite(parsed)) return fallback;
    if (typeof definition?.min === 'number' && parsed < definition.min) return definition.min;
    return Math.round(parsed);
}

const createRateLimiter = (maxKey, windowKey, message) => (req, res, next) => {
    const max = getConfiguredRateLimitNumber(maxKey);
    const windowMs = getConfiguredRateLimitNumber(windowKey);
    const rateKey = `middleware:${maxKey}:${getRateLimitKey(req)}`;
    const rateState = hitRateLimit(rateKey, max, windowMs);
    if (!rateState.blocked) {
        return next();
    }
    res.setHeader('Retry-After', String(rateState.retryAfterSec));
    return res.status(429).json({
        success: false,
        message: `${message} Retry in ${rateState.retryAfterSec}s.`
    });
};

const apiLimiter = createRateLimiter('globalApiRateLimitMax', 'globalApiRateLimitWindowMs', 'Too many requests.');

const applyLimiterToPaths = (paths, maxKey, windowKey, message) => {
    paths.forEach((routePath) => {
        app.use(routePath, createRateLimiter(maxKey, windowKey, message));
    });
};

app.use('/api', apiLimiter);
applyLimiterToPaths([
    '/api/signup',
    '/api/login'
], 'authApiRateLimitMax', 'authApiRateLimitWindowMs', 'Too many login attempts. Please wait and retry.');

applyLimiterToPaths([
    '/api/send-otp',
    '/api/verify-otp',
    '/api/send-email-otp',
    '/api/verify-email-otp'
], 'otpApiRateLimitMax', 'otpApiRateLimitWindowMs', 'Too many OTP attempts. Please wait and retry.');

applyLimiterToPaths([
    '/api/verify-pan',
    '/api/check-eligibility',
    '/api/verify-bank-account',
    '/api/penny-drop'
], 'verificationApiRateLimitMax', 'verificationApiRateLimitWindowMs', 'Too many verification attempts. Please wait and retry.');

applyLimiterToPaths([
    '/api/digilocker/create-url',
    '/api/digilocker/eaadhaar',
    '/api/esign',
    '/api/esign/certificate'
], 'journeyApiRateLimitMax', 'journeyApiRateLimitWindowMs', 'Too many journey attempts. Please wait and retry.');

const runtimeMetrics = {
    totalRequests: 0,
    errorRequests: 0,
    startedAt: Date.now(),
    lastErrors: []
};

const summarizeForSystemLog = (value, depth = 0) => {
    if (depth > 3) return '[MaxDepth]';
    if (value == null) return value;
    if (typeof value === 'string') {
        return value.length > 1000 ? `${value.slice(0, 1000)}...[truncated]` : value;
    }
    if (typeof value !== 'object') return value;
    if (Buffer.isBuffer(value)) return `[Buffer length=${value.length}]`;
    if (Array.isArray(value)) return value.slice(0, 20).map((item) => summarizeForSystemLog(item, depth + 1));

    const output = {};
    for (const [key, raw] of Object.entries(value)) {
        if (['password', 'password_hash', 'Authorization', 'authorization'].includes(key)) {
            output[key] = '[REDACTED]';
            continue;
        }
        if (key === 'document') {
            output[key] = '[Uploaded File]';
            continue;
        }
        output[key] = summarizeForSystemLog(raw, depth + 1);
    }
    return output;
};

app.use((req, res, next) => {
    const startedAt = Date.now();
    const ip = getClientIp(req) || 'unknown';
    const requestBody = summarizeForSystemLog(req.body || {});
    const requestQuery = summarizeForSystemLog(req.query || {});
    let responsePayload = null;

    const originalJson = res.json.bind(res);
    res.json = (payload) => {
        responsePayload = summarizeForSystemLog(payload);
        return originalJson(payload);
    };

    const originalSend = res.send.bind(res);
    res.send = (payload) => {
        if (responsePayload == null) {
            if (typeof payload === 'string') {
                responsePayload = payload.length > 1000 ? `${payload.slice(0, 1000)}...[truncated]` : payload;
            } else {
                responsePayload = summarizeForSystemLog(payload);
            }
        }
        return originalSend(payload);
    };

    console.log('[SYSTEM_REQUEST_START]', {
        method: req.method,
        path: req.originalUrl || req.url,
        ip,
        query: requestQuery,
        body: requestBody
    });

    runtimeMetrics.totalRequests += 1;
    res.on('finish', () => {
        const durationMs = Date.now() - startedAt;
        console.log('[SYSTEM_REQUEST_END]', {
            method: req.method,
            path: req.originalUrl || req.url,
            ip,
            statusCode: res.statusCode,
            durationMs,
            response: responsePayload
        });
        if (res.statusCode >= 400) {
            runtimeMetrics.errorRequests += 1;
            runtimeMetrics.lastErrors.unshift({
                at: new Date().toISOString(),
                method: req.method,
                path: req.originalUrl || req.url,
                status: res.statusCode,
                durationMs
            });
            runtimeMetrics.lastErrors = runtimeMetrics.lastErrors.slice(0, 25);
        }
    });
    next();
});

function logWebhookAttempt(req, details = {}) {
    const headers = req.headers && typeof req.headers === 'object' ? req.headers : {};
    const maskedHeaders = {
        'user-agent': String(headers['user-agent'] || '').trim() || null,
        'x-forwarded-for': String(headers['x-forwarded-for'] || '').trim() || null,
        'x-webhook-source': String(headers['x-webhook-source'] || headers['x-source'] || '').trim() || null,
        'x-request-id': String(headers['x-request-id'] || '').trim() || null,
        'x-webhook-signature-present': Boolean(headers['x-webhook-signature'] || headers['x-signature'] || headers['x-hook-signature']),
        'x-webhook-secret-present': Boolean(headers['x-webhook-secret'])
    };

    console.log('[WEBHOOK_ATTEMPT]', {
        provider: details.provider || 'unknown',
        endpoint: details.endpoint || (req.originalUrl || req.url),
        method: req.method,
        ip: getClientIp(req) || 'unknown',
        outcome: details.outcome || 'RECEIVED',
        verified: typeof details.verified === 'boolean' ? details.verified : null,
        reason: details.reason || null,
        identifiers: summarizeForSystemLog(details.identifiers || {}),
        headers: maskedHeaders
    });
}

function isLikelyCamsWebhookPayload(payload = {}, headers = {}) {
    if (!payload || typeof payload !== 'object') return false;
    const normalized = normalizeCamsWebhookPayload(payload);
    const sourceHeader = String(headers['x-webhook-source'] || headers['x-source'] || '').trim().toLowerCase();

    return Boolean(
        sourceHeader.includes('cams') ||
        normalized.purpose ||
        normalized.consentHandle ||
        normalized.consentId ||
        normalized.customerId ||
        normalized.clienttxnid ||
        normalized.txnid ||
        normalized.mobileNumber
    );
}

// Serve uploaded files
app.use('/uploads', express.static(uploadDir));
// 1. Root and Health Checks
app.get('/', (req, res) => res.json({ status: 'ok', message: 'Fintech Cloud API' }));

// --- 0. Audit Helper ---
const parseInteger = (value, fallback) => {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : fallback;
};

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const isProduction = process.env.NODE_ENV === 'production';
const ALLOW_MOCK_OTP = String(process.env.ALLOW_MOCK_OTP || '').toLowerCase() === 'true' && !isProduction;

process.on('unhandledRejection', (reason) => {
    console.error('[SYSTEM_UNHANDLED_REJECTION]', reason);
});

process.on('uncaughtException', (error) => {
    console.error('[SYSTEM_UNCAUGHT_EXCEPTION]', error);
});

async function sendEmailOtp(email, otp) {
    const normalizedEmail = String(email || '').trim().toLowerCase();
    const otpExpiryMinutes = getConfiguredRateLimitNumber('otpExpiryMinutes');
    if (!EMAIL_REGEX.test(normalizedEmail)) {
        throw new Error('Invalid email address');
    }
    const apiUrl = String(process.env.SENDCLEAN_API_URL || '').trim();
    const ownerId = String(process.env.SENDCLEAN_OWNER_ID || '').trim();
    const token = String(process.env.SENDCLEAN_TOKEN || '').trim();
    const smtpUserName = String(process.env.SENDCLEAN_SMTP_USER_NAME || process.env.SMTP_USER || '').trim();
    const fromEmail = String(process.env.SENDCLEAN_FROM_EMAIL || process.env.SMTP_FROM || '').trim();
    const fromName = String(process.env.SENDCLEAN_FROM_NAME || 'Finncube').trim();
    const subject = 'Your Finncube verification code';
    const text = [
        'Your Finncube verification code is below.',
        '',
        `Code: ${otp}`,
        `Valid for ${otpExpiryMinutes} minute${otpExpiryMinutes === 1 ? '' : 's'}.`,
        '',
        'If you did not request this code, you can ignore this email.',
        '',
        'Finncube'
    ].join('\n');
    const html = `
        <div style="margin:0;padding:0;background:#f8fafc;">
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:#f8fafc;padding:24px 0;">
                <tr>
                    <td align="center">
                        <table role="presentation" cellpadding="0" cellspacing="0" width="560" style="max-width:560px;width:100%;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:28px;font-family:Arial,sans-serif;color:#0f172a;">
                            <tr>
                                <td align="left" style="padding-bottom:16px;font-size:18px;line-height:1.4;font-weight:700;color:#0f172a;">
                                    Finncube
                                </td>
                            </tr>
                            <tr>
                                <td align="left" style="padding:0 0 8px;">
                                    <p style="margin:0;font-size:20px;line-height:1.4;font-weight:700;color:#1e293b;">Your verification code</p>
                                </td>
                            </tr>
                            <tr>
                                <td align="left" style="padding:6px 0 18px;">
                                    <div style="display:inline-block;padding:12px 18px;border-radius:10px;background:#fff7ed;border:1px solid #fdba74;font-size:30px;line-height:1;font-weight:800;letter-spacing:4px;color:#9a3412;">
                                        ${otp}
                                    </div>
                                </td>
                            </tr>
                            <tr>
                                <td align="left" style="padding-top:0;">
                                    <p style="margin:0 0 12px;font-size:14px;line-height:1.6;color:#475569;">Use this code to continue your verification. It is valid for ${otpExpiryMinutes} minute${otpExpiryMinutes === 1 ? '' : 's'}.</p>
                                    <p style="margin:0 0 12px;font-size:14px;line-height:1.6;color:#475569;">If you did not request this code, you can safely ignore this email.</p>
                                    <p style="margin:0;font-size:14px;line-height:1.6;color:#334155;">Finncube</p>
                                </td>
                            </tr>
                        </table>
                    </td>
                </tr>
            </table>
        </div>
    `;

    if (!apiUrl || !ownerId || !token || !smtpUserName || !fromEmail) {
        throw new Error('Email delivery is configured as SMTP preferred, SendClean API fallback. Missing SendClean fallback settings: SENDCLEAN_API_URL, SENDCLEAN_OWNER_ID, SENDCLEAN_TOKEN, SENDCLEAN_SMTP_USER_NAME, SENDCLEAN_FROM_EMAIL.');
    }

    const localName = normalizedEmail.split('@')[0] || 'Client';
    const payload = {
        message: {
            to: [{ email: normalizedEmail, name: localName, type: 'to' }],
            html,
            text, // fallback only for clients that do not render HTML
            subject,
            from_email: fromEmail,
            from_name: fromName,
            headers: {
                'X-STes-Autotext': 'no',
                'Auto-Submitted': 'auto-generated',
                'X-Auto-Response-Suppress': 'All'
            }
        },
        owner_id: ownerId,
        token,
        smtp_user_name: smtpUserName
    };

    console.log(`[OTP] channel=email event=template template=html_v2 to=${maskEmail(normalizedEmail)}`);

    const response = await sendHttpRequest(apiUrl, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(JSON.stringify(payload))
        }
    }, JSON.stringify(payload));

    let parsed = {};
    try {
        parsed = response.body ? JSON.parse(response.body) : {};
    } catch (_e) {
        parsed = {};
    }

    const statusText = String(parsed.status || '').toLowerCase();
    if (response.statusCode < 200 || response.statusCode >= 300 || !['queued', 'success'].includes(statusText)) {
        throw new Error(parsed.message || `SendClean API failed (HTTP ${response.statusCode})`);
    }
}

async function sendSanctionEmail(email, loanId, letterContent) {
    const normalizedEmail = String(email || '').trim().toLowerCase();
    if (!EMAIL_REGEX.test(normalizedEmail)) {
        throw new Error(`Invalid sanction email address for loan ${loanId}`);
    }
    const apiUrl = String(process.env.SENDCLEAN_API_URL || '').trim();
    const ownerId = String(process.env.SENDCLEAN_OWNER_ID || '').trim();
    const token = String(process.env.SENDCLEAN_TOKEN || '').trim();
    const smtpHost = String(process.env.SMTP_HOST || '').trim();
    const smtpPort = Number(process.env.SMTP_PORT || 587);
    const smtpPass = String(process.env.SMTP_PASS || '').trim();
    const smtpUserName = String(process.env.SENDCLEAN_SMTP_USER_NAME || process.env.SMTP_USER || '').trim();
    const fromEmail = String(process.env.SENDCLEAN_FROM_EMAIL || process.env.SMTP_FROM || '').trim();
    const fromName = String(process.env.SENDCLEAN_FROM_NAME || 'Finncube').trim();
    const html = String(letterContent?.html || '').trim();
    const text = String(letterContent?.text || `Your Finncube loan sanction letter. Loan ID: ${loanId}`).trim();

    const localName = normalizedEmail.split('@')[0] || 'Client';
    let generatedPdf = null;
    let generatedDocx = null;
    let signedPdf = null;

    try {
        generatedDocx = await createSanctionLetterDocx(html, loanId);
    } catch (error) {
        console.error('DOCX generation failed for sanction letter:', error.message);
    }

    try {
        generatedPdf = await createSanctionLetterPdf({
            ...letterContent,
            email: normalizedEmail
        }, loanId);
    } catch (error) {
        console.error('PDF generation failed for sanction letter:', error.message);
    }

    if (generatedPdf?.pdfPath) {
        try {
            signedPdf = await signSanctionLetterPdfViaSignzy(generatedPdf.pdfPath, {
                loanId,
                customerName: letterContent?.customerName,
                customerEmail: normalizedEmail
            });
        } catch (error) {
            console.error('[SANCTION_EMAIL] Signzy Doc Signer failed, continuing with unsigned PDF:', error.message);
        }
    }

    const signedPdfUrl = String(signedPdf?.signedPdfUrl || '').trim();
    const htmlWithSignedLink = signedPdfUrl
        ? `${html}<p style="margin-top:16px;font-size:14px;">Signed sanction letter: <a href="${signedPdfUrl}">${signedPdfUrl}</a></p>`
        : html;
    const textWithSignedLink = signedPdfUrl
        ? `${text}\n\nSigned sanction letter: ${signedPdfUrl}`
        : text;

    const attachments = [];
    if (signedPdf?.signedPdfUrl) {
        attachments.push({
            filename: `loan-sanction-letter-${loanId}-signed.pdf`,
            href: signedPdf.signedPdfUrl,
            contentType: 'application/pdf'
        });
    } else if (generatedPdf?.pdfPath) {
        attachments.push({
            filename: path.basename(generatedPdf.pdfPath),
            path: generatedPdf.pdfPath,
            contentType: 'application/pdf'
        });
    } else {
        attachments.push({
            filename: `loan-sanction-letter-${loanId}.html`,
            content: html,
            contentType: 'text/html; charset=utf-8'
        });
    }

    if (generatedDocx?.docxPath) {
        attachments.push({
            filename: path.basename(generatedDocx.docxPath),
            path: generatedDocx.docxPath,
            contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        });
    }

    const sendViaSendClean = async () => {
        if (!apiUrl || !ownerId || !token || !smtpUserName || !fromEmail) {
            throw new Error('Email delivery is configured as SMTP preferred, SendClean API fallback. SendClean fallback credentials are not configured.');
        }

        const payload = {
            message: {
                to: [{ email: normalizedEmail, name: localName, type: 'to' }],
                html: htmlWithSignedLink,
                text: textWithSignedLink,
                subject: `Loan Sanction Letter - ${loanId}`,
                from_email: fromEmail,
                from_name: fromName,
                headers: {
                    'X-STes-Autotext': 'no'
                }
            },
            owner_id: ownerId,
            token,
            smtp_user_name: smtpUserName
        };

        const response = await sendHttpRequest(apiUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(JSON.stringify(payload))
            }
        }, JSON.stringify(payload));

        let parsed = {};
        try {
            parsed = response.body ? JSON.parse(response.body) : {};
        } catch (_e) {
            parsed = {};
        }

        const statusText = String(parsed.status || '').toLowerCase();
        if (response.statusCode < 200 || response.statusCode >= 300 || !['queued', 'success'].includes(statusText)) {
            throw new Error(parsed.message || `SendClean API failed (HTTP ${response.statusCode})`);
        }
    };

    if (smtpHost && smtpPort && smtpUserName && smtpPass && fromEmail) {
        try {
            const transport = nodemailer.createTransport({
                host: smtpHost,
                port: smtpPort,
                secure: smtpPort === 465,
                auth: {
                    user: smtpUserName,
                    pass: smtpPass
                }
            });

            await transport.sendMail({
                from: `"${fromName}" <${fromEmail}>`,
                to: normalizedEmail,
                subject: `Loan Sanction Letter - ${loanId}`,
                text: textWithSignedLink,
                html: htmlWithSignedLink,
                attachments
            });
            await cleanupTemporaryFiles([generatedPdf?.tempDir, generatedDocx?.tempDir]);
            return;
        } catch (smtpError) {
            console.error('[SANCTION_EMAIL] SMTP send failed, trying SendClean fallback:', smtpError.message);
        }
    }

    try {
        await sendViaSendClean();
    } finally {
        await cleanupTemporaryFiles([generatedPdf?.tempDir, generatedDocx?.tempDir]);
    }
}

function buildVoucherEmailHtml({ customerName, loanId, orderId, vouchers = [], brandTitle, amount, requestId }) {
    const safeCustomerName = escapeHtml(customerName || 'Customer');
    const safeLoanId = escapeHtml(loanId || '--');
    const safeOrderId = escapeHtml(orderId || '--');
    const safeBrandTitle = escapeHtml(brandTitle || 'Gift Voucher');
    const safeRequestId = escapeHtml(requestId || '--');
    const totalAmount = toCurrency(amount || vouchers.reduce((sum, voucher) => sum + Number(voucher?.amount || 0), 0));
    const vouchersHtml = vouchers.map((voucher, index) => `
        <tr>
            <td style="padding:10px;border:1px solid #e2e8f0;">${index + 1}</td>
            <td style="padding:10px;border:1px solid #e2e8f0;">${escapeHtml(voucher.cardType || '--')}</td>
            <td style="padding:10px;border:1px solid #e2e8f0;">${escapeHtml(voucher.cardNumber || '--')}</td>
            <td style="padding:10px;border:1px solid #e2e8f0;">${escapeHtml(voucher.cardPin || '--')}</td>
            <td style="padding:10px;border:1px solid #e2e8f0;">${escapeHtml(voucher.validTill || '--')}</td>
            <td style="padding:10px;border:1px solid #e2e8f0;text-align:right;">${toCurrency(voucher.amount || 0)}</td>
        </tr>
    `).join('');

    return `
        <div style="margin:0;padding:24px;background:#f8fafc;font-family:Arial,sans-serif;color:#0f172a;">
            <div style="max-width:760px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:18px;overflow:hidden;">
                <div style="padding:24px 28px;background:linear-gradient(135deg,#0f766e,#0f172a);color:#ffffff;">
                    <div style="font-size:12px;letter-spacing:1.6px;text-transform:uppercase;opacity:.8;">Voucher Delivery</div>
                    <h2 style="margin:10px 0 6px;font-size:26px;line-height:1.2;">Your ${safeBrandTitle} voucher is ready</h2>
                    <p style="margin:0;font-size:14px;line-height:1.6;opacity:.92;">Loan ID ${safeLoanId} | Order ID ${safeOrderId}</p>
                </div>
                <div style="padding:28px;">
                    <p style="margin:0 0 16px;font-size:15px;line-height:1.7;">Hi ${safeCustomerName},</p>
                    <p style="margin:0 0 18px;font-size:15px;line-height:1.7;">Your loan-linked voucher order has been completed successfully. Please find the voucher details below and keep them secure.</p>
                    <div style="margin:0 0 18px;padding:16px;border-radius:14px;background:#f8fafc;border:1px solid #e2e8f0;">
                        <div style="font-size:13px;color:#475569;">Brand</div>
                        <div style="font-size:18px;font-weight:700;margin:4px 0 10px;">${safeBrandTitle}</div>
                        <div style="font-size:13px;color:#475569;">Total Voucher Value</div>
                        <div style="font-size:22px;font-weight:700;color:#0f766e;margin-top:4px;">${totalAmount}</div>
                    </div>
                    <table style="width:100%;border-collapse:collapse;font-size:14px;">
                        <thead>
                            <tr style="background:#f8fafc;">
                                <th style="padding:10px;border:1px solid #e2e8f0;text-align:left;">#</th>
                                <th style="padding:10px;border:1px solid #e2e8f0;text-align:left;">Type</th>
                                <th style="padding:10px;border:1px solid #e2e8f0;text-align:left;">Card Number</th>
                                <th style="padding:10px;border:1px solid #e2e8f0;text-align:left;">PIN</th>
                                <th style="padding:10px;border:1px solid #e2e8f0;text-align:left;">Valid Till</th>
                                <th style="padding:10px;border:1px solid #e2e8f0;text-align:right;">Amount</th>
                            </tr>
                        </thead>
                        <tbody>${vouchersHtml}</tbody>
                    </table>
                    <p style="margin:18px 0 0;font-size:12px;line-height:1.6;color:#64748b;">Tracking Request ID: ${safeRequestId}</p>
                </div>
            </div>
        </div>
    `;
}

function buildVoucherEmailText({ customerName, loanId, orderId, vouchers = [], brandTitle, amount, requestId }) {
    const lines = [
        `Hi ${customerName || 'Customer'},`,
        '',
        `Your ${brandTitle || 'gift voucher'} order has been completed successfully.`,
        `Loan ID: ${loanId || '--'}`,
        `Order ID: ${orderId || '--'}`,
        `Total Voucher Value: ${toCurrency(amount || vouchers.reduce((sum, voucher) => sum + Number(voucher?.amount || 0), 0))}`,
        '',
        'Voucher details:'
    ];

    vouchers.forEach((voucher, index) => {
        lines.push(
            `${index + 1}. Amount: ${toCurrency(voucher.amount || 0)}, Card Number: ${voucher.cardNumber || '--'}, PIN: ${voucher.cardPin || '--'}, Valid Till: ${voucher.validTill || '--'}`
        );
    });

    lines.push('', `Tracking Request ID: ${requestId || '--'}`);
    return lines.join('\n');
}

async function sendVoucherEmail({ email, customerName, loanId, orderId, vouchers = [], brandTitle, amount, requestId }) {
    const normalizedEmail = String(email || '').trim().toLowerCase();
    if (!EMAIL_REGEX.test(normalizedEmail)) {
        throw new Error(`Invalid voucher email address for loan ${loanId}`);
    }

    const smtpHost = String(process.env.SMTP_HOST || '').trim();
    const smtpPort = Number(process.env.SMTP_PORT || 587);
    const smtpPass = String(process.env.SMTP_PASS || '').trim();
    const smtpUserName = String(process.env.SENDCLEAN_SMTP_USER_NAME || process.env.SMTP_USER || '').trim();
    const fromEmail = String(process.env.SENDCLEAN_FROM_EMAIL || process.env.SMTP_FROM || '').trim();
    const fromName = HUBBLE_EMAIL_FROM_NAME;

    if (!smtpHost || !smtpPort || !smtpUserName || !smtpPass || !fromEmail) {
        throw new Error('SMTP is not configured for voucher delivery');
    }

    const subject = `${brandTitle || 'Gift Voucher'} details for loan ${loanId}`;
    const html = buildVoucherEmailHtml({ customerName, loanId, orderId, vouchers, brandTitle, amount, requestId });
    const text = buildVoucherEmailText({ customerName, loanId, orderId, vouchers, brandTitle, amount, requestId });
    const transport = nodemailer.createTransport({
        host: smtpHost,
        port: smtpPort,
        secure: smtpPort === 465,
        auth: {
            user: smtpUserName,
            pass: smtpPass
        }
    });

    await transport.sendMail({
        from: `"${fromName}" <${fromEmail}>`,
        to: normalizedEmail,
        subject,
        text,
        html
    });
}

function isSignzyDocSignerEnabled() {
    return Boolean(
        SIGNZY_DOC_SIGNER_AUTH_TOKEN &&
        SIGNZY_DOC_SIGNER_LOGO_URL &&
        SIGNZY_DOC_SIGNER_SIGNER_NAME &&
        SIGNZY_DOC_SIGNER_SIGNER_DESIGNATION
    );
}

function buildSignzyDocSignerPayload(pdfBase64, context = {}) {
    const pageNo = SIGNZY_DOC_SIGNER_PAGE_NO.toUpperCase() === 'LAST'
        ? 'LAST'
        : SIGNZY_DOC_SIGNER_PAGE_NO.toUpperCase() === 'ALL'
            ? 'ALL'
            : parseInteger(SIGNZY_DOC_SIGNER_PAGE_NO, 1);
    const signaturePosition = String(SIGNZY_DOC_SIGNER_SIGNATURE_POSITION || 'BOTTOMRIGHT').trim().toUpperCase();
    const signature = {
        pageNo: [pageNo],
        signaturePosition: [signaturePosition],
        height: SIGNZY_DOC_SIGNER_HEIGHT,
        width: SIGNZY_DOC_SIGNER_WIDTH
    };

    if (signaturePosition === 'CUSTOMIZE') {
        signature.xCoordinate = [SIGNZY_DOC_SIGNER_X];
        signature.yCoordinate = [SIGNZY_DOC_SIGNER_Y];
    }

    const payload = {
        pdf: pdfBase64,
        signatureOptions: SIGNZY_DOC_SIGNER_SIGNATURE_OPTION,
        certificateId: '',
        signatures: [signature],
        logoUrl: SIGNZY_DOC_SIGNER_LOGO_URL,
        fileTtl: SIGNZY_DOC_SIGNER_FILE_TTL
    };

    if (SIGNZY_DOC_SIGNER_SIGNATURE_OPTION === 'docSignerClass3') {
        payload.reason = String(context.reason || SIGNZY_DOC_SIGNER_REASON || 'Loan Sanction Letter').slice(0, 250);
        payload.location = String(context.location || SIGNZY_DOC_SIGNER_LOCATION || 'Bangalore').slice(0, 250);
    }

    return payload;
}

const SIGNZY_SIGNATURE_POSITIONS = new Set([
    'TOPLEFT',
    'TOPCENTER',
    'TOPRIGHT',
    'MIDDLELEFT',
    'MIDDLECENTER',
    'MIDDLERIGHT',
    'BOTTOMLEFT',
    'BOTTOMCENTER',
    'BOTTOMRIGHT',
    'CUSTOMIZE'
]);

function createApiError(statusCode, message, details = null) {
    const error = new Error(message);
    error.statusCode = statusCode;
    if (details !== null) {
        error.details = details;
    }
    return error;
}

function normalizePdfInput(pdfValue) {
    const raw = String(pdfValue || '').trim();
    if (!raw) {
        throw createApiError(400, 'pdf is required');
    }

    if (/^https?:\/\//i.test(raw)) {
        return raw;
    }

    const dataUrlMatch = raw.match(/^data:application\/pdf;base64,(.+)$/i);
    const normalized = (dataUrlMatch ? dataUrlMatch[1] : raw).replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/=]+$/.test(normalized)) {
        throw createApiError(400, 'pdf must be a public URL or base64 encoded PDF');
    }

    return normalized;
}

function normalizeSignzyPageValue(value, fallbackValue) {
    const raw = String(value == null ? fallbackValue : value).trim();
    if (!raw) return fallbackValue;

    const upper = raw.toUpperCase();
    if (upper === 'LAST' || upper === 'ALL') {
        return upper;
    }

    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        throw createApiError(400, 'pageNo must contain positive page numbers, LAST, or ALL');
    }

    return parsed;
}

function normalizeSignzySignatures(signaturesInput) {
    const fallbackPage = SIGNZY_DOC_SIGNER_PAGE_NO.toUpperCase() === 'LAST'
        ? 'LAST'
        : SIGNZY_DOC_SIGNER_PAGE_NO.toUpperCase() === 'ALL'
            ? 'ALL'
            : parseInteger(SIGNZY_DOC_SIGNER_PAGE_NO, 1);
    const fallbackPosition = String(SIGNZY_DOC_SIGNER_SIGNATURE_POSITION || 'BOTTOMRIGHT').trim().toUpperCase();
    const defaults = [{
        pageNo: [fallbackPage],
        signaturePosition: [fallbackPosition],
        height: SIGNZY_DOC_SIGNER_HEIGHT,
        width: SIGNZY_DOC_SIGNER_WIDTH,
        ...(fallbackPosition === 'CUSTOMIZE'
            ? {
                xCoordinate: [SIGNZY_DOC_SIGNER_X],
                yCoordinate: [SIGNZY_DOC_SIGNER_Y]
            }
            : {})
    }];
    const source = Array.isArray(signaturesInput) && signaturesInput.length ? signaturesInput : defaults;

    return source.map((item, index) => {
        const pagesSource = Array.isArray(item?.pageNo) && item.pageNo.length ? item.pageNo : defaults[0].pageNo;
        const positionSource = Array.isArray(item?.signaturePosition) && item.signaturePosition.length
            ? item.signaturePosition[0]
            : defaults[0].signaturePosition[0];
        const signaturePosition = String(positionSource || '').trim().toUpperCase();
        if (!SIGNZY_SIGNATURE_POSITIONS.has(signaturePosition)) {
            throw createApiError(400, `signatures[${index}].signaturePosition is invalid`);
        }

        const signature = {
            pageNo: pagesSource.map((page) => normalizeSignzyPageValue(page, fallbackPage)),
            signaturePosition: [signaturePosition],
            height: Math.max(1, parseInteger(item?.height, SIGNZY_DOC_SIGNER_HEIGHT)),
            width: Math.max(1, parseInteger(item?.width, SIGNZY_DOC_SIGNER_WIDTH))
        };

        if (signaturePosition === 'CUSTOMIZE') {
            const xCoordinates = Array.isArray(item?.xCoordinate) && item.xCoordinate.length ? item.xCoordinate : [SIGNZY_DOC_SIGNER_X];
            const yCoordinates = Array.isArray(item?.yCoordinate) && item.yCoordinate.length ? item.yCoordinate : [SIGNZY_DOC_SIGNER_Y];
            signature.xCoordinate = xCoordinates.map((value) => parseInteger(value, SIGNZY_DOC_SIGNER_X));
            signature.yCoordinate = yCoordinates.map((value) => parseInteger(value, SIGNZY_DOC_SIGNER_Y));
        }

        return signature;
    });
}

function buildGenericSignzyDocSignerPayload(input = {}) {
    const signatureOptions = String(input.signatureOptions || SIGNZY_DOC_SIGNER_SIGNATURE_OPTION || 'docSignerClass3').trim();
    const logoUrl = String(input.logoUrl || SIGNZY_DOC_SIGNER_LOGO_URL || '').trim();
    const fileTtl = String(input.fileTtl || SIGNZY_DOC_SIGNER_FILE_TTL || '2 days').trim();
    const pdf = normalizePdfInput(input.pdf);

    if (!logoUrl) {
        throw createApiError(400, 'logoUrl is required');
    }

    const payload = {
        pdf,
        signatureOptions,
        signatures: normalizeSignzySignatures(input.signatures),
        logoUrl,
        fileTtl
    };

    if (signatureOptions === 'docSignerClass3') {
        payload.reason = String(input.reason || SIGNZY_DOC_SIGNER_REASON || 'Loan Agreement').trim().slice(0, 250);
        payload.location = String(input.location || SIGNZY_DOC_SIGNER_LOCATION || 'Delhi').trim().slice(0, 250);
    }

    return payload;
}

async function callSignzyJsonApi(url, payload, authToken = SIGNZY_DOC_SIGNER_AUTH_TOKEN) {
    const token = String(authToken || '').trim();
    if (!token) {
        throw createApiError(500, 'SIGNZY auth token is not configured');
    }

    const serializedPayload = JSON.stringify(payload);
    const response = await sendHttpRequest(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': token,
            'Content-Length': Buffer.byteLength(serializedPayload)
        }
    }, serializedPayload);

    let parsed = {};
    try {
        parsed = response.body ? JSON.parse(response.body) : {};
    } catch (_error) {
        parsed = {};
    }

    if (response.statusCode < 200 || response.statusCode >= 300) {
        const message = parsed.message || parsed.error || `Signzy API failed (HTTP ${response.statusCode})`;
        const statusCode = [400, 401, 409].includes(response.statusCode) ? response.statusCode : 502;
        throw createApiError(statusCode, message, {
            upstreamStatus: response.statusCode,
            upstreamResponse: parsed
        });
    }

    return parsed;
}

async function signPdfViaSignzy(input = {}) {
    const payload = buildGenericSignzyDocSignerPayload(input);
    payload.certificateId = await resolveSignzyCertificateId(input);
    const parsed = await callSignzyJsonApi(SIGNZY_DOC_SIGNER_URL, payload, input.authorizationToken || SIGNZY_DOC_SIGNER_AUTH_TOKEN);
    const signedPdfUrl = String(parsed.signedPdf || '').trim();

    if (!signedPdfUrl) {
        throw createApiError(502, 'Signzy response did not include signedPdf', parsed);
    }

    return {
        signedPdf: signedPdfUrl,
        certificateId: payload.certificateId,
        signatureOptions: parsed.signatureOptions || payload.signatureOptions,
        pdf: parsed.pdf || payload.pdf,
        raw: parsed
    };
}

async function createSignzyDocSignCertificate(input = {}) {
    const signatureOptions = String(input.signatureOptions || SIGNZY_DOC_SIGNER_SIGNATURE_OPTION || 'docSignerClass3').trim();
    const signerName = String(input.signerName || '').trim();
    const signerDesignation = String(input.signerDesignation || '').trim();
    const certificateType = String(input.certificateType || 'ORG').trim().toUpperCase();
    const reason = String(input.reason || SIGNZY_DOC_SIGNER_REASON || 'Loan Agreement Signing').trim();
    const location = String(input.location || SIGNZY_DOC_SIGNER_LOCATION || 'Delhi').trim();

    if (!signerName) {
        throw createApiError(400, 'signerName is required');
    }
    if (!signerDesignation) {
        throw createApiError(400, 'signerDesignation is required');
    }

    const payload = {
        signatureOptions,
        signerName,
        signerDesignation,
        certificateType,
        reason,
        location
    };

    const parsed = await callSignzyJsonApi(
        SIGNZY_UPLOAD_DOC_SIGN_CONFIG_URL,
        payload,
        input.authorizationToken || SIGNZY_DOC_SIGNER_AUTH_TOKEN
    );
    const certificateId = String(parsed.certificateId || '').trim();

    if (!certificateId) {
        throw createApiError(502, 'Signzy response did not include certificateId', parsed);
    }

    return {
        certificateId,
        raw: parsed
    };
}

async function resolveSignzyCertificateId(input = {}) {
    const explicitCertificateId = String(input.certificateId || '').trim();
    if (explicitCertificateId) {
        return explicitCertificateId;
    }

    const signerName = String(input.signerName || input.certificateConfig?.signerName || SIGNZY_DOC_SIGNER_SIGNER_NAME || '').trim();
    const signerDesignation = String(input.signerDesignation || input.certificateConfig?.signerDesignation || SIGNZY_DOC_SIGNER_SIGNER_DESIGNATION || '').trim();
    const certificateType = String(input.certificateType || input.certificateConfig?.certificateType || SIGNZY_DOC_SIGNER_CERTIFICATE_TYPE || 'ORG').trim().toUpperCase();
    const signatureOptions = String(input.signatureOptions || input.certificateConfig?.signatureOptions || SIGNZY_DOC_SIGNER_SIGNATURE_OPTION || 'docSignerClass3').trim();
    const reason = String(input.certificateReason || input.certificateConfig?.reason || input.reason || SIGNZY_DOC_SIGNER_REASON || 'Loan Agreement Signing').trim();
    const location = String(input.certificateLocation || input.certificateConfig?.location || input.location || SIGNZY_DOC_SIGNER_LOCATION || 'Delhi').trim();

    if (!signerName || !signerDesignation) {
        throw createApiError(400, 'certificateId is required unless signerName and signerDesignation are provided');
    }

    const result = await createSignzyDocSignCertificate({
        signatureOptions,
        signerName,
        signerDesignation,
        certificateType,
        reason,
        location,
        authorizationToken: input.authorizationToken
    });

    return result.certificateId;
}

async function signSanctionLetterPdfViaSignzy(pdfPath, context = {}) {
    if (!isSignzyDocSignerEnabled()) {
        return null;
    }

    const pdfBuffer = await fs.promises.readFile(pdfPath);
    const payload = buildSignzyDocSignerPayload(pdfBuffer.toString('base64'), context);
    const certificateContext = {
        signatureOptions: payload.signatureOptions,
        signerName: SIGNZY_DOC_SIGNER_SIGNER_NAME,
        signerDesignation: SIGNZY_DOC_SIGNER_SIGNER_DESIGNATION,
        certificateType: SIGNZY_DOC_SIGNER_CERTIFICATE_TYPE,
        reason: payload.reason,
        location: payload.location
    };
    payload.certificateId = await resolveSignzyCertificateId(certificateContext);

    try {
        const parsed = await callSignzyJsonApi(SIGNZY_DOC_SIGNER_URL, payload, SIGNZY_DOC_SIGNER_AUTH_TOKEN);
        const signedPdfUrl = String(parsed.signedPdf || '').trim();

        await insertEsignLog(null, {
            endpoint: '/api/esign',
            flowType: 'SANCTION_EMAIL',
            loanId: context.loanId || null,
            userId: context.userId || null,
            mobileNumber: context.customerMobile || null,
            email: context.customerEmail || null,
            customerName: context.customerName || null,
            signerName: certificateContext.signerName,
            signerDesignation: certificateContext.signerDesignation,
            certificateId: payload.certificateId || null,
            providerReferenceId: String(parsed.signzyReferenceId || parsed.referenceId || '').trim() || null,
            requestPayload: payload,
            responsePayload: parsed,
            status: signedPdfUrl ? 'SUCCESS' : 'FAILED',
            reason: signedPdfUrl ? 'Signed PDF generated for sanction email' : 'Signzy response did not include signedPdf'
        });

        console.log('[SANCTION_EMAIL] Signzy Doc Signer success', {
            loanId: context.loanId || null,
            email: context.customerEmail || null
        });

        return {
            signedPdfUrl,
            provider: 'signzy'
        };
    } catch (error) {
        await insertEsignLog(null, {
            endpoint: '/api/esign',
            flowType: 'SANCTION_EMAIL',
            loanId: context.loanId || null,
            userId: context.userId || null,
            mobileNumber: context.customerMobile || null,
            email: context.customerEmail || null,
            customerName: context.customerName || null,
            signerName: certificateContext.signerName,
            signerDesignation: certificateContext.signerDesignation,
            certificateId: payload.certificateId || null,
            requestPayload: payload,
            responsePayload: {
                message: error.message,
                details: error.details || null
            },
            status: 'FAILED',
            reason: error.message
        });
        throw error;
    }
}

function getSanctionRetryDelayMinutes(nextAttemptCount) {
    const multiplier = Math.pow(2, Math.max(0, Number(nextAttemptCount || 1) - 1));
    return Math.min(240, SANCTION_EMAIL_RETRY_BASE_MINUTES * multiplier);
}

async function attemptSanctionEmailForLoan(loanId) {
    const rows = await db.query(
        `SELECT loan_id, email, mobile_number, customer_name, customer_address, date_of_birth, pan_number, aadhaar_last4,
                sanctioned_amount, processing_fee, gst_amount, final_disbursement, tenure_days,
                total_interest_charge, total_repayment_amount, repayment_date, bank_name, account_last4,
                ifsc_code, sanction_letter_html
         FROM loan_journeys
         WHERE loan_id = ?
         LIMIT 1`,
        [loanId]
    );
    if (!rows.length) {
        throw new Error('Loan ID not found');
    }

    const row = rows[0];
    const normalizedEmail = String(row.email || '').trim().toLowerCase();
    if (!normalizedEmail || !EMAIL_REGEX.test(normalizedEmail)) {
        throw new Error('Loan journey email is missing or invalid');
    }

    const letterContent = buildSanctionLetterContent({
        loanId: row.loan_id,
        customerName: row.customer_name,
        customerAddress: row.customer_address,
        dateOfBirth: row.date_of_birth,
        mobile: row.mobile_number,
        email: normalizedEmail,
        panNumber: row.pan_number,
        aadhaarLast4: row.aadhaar_last4,
        bankName: row.bank_name,
        ifscCode: row.ifsc_code,
        accountLast4: row.account_last4,
        sanctionedAmount: row.sanctioned_amount,
        processingFee: row.processing_fee,
        gstAmount: row.gst_amount,
        finalDisbursement: row.final_disbursement,
        tenureDays: row.tenure_days || DEFAULT_TENURE_DAYS
    });

    await sendSanctionEmail(normalizedEmail, row.loan_id, letterContent);
    await db.execute(
        `UPDATE loan_journeys
         SET stage = 'SUMMARY_CONFIRMED', sanction_letter_sent_at = NOW()
         WHERE loan_id = ?`,
        [loanId]
    );

    return row;
}

async function scheduleSanctionEmailRetry(loanId, errorMessage, currentAttemptCount = 0) {
    const nextAttemptCount = Number(currentAttemptCount || 0) + 1;
    const delayMins = getSanctionRetryDelayMinutes(nextAttemptCount);
    const status = nextAttemptCount >= SANCTION_EMAIL_RETRY_MAX_ATTEMPTS ? 'FAILED' : 'PENDING';

    await db.execute(
        `INSERT INTO sanction_email_retry_jobs
         (loan_id, status, attempt_count, next_attempt_at, last_attempt_at, last_error)
         VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL ? MINUTE), NOW(), ?)
         ON DUPLICATE KEY UPDATE
            status = VALUES(status),
            attempt_count = VALUES(attempt_count),
            next_attempt_at = VALUES(next_attempt_at),
            last_attempt_at = VALUES(last_attempt_at),
            last_error = VALUES(last_error)`,
        [loanId, status, nextAttemptCount, delayMins, String(errorMessage || '').slice(0, 4000)]
    );

    return {
        status,
        nextAttemptCount,
        delayMins
    };
}

let sanctionRetryWorkerRunning = false;
async function processSanctionEmailRetryJobs() {
    if (sanctionRetryWorkerRunning) return;
    sanctionRetryWorkerRunning = true;
    try {
        const jobs = await db.query(
            `SELECT id, loan_id, attempt_count
             FROM sanction_email_retry_jobs
             WHERE status = 'PENDING'
               AND next_attempt_at <= NOW()
               AND attempt_count < ?
             ORDER BY next_attempt_at ASC
             LIMIT 10`,
            [SANCTION_EMAIL_RETRY_MAX_ATTEMPTS]
        );

        for (const job of jobs) {
            const loanId = String(job.loan_id || '').trim();
            if (!loanId) continue;

            try {
                await attemptSanctionEmailForLoan(loanId);
                await db.execute(
                    `UPDATE sanction_email_retry_jobs
                     SET status = 'SENT', last_attempt_at = NOW(), last_error = NULL
                     WHERE id = ?`,
                    [job.id]
                );
                console.log('[SANCTION_EMAIL_RETRY] Sent successfully', { loanId, attemptCount: Number(job.attempt_count || 0) + 1 });
            } catch (error) {
                const schedule = await scheduleSanctionEmailRetry(loanId, error.message, Number(job.attempt_count || 0));
                console.error('[SANCTION_EMAIL_RETRY] Attempt failed', {
                    loanId,
                    nextAttemptCount: schedule.nextAttemptCount,
                    status: schedule.status,
                    retryInMins: schedule.delayMins,
                    error: error.message
                });
            }
        }
    } catch (error) {
        console.error('[SANCTION_EMAIL_RETRY] Worker error', error.message);
    } finally {
        sanctionRetryWorkerRunning = false;
    }
}

function normalizeVoucherOrderStatus(status) {
    const normalized = String(status || '').trim().toUpperCase();
    if (!normalized) return 'PENDING';
    if (normalized === 'SUCCESS') return 'SUCCESS';
    if (normalized === 'FAILED') return 'FAILED';
    if (normalized === 'PROCESSING') return 'PROCESSING';
    if (normalized === 'REVERSED') return 'REVERSED';
    if (normalized === 'CANCELLED') return 'CANCELLED';
    return normalized;
}

async function getVoucherOrderByLoanId(loanId) {
    const rows = await queryHubbleDb(
        `SELECT *
         FROM voucher_orders
         WHERE loan_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        [loanId]
    );
    return rows[0] || null;
}

async function getVoucherOrderByReferenceId(referenceId) {
    const rows = await queryHubbleDb(
        `SELECT *
         FROM voucher_orders
         WHERE reference_id = ?
         LIMIT 1`,
        [referenceId]
    );
    return rows[0] || null;
}

async function getVoucherOrderByHubbleOrderId(orderId) {
    const rows = await queryHubbleDb(
        `SELECT *
         FROM voucher_orders
         WHERE hubble_order_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        [orderId]
    );
    return rows[0] || null;
}

async function updateVoucherOrderState(referenceId, details = {}) {
    const vouchers = Array.isArray(details.vouchers) ? details.vouchers : [];
    const normalizedStatus = normalizeVoucherOrderStatus(details.status);
    await executeHubbleDb(
        `UPDATE voucher_orders
         SET hubble_order_id = COALESCE(?, hubble_order_id),
             request_id = COALESCE(?, request_id),
             product_title = COALESCE(?, product_title),
             status = ?,
             voucher_count = ?,
             vouchers_json = ?,
             response_payload = ?,
             next_poll_at = ?,
             last_polled_at = ?,
             poll_attempt_count = COALESCE(?, poll_attempt_count),
             terminal_at = ?,
             updated_at = NOW()
         WHERE reference_id = ?`,
        [
            details.hubbleOrderId || null,
            details.requestId || null,
            details.productTitle || null,
            normalizedStatus,
            vouchers.length,
            JSON.stringify(vouchers),
            JSON.stringify(details.responsePayload || null),
            details.nextPollAt || null,
            details.lastPolledAt || null,
            Number.isFinite(details.pollAttemptCount) ? details.pollAttemptCount : null,
            ['SUCCESS', 'FAILED', 'REVERSED', 'CANCELLED'].includes(normalizedStatus) ? new Date() : null,
            referenceId
        ]
    );
}

async function markVoucherEmailResult(referenceId, { sent = false, errorMessage = null } = {}) {
    await executeHubbleDb(
        `UPDATE voucher_orders
         SET email_sent_at = ?,
             email_error = ?
         WHERE reference_id = ?`,
        [
            sent ? new Date() : null,
            sent ? null : String(errorMessage || '').slice(0, 4000) || null,
            referenceId
        ]
    );
}

async function insertHubbleWebhookLog(req, details = {}) {
    try {
        await executeHubbleDb(
            `INSERT INTO hubble_webhook_logs
             (event_type, hubble_order_id, reference_id, request_id, signature, verified, payload, headers_json, ip_address, user_agent, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                details.eventType || 'ORDER_REACHED_TERMINAL_STATE',
                details.hubbleOrderId || null,
                details.referenceId || null,
                details.requestId || null,
                details.signature || null,
                details.verified ? 1 : 0,
                JSON.stringify(details.payload || {}),
                JSON.stringify(details.headers || {}),
                getClientIp(req) || null,
                String(req.headers['user-agent'] || '').trim() || null,
                details.status || null
            ]
        );
    } catch (error) {
        console.error('[HUBBLE_VOUCHER] webhook log insert failed', error.message);
    }
}

async function upsertHubbleBrandUpdate(payload = {}) {
    const productId = String(payload?.id || '').trim();
    if (!productId) {
        throw new Error('Brand update payload is missing id');
    }

    await executeHubbleDb(
        `INSERT INTO hubble_brand_updates
         (product_id, product_status, denomination_type, denominations_json, amount_restrictions_json, payload)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
            product_status = VALUES(product_status),
            denomination_type = VALUES(denomination_type),
            denominations_json = VALUES(denominations_json),
            amount_restrictions_json = VALUES(amount_restrictions_json),
            payload = VALUES(payload),
            updated_at = CURRENT_TIMESTAMP`,
        [
            productId,
            String(payload?.status || '').trim() || null,
            String(payload?.denominationType || '').trim() || null,
            JSON.stringify(Array.isArray(payload?.denominations) ? payload.denominations : []),
            JSON.stringify(payload?.amountRestrictions || null),
            JSON.stringify(payload || {})
        ]
    );
}

async function insertHubbleWalletAlert(payload = {}) {
    await executeHubbleDb(
        `INSERT INTO hubble_wallet_alerts
         (balance, threshold_amount, payload)
         VALUES (?, ?, ?)`,
        [
            payload?.balance == null ? null : Number(payload.balance),
            payload?.threshold == null ? null : Number(payload.threshold),
            JSON.stringify(payload || {})
        ]
    );
}

async function verifyAndLogHubbleWebhook(req, { eventType, status, hubbleOrderId = null, referenceId = null } = {}) {
    const allowlist = getHubbleWebhookAllowlist();
    const receivedSecret = String(req.headers['x-webhook-secret'] || '').trim();
    const verifiedIp = !allowlist.length || isRequestFromAllowedIp(req, allowlist);
    const verifiedSecret = !HUBBLE_WEBHOOK_SECRET || receivedSecret === HUBBLE_WEBHOOK_SECRET;
    const requestId = String(req.headers['x-request-id'] || '').trim() || null;

    logWebhookAttempt(req, {
        provider: 'hubble',
        endpoint: req.originalUrl || req.url,
        outcome: 'RECEIVED',
        verified: verifiedIp && verifiedSecret,
        reason: !verifiedIp ? 'ip_not_allowed' : (!verifiedSecret ? 'invalid_webhook_secret' : null),
        identifiers: {
            eventType,
            status,
            hubbleOrderId,
            referenceId,
            requestId
        }
    });

    if (!verifiedIp) {
        await insertHubbleWebhookLog(req, {
            eventType,
            hubbleOrderId,
            referenceId,
            requestId,
            signature: receivedSecret || null,
            verified: false,
            payload: req.body || {},
            headers: req.headers || {},
            status: status || 'REJECTED_IP'
        });
        logWebhookAttempt(req, {
            provider: 'hubble',
            endpoint: req.originalUrl || req.url,
            outcome: 'REJECTED',
            verified: false,
            reason: 'ip_not_allowed',
            identifiers: {
                eventType,
                status,
                hubbleOrderId,
                referenceId,
                requestId
            }
        });
        return { ok: false, httpStatus: 403, message: 'Webhook IP not allowed' };
    }

    if (!verifiedSecret) {
        await insertHubbleWebhookLog(req, {
            eventType,
            hubbleOrderId,
            referenceId,
            requestId,
            signature: receivedSecret || null,
            verified: false,
            payload: req.body || {},
            headers: req.headers || {},
            status: status || 'REJECTED_SECRET'
        });
        logWebhookAttempt(req, {
            provider: 'hubble',
            endpoint: req.originalUrl || req.url,
            outcome: 'REJECTED',
            verified: false,
            reason: 'invalid_webhook_secret',
            identifiers: {
                eventType,
                status,
                hubbleOrderId,
                referenceId,
                requestId
            }
        });
        return { ok: false, httpStatus: 401, message: 'Unauthorized webhook' };
    }

    await insertHubbleWebhookLog(req, {
        eventType,
        hubbleOrderId,
        referenceId,
        requestId,
        signature: receivedSecret || null,
        verified: true,
        payload: req.body || {},
        headers: req.headers || {},
        status
    });

    logWebhookAttempt(req, {
        provider: 'hubble',
        endpoint: req.originalUrl || req.url,
        outcome: 'ACCEPTED',
        verified: true,
        identifiers: {
            eventType,
            status,
            hubbleOrderId,
            referenceId,
            requestId
        }
    });

    return { ok: true, requestId };
}

async function deliverVoucherEmailForOrder(orderRow) {
    const vouchers = Array.isArray(orderRow?.vouchers_json)
        ? orderRow.vouchers_json
        : (() => {
            try {
                return JSON.parse(orderRow?.vouchers_json || '[]');
            } catch (_error) {
                return [];
            }
        })();
    const customerDetails = orderRow?.customer_details_json && typeof orderRow.customer_details_json === 'object'
        ? orderRow.customer_details_json
        : (() => {
            try {
                return JSON.parse(orderRow?.customer_details_json || '{}');
            } catch (_error) {
                return {};
            }
        })();

    if (!vouchers.length) {
        throw new Error('Voucher data is not available for email delivery');
    }

    await sendVoucherEmail({
        email: orderRow.email,
        customerName: customerDetails.name || null,
        loanId: orderRow.loan_id,
        orderId: orderRow.hubble_order_id,
        vouchers,
        brandTitle: orderRow.product_title,
        amount: orderRow.amount,
        requestId: orderRow.request_id
    });
}

async function fetchHubbleOrderByReference(referenceId) {
    const { payload, requestId } = await callHubbleApi({
        endpointPath: `/v1/partners/orders/by-reference/${encodeURIComponent(referenceId)}`,
        method: 'GET'
    });
    return { payload, requestId };
}

async function fetchHubbleProducts(query = {}) {
    const params = new URLSearchParams();
    ['q', 'category', 'pageNo', 'limit'].forEach((key) => {
        const value = query[key];
        if (value != null && value !== '') params.set(key, String(value));
    });
    const suffix = params.toString() ? `?${params.toString()}` : '';
    const { payload, requestId } = await callHubbleApi({
        endpointPath: `/v1/partners/products${suffix}`,
        method: 'GET'
    });
    return { payload, requestId };
}

async function fetchHubbleProductById(productId) {
    const { payload, requestId } = await callHubbleApi({
        endpointPath: `/v1/partners/products/${encodeURIComponent(productId)}`,
        method: 'GET'
    });
    return { payload, requestId };
}

async function fetchHubbleWalletBalance() {
    const { payload, requestId } = await callHubbleApi({
        endpointPath: '/v1/partners/wallet/balance',
        method: 'POST'
    });
    return { payload, requestId };
}

async function syncVoucherOrderFromHubble({ voucherOrder, payload, requestId, productTitle } = {}) {
    const normalizedStatus = normalizeVoucherOrderStatus(payload?.status);
    const isTerminal = ['SUCCESS', 'FAILED', 'REVERSED', 'CANCELLED'].includes(normalizedStatus);
    const pollAttempts = Number(voucherOrder?.poll_attempt_count || 0);
    const nextPollAt = normalizedStatus === 'PROCESSING' && !isTerminal
        ? new Date(Date.now() + HUBBLE_ORDER_STATUS_POLL_MS)
        : null;

    await updateVoucherOrderState(voucherOrder.reference_id, {
        hubbleOrderId: String(payload?.id || voucherOrder?.hubble_order_id || '').trim() || null,
        requestId: requestId || voucherOrder?.request_id || null,
        productTitle: productTitle || voucherOrder?.product_title || null,
        status: normalizedStatus,
        vouchers: Array.isArray(payload?.vouchers) ? payload.vouchers : [],
        responsePayload: payload,
        nextPollAt,
        lastPolledAt: new Date(),
        pollAttemptCount: pollAttempts,
        terminalAt: isTerminal ? new Date() : null
    });

    const refreshed = await getVoucherOrderByReferenceId(voucherOrder.reference_id);
    if (normalizedStatus === 'SUCCESS' && refreshed && !refreshed.email_sent_at) {
        try {
            await deliverVoucherEmailForOrder(refreshed);
            await markVoucherEmailResult(voucherOrder.reference_id, { sent: true });
        } catch (emailError) {
            await markVoucherEmailResult(voucherOrder.reference_id, { sent: false, errorMessage: emailError.message });
            console.error('[HUBBLE_VOUCHER] email delivery failed', {
                loanId: refreshed.loan_id,
                referenceId: refreshed.reference_id,
                error: emailError.message
            });
        }
    }

    return refreshed;
}

async function placeHubbleVoucherOrder({
    loan,
    productId,
    productTitle = null,
    amount,
    denominationDetails = [],
    recipientDetails = null,
    customerDetails = null,
    referenceId = null
} = {}) {
    const resolvedReferenceId = String(referenceId || `voucher_${loan.loan_id}_${Date.now()}`).trim();
    const requestPayload = {
        productId,
        referenceId: resolvedReferenceId,
        amount,
        denominationDetails,
        customerDetails: customerDetails || {
            name: loan.customer_name || 'Customer',
            phoneNumber: String(loan.mobile_number || '').trim(),
            email: String(loan.email || '').trim().toLowerCase()
        }
    };

    if (recipientDetails && Object.keys(recipientDetails).length) {
        requestPayload.recipientDetails = recipientDetails;
    }

    await executeHubbleDb(
        `INSERT INTO voucher_orders
         (loan_id, user_id, email, product_id, product_title, reference_id, amount, status, customer_details_json, recipient_details_json, denomination_details_json, request_payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?)`,
        [
            loan.loan_id,
            Number.isFinite(Number(loan.user_id)) ? Number(loan.user_id) : null,
            String(loan.email || '').trim().toLowerCase() || null,
            productId,
            productTitle || null,
            resolvedReferenceId,
            Number(amount || 0),
            JSON.stringify(requestPayload.customerDetails || null),
            JSON.stringify(requestPayload.recipientDetails || null),
            JSON.stringify(denominationDetails || []),
            JSON.stringify(requestPayload)
        ]
    );

    try {
        const { payload, requestId } = await callHubbleApi({
            endpointPath: '/v1/partners/orders',
            method: 'POST',
            body: requestPayload
        });
        const synced = await syncVoucherOrderFromHubble({
            voucherOrder: {
                reference_id: resolvedReferenceId,
                poll_attempt_count: 0,
                product_title: productTitle || null
            },
            payload,
            requestId
        });
        return synced;
    } catch (error) {
        await updateVoucherOrderState(resolvedReferenceId, {
            requestId: error.requestId || null,
            status: 'FAILED',
            vouchers: [],
            responsePayload: error.payload || { message: error.message }
        });
        throw error;
    }
}

let voucherPollingWorkerRunning = false;
async function processVoucherOrderPollingJobs() {
    if (voucherPollingWorkerRunning) return;
    voucherPollingWorkerRunning = true;
    try {
        const jobs = await queryHubbleDb(
            `SELECT *
             FROM voucher_orders
             WHERE status = 'PROCESSING'
               AND next_poll_at IS NOT NULL
               AND next_poll_at <= NOW()
               AND poll_attempt_count < ?
             ORDER BY next_poll_at ASC
             LIMIT 10`,
            [HUBBLE_ORDER_MAX_POLL_ATTEMPTS]
        );

        for (const job of jobs) {
            const createdAt = new Date(job.created_at);
            const ageMinutes = Number.isFinite(createdAt.getTime())
                ? (Date.now() - createdAt.getTime()) / (60 * 1000)
                : 0;

            if (ageMinutes >= HUBBLE_ORDER_MAX_AGE_MINUTES) {
                await updateVoucherOrderState(job.reference_id, {
                    hubbleOrderId: job.hubble_order_id,
                    requestId: job.request_id,
                    productTitle: job.product_title,
                    status: 'FAILED',
                    vouchers: [],
                    responsePayload: {
                        message: 'Marked failed locally after max processing window elapsed'
                    },
                    nextPollAt: null,
                    lastPolledAt: new Date(),
                    pollAttemptCount: Number(job.poll_attempt_count || 0)
                });
                continue;
            }

            try {
                const nextPollAttemptCount = Number(job.poll_attempt_count || 0) + 1;
                const { payload, requestId } = await fetchHubbleOrderByReference(job.reference_id);
                await updateVoucherOrderState(job.reference_id, {
                    hubbleOrderId: String(payload?.id || job.hubble_order_id || '').trim() || null,
                    requestId,
                    productTitle: job.product_title,
                    status: normalizeVoucherOrderStatus(payload?.status),
                    vouchers: Array.isArray(payload?.vouchers) ? payload.vouchers : [],
                    responsePayload: payload,
                    nextPollAt: normalizeVoucherOrderStatus(payload?.status) === 'PROCESSING'
                        ? new Date(Date.now() + HUBBLE_ORDER_STATUS_POLL_MS)
                        : null,
                    lastPolledAt: new Date(),
                    pollAttemptCount: nextPollAttemptCount
                });
                const refreshed = await getVoucherOrderByReferenceId(job.reference_id);
                if (normalizeVoucherOrderStatus(payload?.status) === 'SUCCESS' && refreshed && !refreshed.email_sent_at) {
                    try {
                        await deliverVoucherEmailForOrder(refreshed);
                        await markVoucherEmailResult(job.reference_id, { sent: true });
                    } catch (emailError) {
                        await markVoucherEmailResult(job.reference_id, { sent: false, errorMessage: emailError.message });
                    }
                }
            } catch (error) {
                console.error('[HUBBLE_VOUCHER] polling failed', {
                    referenceId: job.reference_id,
                    error: error.message
                });
            }
        }
    } catch (error) {
        console.error('[HUBBLE_VOUCHER] polling worker error', error.message);
    } finally {
        voucherPollingWorkerRunning = false;
    }
}

const safeLikeValue = (value) => `%${String(value || '').trim()}%`;

const getClientIp = (req) => {
    const xForwardedFor = req.headers['x-forwarded-for'];
    if (xForwardedFor) return String(xForwardedFor).split(',')[0].trim();
    return req.ip || req.connection?.remoteAddress || null;
};

const normalizeAuditPan = (value) => {
    const normalized = normalizePan(value || '');
    return normalized || null;
};

async function insertUserPanAuditLog(req, details = {}) {
    try {
        await db.execute(
            `INSERT INTO user_pan_audit_logs
             (user_id, mobile_number, route_path, action, old_pan_number, new_pan_number, attempted_pan_number, reason, request_payload, ip_address, user_agent)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                details.userId || null,
                details.mobileNumber || null,
                details.routePath || req?.originalUrl || req?.path || null,
                details.action || null,
                normalizeAuditPan(details.oldPanNumber),
                normalizeAuditPan(details.newPanNumber),
                normalizeAuditPan(details.attemptedPanNumber),
                details.reason || null,
                details.requestPayload == null ? null : JSON.stringify(details.requestPayload),
                details.ipAddress || (req ? getClientIp(req) : null),
                String(details.userAgent || req?.headers?.['user-agent'] || '').slice(0, 500)
            ]
        );
    } catch (error) {
        console.error('User PAN Audit Log Error:', error.message);
    }
}

async function updateUserRecordSafely(userId, fieldMap = {}, { req = null, reason = '', requestPayload = null } = {}) {
    if (!userId || !fieldMap || typeof fieldMap !== 'object') {
        return { updated: false, blockedPanOverwrite: false };
    }

    const existingRows = await db.query(
        `SELECT id, mobile_number, pan_number
         FROM users
         WHERE id = ?
         LIMIT 1`,
        [userId]
    );
    const existingUser = existingRows[0] || null;
    if (!existingUser) {
        return { updated: false, blockedPanOverwrite: false };
    }

    const setClauses = [];
    const values = [];
    let blockedPanOverwrite = false;
    let nextPanNumber = normalizeAuditPan(existingUser.pan_number);
    const attemptedPanNumber = Object.prototype.hasOwnProperty.call(fieldMap, 'pan_number')
        ? normalizeAuditPan(fieldMap.pan_number)
        : null;

    for (const [field, rawValue] of Object.entries(fieldMap)) {
        if (typeof rawValue === 'undefined') continue;

        if (field === 'pan_number') {
            const existingPanNumber = normalizeAuditPan(existingUser.pan_number);
            const normalizedIncomingPan = normalizeAuditPan(rawValue);

            if (!normalizedIncomingPan) {
                if (existingPanNumber) {
                    blockedPanOverwrite = true;
                    await insertUserPanAuditLog(req, {
                        userId,
                        mobileNumber: existingUser.mobile_number,
                        action: 'BLOCKED_CLEAR',
                        oldPanNumber: existingPanNumber,
                        newPanNumber: existingPanNumber,
                        attemptedPanNumber: rawValue,
                        reason: reason || 'Attempted to overwrite an existing PAN with an empty value',
                        requestPayload
                    });
                }
                continue;
            }

            nextPanNumber = normalizedIncomingPan;
            setClauses.push(`${field} = ?`);
            values.push(normalizedIncomingPan);
            continue;
        }

        setClauses.push(`${field} = ?`);
        values.push(rawValue);
    }

    if (!setClauses.length) {
        return { updated: false, blockedPanOverwrite };
    }

    values.push(userId);
    await db.execute(
        `UPDATE users
         SET ${setClauses.join(', ')}
         WHERE id = ?`,
        values
    );

    const previousPanNumber = normalizeAuditPan(existingUser.pan_number);
    if (attemptedPanNumber || previousPanNumber !== nextPanNumber) {
        await insertUserPanAuditLog(req, {
            userId,
            mobileNumber: existingUser.mobile_number,
            action: previousPanNumber === nextPanNumber ? 'NO_CHANGE' : 'UPDATED',
            oldPanNumber: previousPanNumber,
            newPanNumber: nextPanNumber,
            attemptedPanNumber,
            reason: reason || 'User record updated',
            requestPayload
        });
    }

    return { updated: true, blockedPanOverwrite };
}

const getRequestOrigin = (req) => {
    const explicit = String(process.env.PUBLIC_APP_BASE_URL || process.env.REACT_APP_API_BASE_URL || '').trim();
    if (explicit) {
        try {
            return new URL(explicit).origin;
        } catch (_error) {
            // Ignore malformed explicit origin and fall back to request headers.
        }
    }

    const protoHeader = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const hostHeader = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const protocol = protoHeader || req.protocol || 'https';
    if (!hostHeader) return null;
    return `${protocol}://${hostHeader}`;
};

const buildCamsConsentCallbackUrl = (req, redirectTarget) => {
    const origin = getRequestOrigin(req);
    if (!origin) return String(redirectTarget || '').trim() || null;

    const callbackUrl = new URL('/api/webhooks/cams-consent-callback', origin);
    const normalizedRedirectTarget = String(redirectTarget || '').trim();
    if (normalizedRedirectTarget) {
        callbackUrl.searchParams.set('redirectTarget', normalizedRedirectTarget);
    }
    return callbackUrl.toString();
};

const hasStoredConsentHandleMatch = (session, value) => {
    const needle = String(value || '').trim();
    if (!needle) return false;

    const rawConsentHandles = session?.response_payload?.consentHandle
        || session?.response_payload?.consent_handle
        || session?.analysis_payload?.providerConsentHandles
        || null;

    if (Array.isArray(rawConsentHandles)) {
        return rawConsentHandles.some((entry) => String(entry || '').trim() === needle);
    }

    return String(rawConsentHandles || '')
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean)
        .includes(needle);
};

const shouldReuseFinduitSession = (session) => {
    if (!session?.id) return false;
    if (!isReusableFinduitConsentStatus(session.last_event_status || session.status)) return false;

    const redirectUrl = String(session.redirect_url || '').trim();
    if (!redirectUrl) return false;

    const status = String(session.last_event_status || session.status || '').trim().toUpperCase();
    const hasConsentId = Boolean(String(session.consent_id || '').trim());
    const hasCallbackRedirect = redirectUrl.includes('/api/webhooks/cams-consent-callback');
    const isPreConsentState = !hasConsentId && (!status || ['PENDING', 'CONSENT', 'CONSENT_PENDING', 'CONSENT_CREATED'].includes(status));

    if (isPreConsentState && !hasCallbackRedirect) {
        return false;
    }

    return true;
};

const maskMobile = (mobile) => {
    const digits = String(mobile || '').replace(/\D/g, '');
    if (digits.length < 10) return 'unknown';
    return `${digits.slice(0, 2)}******${digits.slice(-2)}`;
};

const maskEmail = (email) => {
    const value = String(email || '').trim().toLowerCase();
    const [localPart, domain = ''] = value.split('@');
    if (!localPart || !domain) return 'unknown';
    const visible = localPart.length <= 2 ? localPart[0] || '*' : `${localPart[0]}${'*'.repeat(Math.max(1, localPart.length - 2))}${localPart.slice(-1)}`;
    return `${visible}@${domain}`;
};

const maskAccountNumber = (value) => {
    const digits = String(value || '').replace(/\D/g, '');
    if (!digits) return 'unknown';
    if (digits.length <= 4) return `****${digits}`;
    return `${'*'.repeat(Math.max(4, digits.length - 4))}${digits.slice(-4)}`;
};

const maskIfscCode = (value) => {
    const ifsc = String(value || '').trim().toUpperCase();
    if (!ifsc) return 'unknown';
    if (ifsc.length <= 4) return `${ifsc}***`;
    return `${ifsc.slice(0, 4)}***${ifsc.slice(-2)}`;
};

const logOtpEvent = (channel, event, context = {}) => {
    const ip = context.ip || 'unknown';
    const target = channel === 'sms' ? maskMobile(context.mobile) : maskEmail(context.email);
    const purpose = context.purpose ? ` purpose=${context.purpose}` : '';
    const reason = context.reason ? ` reason=${context.reason}` : '';
    console.log(`[OTP] channel=${channel} event=${event} target=${target} ip=${ip}${purpose}${reason}`);
};

const logBankVerificationEvent = (event, context = {}) => {
    const ip = context.ip || 'unknown';
    const mobile = String(context.mobile || 'unknown').trim() || 'unknown';
    const account = String(context.accountNumber || 'unknown').trim() || 'unknown';
    const ifsc = String(context.ifscCode || 'unknown').trim().toUpperCase() || 'unknown';
    const reason = context.reason ? ` reason=${context.reason}` : '';
    const httpStatus = context.httpStatus ? ` http=${context.httpStatus}` : '';
    console.log(`[BANK_VERIFICATION] event=${event} mobile=${mobile} account=${account} ifsc=${ifsc} ip=${ip}${httpStatus}${reason}`);
};

const logBankVerificationDetails = (label, details = {}) => {
    console.log(`[BANK_VERIFICATION_DETAILS] ${label}`);
    console.dir(details, { depth: null, colors: false });
};

const insertBankVerificationLog = async (req, details = {}) => {
    try {
        await db.execute(
            `INSERT INTO bank_verification_logs
             (mobile_number, beneficiary_name, account_last4, ifsc_code, request_payload, response_payload, verification_status, reason, provider_reference_id, ip_address, user_agent)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                details.mobileNumber || null,
                details.beneficiaryName || null,
                details.accountLast4 || null,
                details.ifscCode || null,
                JSON.stringify(details.requestPayload || {}),
                JSON.stringify(details.responsePayload || {}),
                details.verificationStatus || null,
                details.reason || null,
                details.providerReferenceId || null,
                getClientIp(req),
                String(req?.headers?.['user-agent'] || '').slice(0, 500)
            ]
        );
    } catch (error) {
        console.error('Bank Verification Log Error:', error.message);
    }
};

const getUserByMobile = async (mobile) => {
    const normalizedMobile = String(mobile || '').trim();
    if (!normalizedMobile) return null;
    try {
        const rows = await db.query(
            `SELECT id, full_name, mobile_number, pan_number, email
             FROM users
             WHERE mobile_number = ?
             LIMIT 1`,
            [normalizedMobile]
        );
        return rows[0] || null;
    } catch (error) {
        console.error('User Lookup Error:', error.message);
        return null;
    }
};

const getLatestCamsSalaryProfile = async ({ mobileNumber, panNumber } = {}) => {
    const normalizedMobile = String(mobileNumber || '').trim();
    const normalizedPan = String(panNumber || '').trim().toUpperCase();
    if (!normalizedMobile && !normalizedPan) return null;

    try {
        const conditions = [];
        const params = [];

        if (normalizedMobile) {
            conditions.push(`mobile_number = ?`);
            params.push(normalizedMobile);
        }
        if (normalizedPan) {
            conditions.push(`pan_number = ?`);
            params.push(normalizedPan);
        }

        const rows = await queryWebhookDb(
            `SELECT *
             FROM cams_salary_profiles
             WHERE ${conditions.join(' OR ')}
             ORDER BY created_at DESC, id DESC
             LIMIT 1`,
            params
        );
        if (rows[0]) return rows[0];
        return getLatestCamsSalaryProfileFromWebhookLogs({
            mobileNumber: normalizedMobile,
            panNumber: normalizedPan
        });
    } catch (error) {
        console.error('CAMS Salary Profile Lookup Error:', error.message);
        return getLatestCamsSalaryProfileFromWebhookLogs({
            mobileNumber: normalizedMobile,
            panNumber: normalizedPan
        });
    }
};

const getLatestCamsPushDataRecord = async ({ mobileNumber, panNumber } = {}) => {
    const normalizedMobile = String(mobileNumber || '').trim();
    const normalizedPan = String(panNumber || '').trim().toUpperCase();
    if (!normalizedMobile && !normalizedPan) return null;

    try {
        const conditions = [];
        const params = [];

        if (normalizedMobile) {
            conditions.push(`mobile_number = ?`);
            params.push(normalizedMobile);
            conditions.push(`customer_id LIKE ?`);
            params.push(`${normalizedMobile}@%`);
        }
        if (normalizedPan) {
            conditions.push(`pan = ?`);
            params.push(normalizedPan);
        }

        const rows = await queryWebhookDb(
            `SELECT *
             FROM cams_push_data_records
             WHERE ${conditions.join(' OR ')}
             ORDER BY created_at DESC, id DESC
             LIMIT 1`,
            params
        );

        return rows[0] || null;
    } catch (error) {
        console.error('CAMS Push Data Lookup Error:', error.message);
        return null;
    }
};

const mapSalaryProfileToStoredFinduitItem = (row = {}) => ({
    linkReferenceNumber: `cams-${row.id || row.general_webhook_log_id || row.txnid || row.customer_id || 'profile'}`,
    linkRefNumber: `cams-${row.id || row.general_webhook_log_id || row.txnid || row.customer_id || 'profile'}`,
    maskedAccountNumber: row.account_number_masked || '',
    bank: row.bank_name || '',
    fiType: 'DEPOSIT',
    Profile: {
        Holders: {
            Holder: [
                {
                    name: row.full_name || ''
                }
            ]
        }
    },
    Summary: {
        type: row.account_type || '',
        ifscCode: row.ifsc_code || ''
    },
    camsProfile: {
        salaryAmount: row.salary_amount == null ? null : Number(row.salary_amount),
        latestSalaryAmount: row.latest_salary_amount == null ? null : Number(row.latest_salary_amount),
        latestSalaryDate: row.latest_salary_date || null,
        latestSalaryNarration: row.latest_salary_narration || null,
        salaryCreditCount: Number(row.salary_credit_count || 0),
        accountLast4: row.account_last4 || null,
        mobileNumber: row.mobile_number || null,
        panNumber: row.pan_number || null
    }
});

async function getLatestCamsSalaryProfileFromWebhookLogs({ mobileNumber, panNumber } = {}) {
    const normalizedMobile = String(mobileNumber || '').trim();
    const normalizedPan = String(panNumber || '').trim().toUpperCase();
    if (!normalizedMobile && !normalizedPan) return null;

    try {
        const conditions = [`JSON_UNQUOTE(JSON_EXTRACT(payload, '$.purpose')) = 'Processed_Data'`];
        const params = [];
        const identityClauses = [];

        if (normalizedMobile) {
            identityClauses.push(`JSON_UNQUOTE(JSON_EXTRACT(payload, '$.customerId')) LIKE ?`);
            params.push(`${normalizedMobile}@%`);
        }
        if (normalizedPan) {
            identityClauses.push(`UPPER(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.pan'))) = ?`);
            params.push(normalizedPan);
        }

        if (!identityClauses.length) return null;
        conditions.push(`(${identityClauses.join(' OR ')})`);

        const rows = await queryWebhookDb(
            `SELECT id, source, payload, status, created_at
             FROM general_webhook_logs
             WHERE ${conditions.join(' AND ')}
             ORDER BY created_at DESC, id DESC
             LIMIT 5`,
            params
        );

        for (const row of rows) {
            const payload = parseJsonObject(row.payload) || row.payload;
            if (!payload || typeof payload !== 'object') continue;

            const customerId = String(payload?.customerId || '').trim() || null;
            const derivedMobile = customerId && customerId.includes('@')
                ? String(customerId.split('@')[0] || '').trim() || null
                : null;
            const normalized = {
                purpose: String(payload?.purpose || '').trim() || null,
                consentId: String(payload?.consentid || payload?.consentId || '').trim() || null,
                consentHandle: String(payload?.consentHandle || payload?.sessionId || '').trim() || null,
                clienttxnid: String(payload?.clienttxnid || '').trim() || null,
                txnid: String(payload?.txnid || '').trim() || null,
                customerId,
                mobileNumber: normalizedMobile || derivedMobile,
                maskedAccountNumber: String(payload?.maskedAccountNumber || payload?.dataDetail?.maskedAccountNumber || '').trim() || null,
                accRefNumber: String(payload?.accRefNumber || payload?.dataDetail?.accRefNumber || '').trim() || null,
                timestampUtc: String(payload?.timestamp || '').trim() || null,
                status: String(row.status || '').trim() || null
            };

            const model = buildCamsProcessedDataModel(payload, normalized);
            const salaryProfile = buildCamsSalaryProfile(payload, normalized, model);
            if (!salaryProfile) continue;

            return {
                id: null,
                batch_id: null,
                general_webhook_log_id: row.id,
                cams_webhook_event_id: null,
                source: row.source || null,
                consent_id: salaryProfile.consentId,
                consent_handle: salaryProfile.consentHandle,
                clienttxnid: salaryProfile.clienttxnid,
                txnid: salaryProfile.txnid,
                customer_id: salaryProfile.customerId,
                mobile_number: salaryProfile.mobileNumber,
                pan_number: salaryProfile.panNumber,
                aadhaar_last4: salaryProfile.aadhaarLast4,
                full_name: salaryProfile.fullName,
                bank_name: salaryProfile.bankName,
                account_type: salaryProfile.accountType,
                account_number_masked: salaryProfile.accountNumberMasked,
                account_last4: salaryProfile.accountLast4,
                ifsc_code: salaryProfile.ifscCode,
                salary_amount: salaryProfile.salaryAmount,
                latest_salary_amount: salaryProfile.latestSalaryAmount,
                latest_salary_date: salaryProfile.latestSalaryDate,
                latest_salary_narration: salaryProfile.latestSalaryNarration,
                salary_credit_count: salaryProfile.salaryCreditCount,
                created_at: row.created_at || null
            };
        }
        return null;
    } catch (error) {
        console.error('CAMS Salary Profile Webhook Fallback Error:', error.message);
        return null;
    }
}

const getStoredFinduitFiItems = async ({ mobileNumber, panNumber, consentId, sessionId } = {}) => {
    const conditions = [];
    const params = [];

    const normalizedMobile = String(mobileNumber || '').trim();
    const normalizedPan = String(panNumber || '').trim().toUpperCase();
    const normalizedConsentId = String(consentId || '').trim();
    const normalizedSessionId = String(sessionId || '').trim();

    if (normalizedConsentId) {
        conditions.push(`sp.consent_id = ?`);
        params.push(normalizedConsentId);
    }
    if (normalizedSessionId) {
        conditions.push(`sp.consent_handle = ?`);
        params.push(normalizedSessionId);
    }
    if (normalizedMobile) {
        conditions.push(`sp.mobile_number = ?`);
        params.push(normalizedMobile);
    }
    if (normalizedPan) {
        conditions.push(`sp.pan_number = ?`);
        params.push(normalizedPan);
    }

    if (!conditions.length) return [];

    try {
        const rows = await queryWebhookDb(
            `SELECT sp.*
             FROM cams_salary_profiles sp
             WHERE ${conditions.join(' OR ')}
             ORDER BY sp.created_at DESC, sp.id DESC
             LIMIT 20`,
            params
        );
        if (rows.length) {
            return rows.map((row) => mapSalaryProfileToStoredFinduitItem(row));
        }

        const webhookFallback = await getLatestCamsSalaryProfileFromWebhookLogs({
            mobileNumber: normalizedMobile,
            panNumber: normalizedPan
        });
        return webhookFallback ? [mapSalaryProfileToStoredFinduitItem(webhookFallback)] : [];
    } catch (error) {
        console.error('Stored Finduit FI Item Lookup Error:', error.message);
        const webhookFallback = await getLatestCamsSalaryProfileFromWebhookLogs({
            mobileNumber: normalizedMobile,
            panNumber: normalizedPan
        });
        return webhookFallback ? [mapSalaryProfileToStoredFinduitItem(webhookFallback)] : [];
    }
};

const validateAccountAgainstCamsProfile = async ({ accountNumber, ifscCode, mobileNumber, panNumber } = {}) => {
    const enteredLast4 = getLast4Digits(accountNumber);
    if (!enteredLast4) {
        return { valid: false, reason: 'Entered account number is invalid.' };
    }

    const profile = await getLatestCamsSalaryProfile({ mobileNumber, panNumber });
    if (!profile || !profile.account_last4) {
        return { valid: true, profile: null };
    }

    const expectedLast4 = String(profile.account_last4 || '').trim();
    const expectedIfsc = String(profile.ifsc_code || '').trim().toUpperCase();
    const normalizedIfsc = String(ifscCode || '').trim().toUpperCase();
    const mismatchReasons = [];

    if (expectedLast4 && expectedLast4 !== enteredLast4) {
        mismatchReasons.push(`account number ending with ${expectedLast4}`);
    }

    if (expectedIfsc && normalizedIfsc && expectedIfsc !== normalizedIfsc) {
        mismatchReasons.push(`IFSC ${expectedIfsc}`);
    }

    if (mismatchReasons.length) {
        return {
            valid: false,
            profile,
            reason: `Entered bank details do not match the salary account received from CAMS. Please check the ${mismatchReasons.join(' and ')}.`
        };
    }

    return { valid: true, profile };
};

function sanitizeEsignPayloadForLog(payload = {}) {
    if (!payload || typeof payload !== 'object') return {};

    const sanitized = { ...payload };
    const rawPdf = sanitized.pdf;
    if (typeof rawPdf === 'string' && rawPdf.trim()) {
        const trimmedPdf = rawPdf.trim();
        sanitized.pdf = {
            kind: /^https?:\/\//i.test(trimmedPdf) ? 'url' : 'base64',
            length: trimmedPdf.length
        };
    }

    if (Array.isArray(sanitized.signatures)) {
        sanitized.signatures = sanitized.signatures.map((item) => ({
            pageNo: item?.pageNo || [],
            signaturePosition: item?.signaturePosition || [],
            height: item?.height ?? null,
            width: item?.width ?? null,
            xCoordinate: item?.xCoordinate || null,
            yCoordinate: item?.yCoordinate || null
        }));
    }

    return sanitized;
}

const insertEsignLog = async (req, details = {}) => {
    try {
        await db.execute(
            `INSERT INTO esign_logs
             (endpoint, flow_type, loan_id, user_id, mobile_number, email, customer_name, signer_name, signer_designation, certificate_id, provider_reference_id, request_payload, response_payload, status, reason, ip_address, user_agent)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                details.endpoint || null,
                details.flowType || null,
                details.loanId || null,
                details.userId || null,
                details.mobileNumber || null,
                details.email || null,
                details.customerName || null,
                details.signerName || null,
                details.signerDesignation || null,
                details.certificateId || null,
                details.providerReferenceId || null,
                JSON.stringify(sanitizeEsignPayloadForLog(details.requestPayload || {})),
                JSON.stringify(details.responsePayload || {}),
                details.status || null,
                details.reason || null,
                details.ipAddress || (req ? getClientIp(req) : null),
                String(details.userAgent || req?.headers?.['user-agent'] || '').slice(0, 500)
            ]
        );
    } catch (error) {
        console.error('eSign Log Error:', error.message);
    }
};

const insertPennyDropLog = async (req, details = {}) => {
    try {
        await db.execute(
            `INSERT INTO penny_drop_logs
             (user_id, mobile_number, pan_number, account_number, ifsc_code, beneficiary_name, email, user_validation_status, penny_drop_status, failure_stage, reason, provider_reference_id, request_payload, response_payload, ip_address, user_agent)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                details.userId || null,
                details.mobileNumber || null,
                details.panNumber || null,
                details.accountNumber || null,
                details.ifscCode || null,
                details.beneficiaryName || null,
                details.email || null,
                details.userValidationStatus || null,
                details.pennyDropStatus || null,
                details.failureStage || null,
                details.reason || null,
                details.providerReferenceId || null,
                JSON.stringify(details.requestPayload || {}),
                JSON.stringify(details.responsePayload || {}),
                getClientIp(req),
                String(req?.headers?.['user-agent'] || '').slice(0, 500)
            ]
        );
    } catch (error) {
        console.error('Penny Drop Log Error:', error.message);
    }
};

const insertMoneyoneConsentLog = async (req, details = {}) => {
    try {
        await db.execute(
            `INSERT INTO moneyone_consent_logs
             (user_id, mobile_number, email, consent_handle, consent_id, vua, account_id, product_id, fetch_type, status, redirect_url, request_payload, response_payload, ip_address, user_agent)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                details.userId || null,
                details.mobileNumber || null,
                details.email || null,
                details.consentHandle || null,
                details.consentId || null,
                details.vua || null,
                details.accountId || null,
                details.productId || null,
                details.fetchType || null,
                details.status || null,
                details.redirectUrl || null,
                JSON.stringify(details.requestPayload || {}),
                JSON.stringify(details.responsePayload || {}),
                details.ipAddress || (req ? getClientIp(req) : null),
                String(details.userAgent || req?.headers?.['user-agent'] || '').slice(0, 500)
            ]
        );
    } catch (error) {
        console.error('Moneyone Consent Log Error:', error.message);
    }
};

const insertMoneyoneWebhookLog = async (req, details = {}) => {
    try {
        await db.execute(
            `INSERT INTO moneyone_webhook_logs
             (consent_handle, consent_id, event_type, event_status, vua, account_id, product_id, session_id, signature, verified, payload, ip_address, user_agent)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                details.consentHandle || null,
                details.consentId || null,
                details.eventType || null,
                details.eventStatus || null,
                details.vua || null,
                details.accountId || null,
                details.productId || null,
                details.sessionId || null,
                details.signature || null,
                details.verified ? 1 : 0,
                JSON.stringify(details.payload || {}),
                details.ipAddress || (req ? getClientIp(req) : null),
                String(details.userAgent || req?.headers?.['user-agent'] || '').slice(0, 500)
            ]
        );
    } catch (error) {
        console.error('Moneyone Webhook Log Error:', error.message);
    }
};

const insertMoneyoneFiDataLog = async (req, details = {}) => {
    try {
        await db.execute(
            `INSERT INTO moneyone_fi_data_logs
             (user_id, mobile_number, email, consent_handle, consent_id, session_id, fi_request_id, status, request_payload, response_payload, analysis_payload, ip_address, user_agent)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                details.userId || null,
                details.mobileNumber || null,
                details.email || null,
                details.consentHandle || null,
                details.consentId || null,
                details.sessionId || null,
                details.fiRequestId || null,
                details.status || null,
                JSON.stringify(details.requestPayload || {}),
                JSON.stringify(details.responsePayload || {}),
                JSON.stringify(details.analysisPayload || {}),
                details.ipAddress || (req ? getClientIp(req) : null),
                String(details.userAgent || req?.headers?.['user-agent'] || '').slice(0, 500)
            ]
        );
    } catch (error) {
        console.error('Moneyone FI Data Log Error:', error.message);
    }
};

const insertGeneralWebhookLog = async (req, details = {}) => {
    try {
        const result = await executeWebhookDb(
            `INSERT INTO general_webhook_logs
             (source, event_type, reference_id, signature, verified, payload, headers_json, ip_address, user_agent, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                details.source || null,
                details.eventType || null,
                details.referenceId || null,
                details.signature || null,
                details.verified ? 1 : 0,
                JSON.stringify(details.payload || {}),
                JSON.stringify(details.headersJson || {}),
                details.ipAddress || (req ? getClientIp(req) : null),
                String(details.userAgent || req?.headers?.['user-agent'] || '').slice(0, 500),
                details.status || null
            ]
        );
        return result.insertId || null;
    } catch (error) {
        console.error('General Webhook Log Error:', error.message);
        return null;
    }
};

const insertCamsWebhookEventLog = async (req, details = {}) => {
    try {
        const result = await executeWebhookDb(
            `INSERT INTO cams_webhook_events
             (source, purpose, version, timestamp_utc, txnid, clienttxnid, customer_id, notifier_type, notifier_id, fip_id, consent_id, consent_handle, consent_status, masked_account_number, acc_ref_number, data_requested, encryption_enabled, signature, verified, status, redirect_target, query_json, body_json, headers_json, ip_address, user_agent)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                details.source || 'cams',
                details.purpose || null,
                details.version || null,
                details.timestampUtc || null,
                details.txnid || null,
                details.clienttxnid || null,
                details.customerId || null,
                details.notifierType || null,
                details.notifierId || null,
                details.fipId || null,
                details.consentId || null,
                details.consentHandle || null,
                details.consentStatus || null,
                details.maskedAccountNumber || null,
                details.accRefNumber || null,
                details.dataRequested || null,
                details.encryptionEnabled == null ? null : (details.encryptionEnabled ? 1 : 0),
                details.signature || null,
                details.verified ? 1 : 0,
                details.status || null,
                details.redirectTarget || null,
                JSON.stringify(details.query || {}),
                JSON.stringify(details.body || {}),
                JSON.stringify(details.headersJson || {}),
                details.ipAddress || (req ? getClientIp(req) : null),
                String(details.userAgent || req?.headers?.['user-agent'] || '').slice(0, 500)
            ]
        );
        return result.insertId || null;
    } catch (error) {
        console.error('CAMS Webhook Event Log Error:', error.message);
        return null;
    }
};

function normalizeCamsWebhookPayload(payload = {}) {
    const purpose = String(payload?.purpose || '').trim() || null;
    const consentStatusNode = payload?.ConsentStatusNotification && typeof payload.ConsentStatusNotification === 'object'
        ? payload.ConsentStatusNotification
        : {};
    const consentId = String(
        consentStatusNode?.consentId ||
        payload?.consentid ||
        payload?.consentId ||
        ''
    ).trim() || null;
    const consentHandle = String(
        consentStatusNode?.consentHandle ||
        payload?.consentHandle ||
        payload?.consent_handle ||
        ''
    ).trim() || null;
    const consentStatus = String(
        consentStatusNode?.consentStatus ||
        payload?.consentStatus ||
        payload?.status ||
        ''
    ).trim() || null;
    const customerId = String(payload?.customerId || '').trim() || null;
    const mobileNumber = customerId && customerId.includes('@')
        ? String(customerId.split('@')[0] || '').trim() || null
        : null;

    return {
        purpose,
        version: String(payload?.ver || '').trim() || null,
        timestampUtc: String(payload?.timestamp || '').trim() || null,
        txnid: String(payload?.txnid || '').trim() || null,
        clienttxnid: String(payload?.clienttxnid || '').trim() || null,
        customerId,
        notifierType: String(payload?.Notifier?.type || '').trim() || null,
        notifierId: String(payload?.Notifier?.id || '').trim() || null,
        fipId: String(payload?.fipId || payload?.fipid || '').trim() || null,
        consentId,
        consentHandle,
        consentStatus,
        maskedAccountNumber: String(payload?.maskedAccountNumber || '').trim() || null,
        accRefNumber: String(payload?.accRefNumber || '').trim() || null,
        dataRequested: String(payload?.datarequested || '').trim() || null,
        encryptionEnabled: payload?.encryption == null ? null : Boolean(payload.encryption),
        status: consentStatus || (purpose === 'Push_Data' ? 'DATA_PUSH_RECEIVED' : (purpose || 'RECEIVED')),
        mobileNumber
    };
}

function parseJsonObject(value) {
    if (!value) return null;
    if (typeof value === 'object') return value;
    if (typeof value !== 'string') return null;

    const trimmed = value.trim();
    if (!trimmed) return null;

    try {
        return JSON.parse(trimmed);
    } catch (_error) {
        return null;
    }
}

function normalizeDecimal(value) {
    if (value === null || typeof value === 'undefined' || value === '') return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

function getLast4Digits(value) {
    const digits = String(value || '').replace(/\D/g, '');
    return digits.length >= 4 ? digits.slice(-4) : null;
}

function getMaskedAccountLast4(value) {
    const raw = String(value || '').trim();
    if (!raw) return null;
    const tail = raw.match(/(\d{4})$/);
    return tail ? tail[1] : getLast4Digits(raw);
}

function matchesPossibleIfscKey(key = '') {
    const normalized = String(key || '').trim().toLowerCase();
    return ['ifsc', 'ifsccode', 'ifsc_code', 'beneifsc', 'beneficiaryifsc'].includes(normalized);
}

function extractIfscCodeFromPayload(payload = {}) {
    const value = findNestedFirstValue(payload, (key, currentValue) => {
        if (!matchesPossibleIfscKey(key)) return false;
        return typeof currentValue === 'string' && currentValue.trim();
    });
    const normalized = String(value || '').trim().toUpperCase();
    return /^[A-Z]{4}0[A-Z0-9]{6}$/.test(normalized) ? normalized : null;
}

function extractAadhaarLast4FromPayload(payload = {}) {
    const value = findNestedFirstValue(payload, (key, currentValue) => {
        const normalizedKey = String(key || '').trim().toLowerCase();
        return ['aadhaar', 'aadhar', 'aadhaar_number', 'aadhar_number', 'masked_uid', 'aadhaarlast4', 'aadhaar_last4'].includes(normalizedKey)
            && currentValue != null;
    });
    const digits = String(value || '').replace(/\D/g, '');
    return digits.length >= 4 ? digits.slice(-4) : null;
}

function extractNameFromPayload(payload = {}) {
    const value = findNestedFirstValue(payload, (key, currentValue) => {
        const normalizedKey = String(key || '').trim().toLowerCase();
        return ['name', 'fullname', 'full_name', 'applicantname', 'applicant_name', 'customername', 'customer_name', 'holdername', 'holder_name'].includes(normalizedKey)
            && typeof currentValue === 'string'
            && currentValue.trim();
    });
    return String(value || '').trim() || null;
}

function extractSalaryFromTransactions(accounts = []) {
    const allTransactions = accounts.flatMap((account) => Array.isArray(account.transactions) ? account.transactions : []);
    const salaryCredits = allTransactions.filter((txn) => {
        const text = [
            txn?.narration,
            txn?.counterParty,
            txn?.classification,
            txn?.purpose
        ].map((item) => String(item || '').toLowerCase()).join(' ');
        const txnType = String(txn?.txnType || '').trim().toUpperCase();
        return (txnType === 'CREDIT' || String(txn?.purpose || '').trim().toUpperCase() === 'INCOME')
            && (text.includes('salary') || text.includes('payroll') || text.includes('sal credit') || text.includes('salary credit'));
    });

    if (!salaryCredits.length) {
        return {
            salaryAmount: null,
            latestSalaryAmount: null,
            latestSalaryDate: null,
            latestSalaryNarration: null,
            salaryCreditCount: 0
        };
    }

    const normalizedCredits = salaryCredits
        .map((txn) => ({
            amount: normalizeDecimal(txn.amount),
            transactionTimestamp: String(txn.transactionTimestamp || '').trim() || null,
            narration: String(txn.narration || txn.counterParty || '').trim() || null
        }))
        .filter((txn) => txn.amount != null)
        .sort((a, b) => String(b.transactionTimestamp || '').localeCompare(String(a.transactionTimestamp || '')));

    if (!normalizedCredits.length) {
        return {
            salaryAmount: null,
            latestSalaryAmount: null,
            latestSalaryDate: null,
            latestSalaryNarration: null,
            salaryCreditCount: 0
        };
    }

    const averageAmount = Number((normalizedCredits.reduce((sum, item) => sum + item.amount, 0) / normalizedCredits.length).toFixed(2));
    const latestSalary = normalizedCredits[0];

    return {
        salaryAmount: averageAmount,
        latestSalaryAmount: latestSalary.amount,
        latestSalaryDate: latestSalary.transactionTimestamp,
        latestSalaryNarration: latestSalary.narration,
        salaryCreditCount: normalizedCredits.length
    };
}

function extractSalaryHintFromPayload(payload = {}) {
    const salaryKeys = new Set([
        'salary', 'salaryamount', 'salary_amount', 'monthlysalary', 'monthly_salary',
        'averagesalary', 'average_salary', 'netsalary', 'net_salary', 'income', 'monthlyincome', 'monthly_income'
    ]);

    const value = findNestedFirstValue(payload, (key, currentValue) => {
        const normalizedKey = String(key || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
        return salaryKeys.has(normalizedKey) && (typeof currentValue === 'number' || typeof currentValue === 'string');
    });

    return normalizeDecimal(value);
}

function buildCamsSalaryProfile(payload = {}, normalized = {}, model = null) {
    if (!model?.accounts?.length) return null;

    const accounts = model.accounts;
    const primaryAccount = accounts[0] || null;
    const txnSalary = extractSalaryFromTransactions(accounts);
    const salaryHintAmount = extractSalaryHintFromPayload(payload);
    const ifscCode = extractIfscCodeFromPayload(payload);
    const mobileNumber = normalized?.mobileNumber || null;
    const accountLast4 = getMaskedAccountLast4(primaryAccount?.accountNumberMasked);

    return {
        consentId: normalized?.consentId || null,
        consentHandle: normalized?.consentHandle || null,
        clienttxnid: normalized?.clienttxnid || null,
        txnid: normalized?.txnid || null,
        customerId: normalized?.customerId || null,
        mobileNumber,
        panNumber: String(payload?.pan || '').trim().toUpperCase() || null,
        aadhaarLast4: extractAadhaarLast4FromPayload(payload),
        fullName: extractNameFromPayload(payload),
        bankName: primaryAccount?.bankName || null,
        accountType: primaryAccount?.accType || null,
        accountNumberMasked: primaryAccount?.accountNumberMasked || normalized?.maskedAccountNumber || null,
        accountLast4,
        ifscCode,
        salaryAmount: txnSalary.salaryAmount != null ? txnSalary.salaryAmount : salaryHintAmount,
        latestSalaryAmount: txnSalary.latestSalaryAmount,
        latestSalaryDate: txnSalary.latestSalaryDate,
        latestSalaryNarration: txnSalary.latestSalaryNarration,
        salaryCreditCount: txnSalary.salaryCreditCount
    };
}

function buildCamsProcessedDataModel(payload = {}, normalized = {}) {
    if (String(normalized?.purpose || '').trim() !== 'Processed_Data') return null;

    const dataDetail = payload?.dataDetail && typeof payload.dataDetail === 'object'
        ? payload.dataDetail
        : {};
    const txnData = parseJsonObject(dataDetail.txnData);
    const jsonData = parseJsonObject(dataDetail.jsonData);
    const reportData = parseJsonObject(dataDetail.reportData);
    const entities = Array.isArray(txnData?.data?.entity) ? txnData.data.entity : [];

    const accounts = [];
    let totalCategories = 0;
    let totalTransactions = 0;

    entities.forEach((entity, entityIndex) => {
        if (!entity || typeof entity !== 'object') return;

        const expenseNode = entity.expense && typeof entity.expense === 'object'
            ? entity.expense
            : {};
        const categories = [];
        const transactions = [];

        Object.entries(expenseNode).forEach(([categoryName, categoryValue], categoryIndex) => {
            if (!categoryValue || typeof categoryValue !== 'object') return;

            const categoryTransactions = Array.isArray(categoryValue.transactions)
                ? categoryValue.transactions
                : [];

            categories.push({
                categoryIndex,
                categoryName: String(categoryName || '').trim() || null,
                totalAmount: normalizeDecimal(categoryValue.amount),
                transactionCount: categoryTransactions.length
            });

            categoryTransactions.forEach((txn, txnIndex) => {
                if (!txn || typeof txn !== 'object') return;
                transactions.push({
                    categoryName: String(categoryName || '').trim() || null,
                    txnIndex,
                    txnId: String(txn.txnId || '').trim() || null,
                    transactionTimestamp: String(txn.transactionTimestamp || '').trim() || null,
                    txnType: String(txn.type || '').trim() || null,
                    amount: normalizeDecimal(txn.amount),
                    classification: String(txn.classification || '').trim() || null,
                    counterParty: String(txn.counterParty || '').trim() || null,
                    currentBalance: normalizeDecimal(txn.currentBalance),
                    instrument: String(txn.instrument || '').trim() || null,
                    txnMode: String(txn.mode || '').trim() || null,
                    narration: String(txn.narration || '').trim() || null,
                    purpose: String(txn.purpose || '').trim() || null,
                    referenceId: txn.reference == null ? null : String(txn.reference).trim() || null
                });
            });
        });

        totalCategories += categories.length;
        totalTransactions += transactions.length;

        accounts.push({
            entityIndex,
            accType: String(entity.accType || '').trim() || null,
            accountNumberMasked: String(entity.acc_no || '').trim() || null,
            bankName: String(entity.bank_name || '').trim() || null,
            currentBalance: normalizeDecimal(entity.currentBalance),
            endDate: String(entity.endDate || '').trim() || null,
            categories,
            transactions
        });
    });

    return {
        batch: {
            purpose: normalized.purpose,
            consentId: normalized.consentId,
            consentHandle: normalized.consentHandle,
            clienttxnid: normalized.clienttxnid,
            txnid: normalized.txnid,
            customerId: normalized.customerId,
            maskedAccountNumber: normalized.maskedAccountNumber,
            accRefNumber: normalized.accRefNumber,
            fiType: String(payload?.fi_type || '').trim() || null,
            fipId: String(payload?.fipid || payload?.fipId || '').trim() || null,
            fipName: String(payload?.fipname || '').trim() || null,
            dataRefNo: String(payload?.datarefno || '').trim() || null,
            pan: String(payload?.pan || '').trim() || null,
            isPfmEnabled: payload?.is_pfm == null ? null : (payload.is_pfm ? 1 : 0),
            payloadTimestampUtc: normalized.timestampUtc,
            batchStatus: normalized.status || 'PROCESSED_DATA_RECEIVED',
            totalAccounts: accounts.length,
            totalCategories,
            totalTransactions,
            rawDataDetailJson: dataDetail,
            txnDataJson: txnData,
            jsonDataJson: jsonData,
            reportDataJson: reportData
        },
        accounts
    };
}

function normalizePdfBase64Value(value) {
    const raw = String(value || '').trim();
    if (!raw) return null;
    const withoutWrappedQuotes = raw.startsWith('"') && raw.endsWith('"')
        ? raw.slice(1, -1)
        : raw;
    return withoutWrappedQuotes.replace(/\s+/g, '') || null;
}

function buildCamsPushDataRecord(payload = {}, normalized = {}) {
    if (String(normalized?.purpose || '').trim() !== 'Push_Data') return null;

    const dataDetail = payload?.dataDetail && typeof payload.dataDetail === 'object'
        ? payload.dataDetail
        : {};
    const jsonData = parseJsonObject(dataDetail.jsonData);
    const pdfBase64 = normalizePdfBase64Value(dataDetail.pdfbase64);
    const pdfBinary = normalizePdfBase64Value(dataDetail.pdfbinary);

    return {
        purpose: normalized.purpose,
        consentId: normalized.consentId,
        consentHandle: normalized.consentHandle,
        clienttxnid: normalized.clienttxnid,
        txnid: normalized.txnid,
        customerId: normalized.customerId,
        mobileNumber: normalized.mobileNumber,
        pan: String(payload?.pan || '').trim().toUpperCase() || null,
        fipId: String(payload?.fipid || payload?.fipId || '').trim() || null,
        fipName: String(payload?.fipname || payload?.fipName || '').trim() || null,
        accRefNumber: normalized.accRefNumber,
        maskedAccountNumber: normalized.maskedAccountNumber,
        payloadTimestampUtc: normalized.timestampUtc,
        status: normalized.status || 'DATA_PUSH_RECEIVED',
        errorMessage: String(payload?.ErrorMessage || payload?.errorMessage || '').trim() || null,
        dataRequested: String(payload?.datarequested || '').trim() || null,
        jsonData,
        pdfBase64,
        pdfBinary,
        rawDataDetailJson: dataDetail
    };
}

async function ingestCamsProcessedData(payload = {}, normalized = {}, refs = {}) {
    const model = buildCamsProcessedDataModel(payload, normalized);
    if (!model) return null;

    try {
        const batchResult = await executeWebhookDb(
            `INSERT INTO cams_processed_data_batches
             (general_webhook_log_id, cams_webhook_event_id, source, purpose, consent_id, consent_handle, clienttxnid, txnid, customer_id, masked_account_number, acc_ref_number, fi_type, fip_id, fip_name, data_ref_no, pan, is_pfm_enabled, payload_timestamp_utc, batch_status, total_accounts, total_categories, total_transactions, raw_data_detail_json, txn_data_json, json_data_json, report_data_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                refs.generalWebhookLogId || null,
                refs.camsWebhookEventId || null,
                String(refs.source || '').trim() || null,
                model.batch.purpose,
                model.batch.consentId,
                model.batch.consentHandle,
                model.batch.clienttxnid,
                model.batch.txnid,
                model.batch.customerId,
                model.batch.maskedAccountNumber,
                model.batch.accRefNumber,
                model.batch.fiType,
                model.batch.fipId,
                model.batch.fipName,
                model.batch.dataRefNo,
                model.batch.pan,
                model.batch.isPfmEnabled,
                model.batch.payloadTimestampUtc,
                model.batch.batchStatus,
                model.batch.totalAccounts,
                model.batch.totalCategories,
                model.batch.totalTransactions,
                JSON.stringify(model.batch.rawDataDetailJson || {}),
                JSON.stringify(model.batch.txnDataJson || {}),
                JSON.stringify(model.batch.jsonDataJson || {}),
                JSON.stringify(model.batch.reportDataJson || {})
            ]
        );

        const batchId = Number(batchResult?.insertId || 0);
        if (!batchId) return null;

        const insertedAccountIds = [];

        for (const account of model.accounts) {
            const accountResult = await executeWebhookDb(
                `INSERT INTO cams_processed_accounts
                 (batch_id, entity_index, acc_type, account_number_masked, bank_name, current_balance, end_date)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [
                    batchId,
                    account.entityIndex,
                    account.accType,
                    account.accountNumberMasked,
                    account.bankName,
                    account.currentBalance,
                    account.endDate
                ]
            );

            const accountId = Number(accountResult?.insertId || 0);
            if (!accountId) continue;
            insertedAccountIds.push(accountId);

            const categoryIdByName = new Map();

            for (const category of account.categories) {
                const categoryResult = await executeWebhookDb(
                    `INSERT INTO cams_processed_category_summaries
                     (account_id, category_index, category_name, total_amount, transaction_count)
                     VALUES (?, ?, ?, ?, ?)`,
                    [
                        accountId,
                        category.categoryIndex,
                        category.categoryName,
                        category.totalAmount,
                        category.transactionCount
                    ]
                );
                const categoryId = Number(categoryResult?.insertId || 0);
                if (categoryId && category.categoryName) {
                    categoryIdByName.set(category.categoryName, categoryId);
                }
            }

            for (const txn of account.transactions) {
                await executeWebhookDb(
                    `INSERT INTO cams_processed_transactions
                     (account_id, category_summary_id, category_name, txn_index, txn_id, transaction_timestamp, txn_type, amount, classification, counter_party, current_balance, instrument, txn_mode, narration, purpose, reference_id)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        accountId,
                        txn.categoryName ? (categoryIdByName.get(txn.categoryName) || null) : null,
                        txn.categoryName,
                        txn.txnIndex,
                        txn.txnId,
                        txn.transactionTimestamp,
                        txn.txnType,
                        txn.amount,
                        txn.classification,
                        txn.counterParty,
                        txn.currentBalance,
                        txn.instrument,
                        txn.txnMode,
                        txn.narration,
                        txn.purpose,
                        txn.referenceId
                    ]
                );
            }
        }

        const salaryProfile = buildCamsSalaryProfile(payload, normalized, model);
        if (salaryProfile) {
            await executeWebhookDb(
                `INSERT INTO cams_salary_profiles
                 (batch_id, general_webhook_log_id, cams_webhook_event_id, source, consent_id, consent_handle, clienttxnid, txnid, customer_id, mobile_number, pan_number, aadhaar_last4, full_name, bank_name, account_type, account_number_masked, account_last4, ifsc_code, salary_amount, latest_salary_amount, latest_salary_date, latest_salary_narration, salary_credit_count)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    batchId,
                    refs.generalWebhookLogId || null,
                    refs.camsWebhookEventId || null,
                    String(refs.source || '').trim() || null,
                    salaryProfile.consentId,
                    salaryProfile.consentHandle,
                    salaryProfile.clienttxnid,
                    salaryProfile.txnid,
                    salaryProfile.customerId,
                    salaryProfile.mobileNumber,
                    salaryProfile.panNumber,
                    salaryProfile.aadhaarLast4,
                    salaryProfile.fullName,
                    salaryProfile.bankName,
                    salaryProfile.accountType,
                    salaryProfile.accountNumberMasked,
                    salaryProfile.accountLast4,
                    salaryProfile.ifscCode,
                    salaryProfile.salaryAmount,
                    salaryProfile.latestSalaryAmount,
                    salaryProfile.latestSalaryDate,
                    salaryProfile.latestSalaryNarration,
                    salaryProfile.salaryCreditCount
                ]
            );
        }

        return batchId;
    } catch (error) {
        console.error('CAMS Processed Data Ingest Error:', {
            message: error.message,
            generalWebhookLogId: refs.generalWebhookLogId || null,
            camsWebhookEventId: refs.camsWebhookEventId || null,
            source: refs.source || null,
            purpose: normalized?.purpose || null,
            consentId: normalized?.consentId || null,
            consentHandle: normalized?.consentHandle || null,
            customerId: normalized?.customerId || null,
            txnid: normalized?.txnid || null
        });
        return null;
    }
}

async function ingestCamsPushData(payload = {}, normalized = {}, refs = {}) {
    const record = buildCamsPushDataRecord(payload, normalized);
    if (!record) return null;

    try {
        const result = await executeWebhookDb(
            `INSERT INTO cams_push_data_records
             (general_webhook_log_id, cams_webhook_event_id, source, purpose, consent_id, consent_handle, clienttxnid, txnid, customer_id, mobile_number, pan, fip_id, fip_name, acc_ref_number, masked_account_number, payload_timestamp_utc, status, error_message, data_requested, json_data_json, pdf_base64, pdf_binary, raw_data_detail_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                refs.generalWebhookLogId || null,
                refs.camsWebhookEventId || null,
                String(refs.source || '').trim() || null,
                record.purpose,
                record.consentId,
                record.consentHandle,
                record.clienttxnid,
                record.txnid,
                record.customerId,
                record.mobileNumber,
                record.pan,
                record.fipId,
                record.fipName,
                record.accRefNumber,
                record.maskedAccountNumber,
                record.payloadTimestampUtc,
                record.status,
                record.errorMessage,
                record.dataRequested,
                JSON.stringify(record.jsonData || {}),
                record.pdfBase64,
                record.pdfBinary,
                JSON.stringify(record.rawDataDetailJson || {})
            ]
        );

        return Number(result?.insertId || 0) || null;
    } catch (error) {
        console.error('CAMS Push Data Ingest Error:', {
            message: error.message,
            generalWebhookLogId: refs.generalWebhookLogId || null,
            camsWebhookEventId: refs.camsWebhookEventId || null,
            source: refs.source || null,
            purpose: normalized?.purpose || null,
            consentId: normalized?.consentId || null,
            consentHandle: normalized?.consentHandle || null,
            customerId: normalized?.customerId || null
        });
        return null;
    }
}

async function findCamsProcessedBatchByGeneralWebhookLogId(generalWebhookLogId) {
    const logId = Number(generalWebhookLogId || 0);
    if (!logId) return null;

    const rows = await queryWebhookDb(
        `SELECT *
         FROM cams_processed_data_batches
         WHERE general_webhook_log_id = ?
         ORDER BY id DESC
         LIMIT 1`,
        [logId]
    );

    return rows[0] || null;
}

async function deleteCamsProcessedBatch(batchId) {
    const normalizedBatchId = Number(batchId || 0);
    if (!normalizedBatchId) return;

    const accountRows = await queryWebhookDb(
        `SELECT id
         FROM cams_processed_accounts
         WHERE batch_id = ?`,
        [normalizedBatchId]
    );
    const accountIds = accountRows
        .map((row) => Number(row.id || 0))
        .filter((value) => value > 0);

    if (accountIds.length) {
        const placeholders = accountIds.map(() => '?').join(', ');
        await executeWebhookDb(
            `DELETE FROM cams_processed_transactions
             WHERE account_id IN (${placeholders})`,
            accountIds
        );
        await executeWebhookDb(
            `DELETE FROM cams_processed_category_summaries
             WHERE account_id IN (${placeholders})`,
            accountIds
        );
    }

    await executeWebhookDb(
        `DELETE FROM cams_processed_accounts
         WHERE batch_id = ?`,
        [normalizedBatchId]
    );
    await executeWebhookDb(
        `DELETE FROM cams_processed_data_batches
         WHERE id = ?`,
        [normalizedBatchId]
    );
}

async function reprocessGeneralWebhookLogIntoCamsProcessedData(generalWebhookLogId, options = {}) {
    const logId = Number(generalWebhookLogId || 0);
    if (!logId) {
        return { success: false, message: 'Invalid webhook log id' };
    }

    const existingBatch = await findCamsProcessedBatchByGeneralWebhookLogId(logId);
    if (existingBatch && !options.force) {
        return {
            success: true,
            skipped: true,
            batchId: existingBatch.id,
            message: 'Processed data already exists for this webhook log'
        };
    }

    if (existingBatch && options.force) {
        await deleteCamsProcessedBatch(existingBatch.id);
    }

    const rows = await queryWebhookDb(
        `SELECT id, source, payload
         FROM general_webhook_logs
         WHERE id = ?
         LIMIT 1`,
        [logId]
    );
    const row = rows[0] || null;
    if (!row) {
        return { success: false, message: 'Webhook log not found' };
    }

    const payload = parseJsonObject(row.payload) || {};
    const normalized = normalizeCamsWebhookPayload(payload);
    if (normalized.purpose !== 'Processed_Data') {
        return { success: false, message: 'Webhook log is not a Processed_Data payload' };
    }

    const batchId = await ingestCamsProcessedData(payload, normalized, {
        generalWebhookLogId: logId,
        camsWebhookEventId: null,
        source: row.source || 'general-webhook-log-reprocess'
    });

    if (!batchId) {
        return { success: false, message: 'Failed to parse and store processed data' };
    }

    return {
        success: true,
        skipped: false,
        batchId,
        message: 'Processed data backfilled successfully'
    };
}

async function reprocessAllGeneralWebhookLogsIntoCamsProcessedData(options = {}) {
    const force = Boolean(options.force);
    const limit = Math.max(1, Math.min(1000, Number(options.limit || 100) || 100));
    const fromId = Number(options.fromId || 0) || null;
    const toId = Number(options.toId || 0) || null;

    const whereClauses = [
        `JSON_UNQUOTE(JSON_EXTRACT(payload, '$.purpose')) = 'Processed_Data'`
    ];
    const params = [];

    if (fromId) {
        whereClauses.push(`id >= ?`);
        params.push(fromId);
    }
    if (toId) {
        whereClauses.push(`id <= ?`);
        params.push(toId);
    }

    params.push(limit);

    const rows = await queryWebhookDb(
        `SELECT id
         FROM general_webhook_logs
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY id ASC
         LIMIT ?`,
        params
    );

    const summary = {
        success: true,
        totalFound: rows.length,
        processed: 0,
        inserted: 0,
        skipped: 0,
        failed: 0,
        results: []
    };

    for (const row of rows) {
        const logId = Number(row.id || 0);
        if (!logId) continue;

        try {
            const result = await reprocessGeneralWebhookLogIntoCamsProcessedData(logId, { force });
            summary.processed += 1;
            if (result.success && result.skipped) {
                summary.skipped += 1;
            } else if (result.success) {
                summary.inserted += 1;
            } else {
                summary.failed += 1;
            }
            summary.results.push({
                logId,
                ...result
            });
        } catch (error) {
            summary.processed += 1;
            summary.failed += 1;
            summary.results.push({
                logId,
                success: false,
                message: error.message
            });
        }
    }

    return summary;
}

const upsertPaymentTransaction = async (details = {}) => {
    try {
        await db.execute(
            `INSERT INTO payment_transactions
             (loan_id, user_id, mobile_number, email, txnid, amount, status, provider_name, provider_reference_id, request_payload, response_payload, error_message)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
                amount = VALUES(amount),
                status = VALUES(status),
                provider_reference_id = VALUES(provider_reference_id),
                request_payload = VALUES(request_payload),
                response_payload = VALUES(response_payload),
                error_message = VALUES(error_message),
                updated_at = CURRENT_TIMESTAMP`,
            [
                details.loanId || null,
                details.userId || null,
                details.mobileNumber || null,
                details.email || null,
                details.txnid || null,
                formatPayuAmount(details.amount || 0),
                details.status || 'PENDING',
                details.providerName || 'PAYU',
                details.providerReferenceId || null,
                JSON.stringify(details.requestPayload || {}),
                JSON.stringify(details.responsePayload || {}),
                details.errorMessage || null
            ]
        );
    } catch (error) {
        console.error('Payment Transaction Log Error:', error.message);
    }
};

const normalizeNameForMatch = (value) => String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const getNameTokens = (value) => normalizeNameForMatch(value)
    .split(' ')
    .map((token) => token.trim())
    .filter(Boolean);

const isPanNameMatchingAccountHolder = (panHolderName, accountHolderName) => {
    const panTokens = getNameTokens(panHolderName);
    const accountTokens = new Set(getNameTokens(accountHolderName));
    if (!panTokens.length || !accountTokens.size) return false;
    const firstName = panTokens[0];
    const lastName = panTokens[panTokens.length - 1];
    return accountTokens.has(firstName) || accountTokens.has(lastName);
};

const csvEscape = (value) => {
    const str = String(value ?? '');
    if (!/[",\n]/.test(str)) return str;
    return `"${str.replace(/"/g, '""')}"`;
};

const toCsv = (rows = []) => {
    if (!rows.length) return '';
    const headers = Object.keys(rows[0]);
    const lines = [headers.join(',')];
    for (const row of rows) {
        lines.push(headers.map((h) => csvEscape(row[h])).join(','));
    }
    return lines.join('\n');
};

const collectDiff = (before = {}, after = {}) => {
    const diff = {};
    const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
    for (const key of keys) {
        const b = before?.[key];
        const a = after?.[key];
        if (JSON.stringify(b) !== JSON.stringify(a)) {
            diff[key] = { before: b ?? null, after: a ?? null };
        }
    }
    return diff;
};

const logAudit = async (req, performedBy, targetAdmin, action, details, before, after) => {
    try {
        await db.execute(
            'INSERT INTO admin_audit_logs (performed_by, target_admin, action, details, ip_address, user_agent, before_state, after_state, state_diff) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [
                performedBy,
                targetAdmin || null,
                action,
                JSON.stringify(details || {}),
                getClientIp(req),
                String(req?.headers?.['user-agent'] || '').slice(0, 500),
                JSON.stringify(before || {}),
                JSON.stringify(after || {}),
                JSON.stringify(collectDiff(before, after))
            ]
        );
    } catch (err) {
        console.error('Audit Log Error:', err.message);
    }
};

const buildPagedResponse = (rows, total, page, pageSize) => ({
    rows,
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize))
});

const normalizePan = (value) => String(value || '').trim().toUpperCase();
const buildVerifiedFullName = (panResult = {}) => {
    const fullName = String(panResult.fullname || '').trim();
    if (fullName) return fullName;
    const parts = [panResult.first_name, panResult.middle_name, panResult.last_name]
        .map((x) => String(x || '').trim())
        .filter(Boolean);
    return parts.length > 0 ? parts.join(' ') : null;
};
const escapeHtml = (value) => String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
const createLoanReferenceId = () => {
    const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
    const random = Math.floor(1000 + Math.random() * 9000);
    return `FC${stamp}${random}`;
};
const toCurrency = (value) => `₹${Number(value || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
const DEFAULT_TENURE_DAYS = 30;
const buildLoanFinancials = (requestedAmount) => {
    const sanctionedAmount = Math.max(0, Number(requestedAmount || 0));
    const processingFee = Math.round(sanctionedAmount * PROCESSING_FEE_RATE);
    const gstAmount = Math.round(processingFee * GST_ON_FEE_RATE);
    const finalDisbursement = Math.max(0, sanctionedAmount - processingFee - gstAmount);
    return {
        sanctionedAmount,
        processingFee,
        gstAmount,
        finalDisbursement
    };
};
const buildSanctionLetterContent = ({
    loanId,
    customerName,
    customerAddress,
    dateOfBirth,
    mobile,
    email,
    panNumber,
    aadhaarLast4,
    bankName,
    ifscCode,
    accountLast4,
    sanctionedAmount,
    processingFee,
    gstAmount,
    finalDisbursement,
    tenureDays = DEFAULT_TENURE_DAYS
}) => {
    const today = new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
    const acceptedAt = new Date().toLocaleString('en-IN', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
    });
    const safeName = escapeHtml(customerName || 'Customer');
    const safeAddress = escapeHtml(customerAddress || '--');
    const safeDateOfBirth = escapeHtml(dateOfBirth || '--');
    const safeMobile = escapeHtml(mobile || '--');
    const safeEmail = escapeHtml(email || '--');
    const safePan = escapeHtml(panNumber || '--');
    const safeAadhaar = escapeHtml(aadhaarLast4 ? `XXXX XXXX ${aadhaarLast4}` : '--');
    const safeBank = escapeHtml(bankName || '--');
    const safeIfsc = escapeHtml(ifscCode || '--');
    const safeAccount = escapeHtml(accountLast4 ? `XXXXXX${accountLast4}` : '--');
    const safeLoanId = escapeHtml(loanId || '--');
    const sanctionDate = new Date();
    const repaymentDateValue = new Date(sanctionDate);
    repaymentDateValue.setDate(repaymentDateValue.getDate() + Number(tenureDays || DEFAULT_TENURE_DAYS));
    const repaymentDate = repaymentDateValue.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
    const dailyInterestRate = 0.01;
    const penalInterestRate = 0.019;
    const resolvedTenureDays = Math.max(1, Number(tenureDays || DEFAULT_TENURE_DAYS));
    const totalInterestCharge = Math.round(Number(sanctionedAmount || 0) * dailyInterestRate * resolvedTenureDays);
    const totalRepaymentAmount = Math.round(Number(sanctionedAmount || 0) + totalInterestCharge);
    const totalFees = Math.round(Number(processingFee || 0) + Number(gstAmount || 0));
    const lenderName = escapeHtml(SIGNZY_DOC_SIGNER_SIGNER_NAME || 'Pawansut Holding Limited');
    const signatoryName = escapeHtml(SIGNZY_DOC_SIGNER_SIGNER_NAME || 'Pawansut Holding Limited');
    const signatoryRole = escapeHtml(SIGNZY_DOC_SIGNER_SIGNER_DESIGNATION || 'Authorized Signatory');
    const brandName = escapeHtml(String(process.env.SENDCLEAN_FROM_NAME || 'Finncube').trim());
    const supportEmail = escapeHtml(String(process.env.SENDCLEAN_FROM_EMAIL || process.env.SMTP_FROM || 'care@example.com').trim());
    const grievanceEmail = escapeHtml(String(process.env.GRIEVANCE_EMAIL || process.env.SENDCLEAN_FROM_EMAIL || process.env.SMTP_FROM || 'grievance@example.com').trim());
    const supportPhone = escapeHtml(String(process.env.GRIEVANCE_PHONE || '').trim() || '--');
    const sanctionDateText = escapeHtml(today);
    const html = `
        <div style="margin:0;padding:24px;background:#f8fafc;font-family:Arial,sans-serif;color:#0f172a;">
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:760px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;overflow:hidden;">
                <tr>
                    <td style="padding:20px 24px;background:#fff7ed;border-bottom:1px solid #fed7aa;">
                        <div style="font-size:22px;font-weight:800;color:#9a3412;">Sanction Letter</div>
                        <div style="font-size:13px;color:#7c2d12;margin-top:4px;">Reference: ${safeLoanId} | Date: ${sanctionDateText}</div>
                    </td>
                </tr>
                <tr>
                    <td style="padding:24px;">
                        <p style="margin:0 0 10px;font-size:14px;">Dear <strong>${safeName}</strong>,</p>
                        <p style="margin:0 0 12px;font-size:14px;color:#334155;">Sub: Short Term Personal Loan from ${lenderName}.</p>
                        <p style="margin:0 0 18px;font-size:14px;color:#334155;">With reference to your application, we are pleased to sanction you an amount of <strong>${toCurrency(sanctionedAmount)}</strong> subject to the following terms and conditions.</p>
                        <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom:20px;font-size:14px;border-collapse:collapse;">
                            <tr><td style="padding:10px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Loan Amount</td><td style="padding:10px;border:1px solid #e2e8f0;text-align:right;font-weight:700;">${toCurrency(sanctionedAmount)}</td></tr>
                            <tr><td style="padding:10px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Interest Rate</td><td style="padding:10px;border:1px solid #e2e8f0;text-align:right;">1% per day</td></tr>
                            <tr><td style="padding:10px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Processing Fee</td><td style="padding:10px;border:1px solid #e2e8f0;text-align:right;">${toCurrency(totalFees)} inclusive of GST</td></tr>
                            <tr><td style="padding:10px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Late Fee</td><td style="padding:10px;border:1px solid #e2e8f0;text-align:right;">1.9% per day on overdue amount</td></tr>
                            <tr><td style="padding:10px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Maximum Interest Rate</td><td style="padding:10px;border:1px solid #e2e8f0;text-align:right;">30% per month</td></tr>
                        </table>
                        <p style="margin:0 0 18px;font-size:13px;line-height:1.7;color:#475569;">The lender may at its sole discretion waive or reduce the charges mentioned above on a case-to-case basis. For any queries, you may write to us at ${supportEmail}, ${grievanceEmail}.</p>
                        <div style="font-size:15px;font-weight:800;color:#0f172a;margin-bottom:10px;">Key Fact Statement (KFS)</div>
                        <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="font-size:14px;border-collapse:collapse;">
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Name of the Lender</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">${lenderName}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Borrower Name</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">${safeName}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Loan Service Provider / DLA</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">${brandName}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Loan ID</td><td style="padding:8px;border:1px solid #e2e8f0;font-weight:700;text-align:right;">${safeLoanId}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Date of Birth</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">${safeDateOfBirth}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Mobile</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">${safeMobile}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Email</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">${safeEmail}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">PAN</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">${safePan}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Address</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">${safeAddress}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Aadhaar</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">${safeAadhaar}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Bank / IFSC</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">${safeBank} / ${safeIfsc}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Account Number</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">${safeAccount}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Sanctioned Amount</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">${toCurrency(sanctionedAmount)}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Processing Fee</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">${toCurrency(processingFee)}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">GST</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">${toCurrency(gstAmount)}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Total Fees</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">${toCurrency(totalFees)}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Net Disbursed Amount</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">${toCurrency(finalDisbursement)}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Total Interest Charge</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">${toCurrency(totalInterestCharge)}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Total Repayment Amount</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">${toCurrency(totalRepaymentAmount)}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Repayment Date</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">${escapeHtml(repaymentDate)}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Tenure</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">${resolvedTenureDays} Days</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Repayment Frequency</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">One Time Only</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Number of Installments</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">1</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">ROI (% per day)</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">${dailyInterestRate * 100}%</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;color:#64748b;background:#f8fafc;">Penal Charges</td><td style="padding:8px;border:1px solid #e2e8f0;text-align:right;">${penalInterestRate * 100}% per day on delay</td></tr>
                            <tr><td style="padding:12px;border:1px solid #e2e8f0;background:#ecfdf5;color:#065f46;font-weight:700;">Final Disbursement</td><td style="padding:12px;border:1px solid #e2e8f0;background:#ecfdf5;color:#065f46;text-align:right;font-weight:800;">${toCurrency(finalDisbursement)}</td></tr>
                        </table>
                        <div style="margin-top:18px;padding:16px 18px;border:1px solid #e2e8f0;border-radius:12px;background:#f8fafc;">
                            <div style="font-size:14px;font-weight:800;color:#0f172a;margin-bottom:8px;">Grievance Redressal Mechanism</div>
                            <p style="margin:0;font-size:13px;line-height:1.7;color:#475569;">For any grievance related to this loan, please write to ${supportEmail} or ${grievanceEmail}. Contact number: ${supportPhone}.</p>
                        </div>
                        <div style="margin-top:18px;padding:16px 18px;border:1px solid #e2e8f0;border-radius:12px;background:#ffffff;">
                            <div style="font-size:14px;font-weight:800;color:#0f172a;margin-bottom:8px;">Repayment Schedule</div>
                            <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="font-size:13px;border-collapse:collapse;">
                                <tr>
                                    <td style="padding:8px;border:1px solid #e2e8f0;background:#f8fafc;">Principal</td>
                                    <td style="padding:8px;border:1px solid #e2e8f0;background:#f8fafc;">Interest</td>
                                    <td style="padding:8px;border:1px solid #e2e8f0;background:#f8fafc;">Fees</td>
                                    <td style="padding:8px;border:1px solid #e2e8f0;background:#f8fafc;">Due Date</td>
                                    <td style="padding:8px;border:1px solid #e2e8f0;background:#f8fafc;">Repayable</td>
                                </tr>
                                <tr>
                                    <td style="padding:8px;border:1px solid #e2e8f0;">${toCurrency(sanctionedAmount)}</td>
                                    <td style="padding:8px;border:1px solid #e2e8f0;">${toCurrency(totalInterestCharge)}</td>
                                    <td style="padding:8px;border:1px solid #e2e8f0;">${toCurrency(totalFees)}</td>
                                    <td style="padding:8px;border:1px solid #e2e8f0;">${escapeHtml(repaymentDate)}</td>
                                    <td style="padding:8px;border:1px solid #e2e8f0;">${toCurrency(totalRepaymentAmount)}</td>
                                </tr>
                            </table>
                        </div>
                        <p style="margin:18px 0 8px;font-size:12px;color:#64748b;">This sanction letter is generated using the borrower details, loan values, PAN and verified bank information available in the loan journey.</p>
                        <p style="margin:0;font-size:12px;color:#64748b;">Kind Regards,<br />${signatoryRole}<br />${signatoryName}</p>
                    </td>
                </tr>
            </table>
            <div style="page-break-before:always;max-width:760px;margin:24px auto 0;background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;padding:24px;">
                <div style="font-size:20px;font-weight:800;color:#0f172a;margin-bottom:12px;">Loan Cum Commercial Terms</div>
                <p style="margin:0 0 10px;font-size:14px;color:#334155;line-height:1.7;">By proceeding with this loan, the borrower confirms having read, understood and accepted the terms, key fact statement, repayment schedule and recovery mechanism communicated by the lender.</p>
                <p style="margin:0 0 10px;font-size:14px;color:#334155;line-height:1.7;">The borrower confirms that the information and documents provided including name, PAN, date of birth, address, mobile number and bank details are true and complete, and that the sanctioned loan shall be used for the declared purpose only.</p>
                <p style="margin:0 0 10px;font-size:14px;color:#334155;line-height:1.7;">Default or delayed repayment may attract penal charges and may be reported to credit bureaus and other authorities as required by law.</p>
                <div style="margin-top:42px;padding:18px 20px;border-radius:14px;background:#fff7ed;border:1px solid #fdba74;">
                    <div style="font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#9a3412;">Document eSigned By</div>
                    <div style="margin-top:8px;font-size:24px;font-weight:800;color:#7c2d12;">${signatoryName}</div>
                    <div style="margin-top:10px;font-size:13px;color:#7c2d12;">Designation: ${signatoryRole}</div>
                    <div style="margin-top:4px;font-size:13px;color:#7c2d12;">On behalf of: ${lenderName}</div>
                    <div style="margin-top:4px;font-size:13px;color:#7c2d12;">Borrower: ${safeName} | PAN: ${safePan}</div>
                    <div style="margin-top:4px;font-size:13px;color:#7c2d12;">Loan ID: ${safeLoanId} | Loan Amount: ${toCurrency(sanctionedAmount)}</div>
                    <div style="margin-top:4px;font-size:13px;color:#7c2d12;">Signed on: ${escapeHtml(acceptedAt)}</div>
                </div>
            </div>
        </div>
    `;
    const text = [
        'Sanction Letter',
        `Reference: ${loanId}`,
        `Date: ${today}`,
        `Lender: ${SIGNZY_DOC_SIGNER_SIGNER_NAME || 'Pawansut Holding Limited'}`,
        `Borrower: ${customerName || 'Customer'}`,
        `Date of Birth: ${dateOfBirth || '--'}`,
        `Mobile: ${mobile || '--'}`,
        `Email: ${email || '--'}`,
        `PAN: ${panNumber || '--'}`,
        `Sanctioned Amount: ${toCurrency(sanctionedAmount)}`,
        `Processing Fee: ${toCurrency(processingFee)}`,
        `GST: ${toCurrency(gstAmount)}`,
        `Total Fees: ${toCurrency(totalFees)}`,
        `Final Disbursement: ${toCurrency(finalDisbursement)}`,
        `Total Interest Charge: ${toCurrency(totalInterestCharge)}`,
        `Repayment Date: ${repaymentDate}`,
        `Tenure: ${resolvedTenureDays} Days`,
        `Total Repayment Amount: ${toCurrency(totalRepaymentAmount)}`,
        '',
        'Loan Cum Commercial Terms',
        'Borrower accepts the terms and conditions of this agreement.',
        `Document eSigned By: ${SIGNZY_DOC_SIGNER_SIGNER_NAME || 'Pawansut Holding Limited'} (${SIGNZY_DOC_SIGNER_SIGNER_DESIGNATION || 'Authorized Signatory'})`,
        `Signed on: ${acceptedAt}`
    ].join('\n');

    return {
        html,
        text,
        customerName,
        customerAddress,
        dateOfBirth,
        mobile,
        email,
        panNumber,
        aadhaarLast4,
        bankName,
        ifscCode,
        accountLast4,
        sanctionedAmount,
        processingFee,
        gstAmount,
        finalDisbursement,
        today,
        totalFees,
        repaymentDate,
        tenureDays: resolvedTenureDays,
        totalInterestCharge,
        totalRepaymentAmount
    };
};

function sanitizePdfText(value) {
    return String(value || '')
        .normalize('NFKD')
        .replace(/[^\x20-\x7E]/g, ' ')
        .replace(/\\/g, '\\\\')
        .replace(/\(/g, '\\(')
        .replace(/\)/g, '\\)');
}

function wrapPdfLine(value, maxChars = 88) {
    const words = String(value || '').split(/\s+/).filter(Boolean);
    const lines = [];
    let current = '';
    words.forEach((word) => {
        const next = current ? `${current} ${word}` : word;
        if (next.length > maxChars && current) {
            lines.push(current);
            current = word;
        } else {
            current = next;
        }
    });
    if (current) lines.push(current);
    return lines.length ? lines : [''];
}

function buildSimplePdfBuffer(pageDefinitions) {
    const objects = [];
    const pageIds = [];
    const fontRegularId = 3;
    const fontBoldId = 4;

    objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
    objects[2] = 'PAGES_PLACEHOLDER';
    objects[fontRegularId] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
    objects[fontBoldId] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>';

    let nextObjectId = 5;
    pageDefinitions.forEach((content) => {
        const pageId = nextObjectId++;
        const contentId = nextObjectId++;
        pageIds.push(pageId);
        objects[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >> >> /Contents ${contentId} 0 R >>`;
        objects[contentId] = `<< /Length ${Buffer.byteLength(content, 'utf8')} >>\nstream\n${content}\nendstream`;
    });

    objects[2] = `<< /Type /Pages /Count ${pageIds.length} /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] >>`;

    let pdf = '%PDF-1.4\n';
    const offsets = [0];
    for (let i = 1; i < objects.length; i += 1) {
        if (!objects[i]) continue;
        offsets[i] = Buffer.byteLength(pdf, 'utf8');
        pdf += `${i} 0 obj\n${objects[i]}\nendobj\n`;
    }
    const xrefOffset = Buffer.byteLength(pdf, 'utf8');
    pdf += `xref\n0 ${objects.length}\n`;
    pdf += '0000000000 65535 f \n';
    for (let i = 1; i < objects.length; i += 1) {
        const offset = offsets[i] || 0;
        pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
    }
    pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
    return Buffer.from(pdf, 'utf8');
}

async function createSanctionLetterPdf(letterData, loanId) {
    const safeLoanId = String(loanId || 'loan').replace(/[^a-zA-Z0-9_-]/g, '_');
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `sanction-pdf-${safeLoanId}-`));
    const pdfPath = path.join(tempDir, `loan-sanction-letter-${safeLoanId}.pdf`);
    const lenderName = String(SIGNZY_DOC_SIGNER_SIGNER_NAME || 'Pawansut Holding Limited').trim();
    const signatoryRole = String(SIGNZY_DOC_SIGNER_SIGNER_DESIGNATION || 'Authorized Signatory').trim();
    const brandName = String(process.env.SENDCLEAN_FROM_NAME || 'Finncube').trim();
    const supportEmail = String(process.env.SENDCLEAN_FROM_EMAIL || process.env.SMTP_FROM || 'care@example.com').trim();
    const grievanceEmail = String(process.env.GRIEVANCE_EMAIL || process.env.SENDCLEAN_FROM_EMAIL || process.env.SMTP_FROM || 'grievance@example.com').trim();
    const supportPhone = String(process.env.GRIEVANCE_PHONE || '').trim() || '--';
    const processingFeeInclusive = Number(letterData.totalFees || (Number(letterData.processingFee || 0) + Number(letterData.gstAmount || 0)));
    const acceptedAt = new Date().toLocaleString('en-IN', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
    });
    const rows = [
        { text: 'SANCTION LETTER', bold: true, size: 18 },
        { text: `Loan ID: ${loanId}`, bold: true, gapAfter: 8 },
        { text: `Date: ${letterData.today}` },
        { text: `Subject: Short Term Personal Loan from ${lenderName}`, gapAfter: 8 },
        { text: `Lender: ${lenderName}` },
        { text: `Borrower Name: ${letterData.customerName || 'Customer'}` },
        { text: `Date of Birth: ${letterData.dateOfBirth || '--'}` },
        { text: `Mobile: ${letterData.mobile || '--'}` },
        { text: `Email: ${letterData.email || '--'}` },
        { text: `PAN: ${letterData.panNumber || '--'}` },
        { text: `Address: ${letterData.customerAddress || '--'}` },
        { text: `Aadhaar: ${letterData.aadhaarLast4 ? `XXXX XXXX ${letterData.aadhaarLast4}` : '--'}` },
        { text: `Bank / IFSC: ${letterData.bankName || '--'} / ${letterData.ifscCode || '--'}` },
        { text: `Account Number: ${letterData.accountLast4 ? `XXXXXX${letterData.accountLast4}` : '--'}`, gapAfter: 8 },
        { text: 'Sanction Summary', bold: true, size: 14 },
        { text: `Loan Amount: ${toCurrency(letterData.sanctionedAmount)}` },
        { text: 'Interest Rate: 1% per day' },
        { text: `Processing Fee inclusive of GST: ${toCurrency(processingFeeInclusive)}` },
        { text: 'Late Fee: 1.9% per day on overdue amount' },
        { text: 'Maximum Interest Rate: 30% per month', gapAfter: 8 },
        { text: 'Key Fact Statement (KFS)', bold: true, size: 14 },
        { text: `Name of Lender: ${lenderName}` },
        { text: `Loan Service Provider / DLA: ${brandName}` },
        { text: `Sanctioned Amount: ${toCurrency(letterData.sanctionedAmount)}` },
        { text: `Processing Fee: ${toCurrency(letterData.processingFee)}` },
        { text: `GST: ${toCurrency(letterData.gstAmount)}` },
        { text: `Total Fees: ${toCurrency(processingFeeInclusive)}` },
        { text: `Net Disbursed Amount: ${toCurrency(letterData.finalDisbursement)}` },
        { text: `Total Interest Charge: ${toCurrency(letterData.totalInterestCharge)}` },
        { text: `Total Repayment Amount: ${toCurrency(letterData.totalRepaymentAmount)}` },
        { text: `Repayment Date: ${letterData.repaymentDate}` },
        { text: `Tenure: ${letterData.tenureDays} Days` },
        { text: 'Repayment Frequency: One Time Only' },
        { text: 'Number of Installments: 1', gapAfter: 8 },
        { text: 'Grievance Redressal Mechanism', bold: true, size: 14 },
        { text: `For support, write to ${supportEmail} or ${grievanceEmail}. Contact number: ${supportPhone}.`, gapAfter: 8 },
        { text: 'Repayment Schedule', bold: true, size: 14 },
        { text: `Principal: ${toCurrency(letterData.sanctionedAmount)}` },
        { text: `Interest: ${toCurrency(letterData.totalInterestCharge)}` },
        { text: `Fees: ${toCurrency(processingFeeInclusive)}` },
        { text: `Due Date: ${letterData.repaymentDate}` },
        { text: `Repayable: ${toCurrency(letterData.totalRepaymentAmount)}`, gapAfter: 8 },
        { text: 'This sanction letter is generated from the borrower profile, PAN, bank verification and selected loan values captured in the loan journey.' },
        { pageBreak: true },
        { text: 'Loan Cum Commercial Terms', bold: true, size: 16, gapAfter: 8 },
        { text: 'By proceeding with this loan, the borrower confirms having read, understood and accepted the terms, key fact statement, repayment schedule and recovery mechanism communicated by the lender.' },
        { text: 'The borrower confirms that the information and documents provided including name, PAN, date of birth, address, mobile number and bank details are true and complete, and that the sanctioned loan shall be used for the declared purpose only.' },
        { text: 'Default or delayed repayment may attract penal charges and may be reported to credit bureaus and other authorities as required by law.', gapAfter: 12 },
        { text: 'DOCUMENT ESIGNED BY', bold: true, size: 14 },
        { text: `${lenderName}`, bold: true, size: 14 },
        { text: `Designation: ${signatoryRole}` },
        { text: `On behalf of: ${lenderName}` },
        { text: `Borrower: ${letterData.customerName || 'Customer'}` },
        { text: `Loan ID: ${loanId}` },
        { text: `PAN: ${letterData.panNumber || '--'}` },
        { text: `Loan Amount: ${toCurrency(letterData.sanctionedAmount)}` },
        { text: `Accepted on: ${acceptedAt}` }
    ];

    const pageContents = [];
    let y = 800;
    let content = 'BT\n';

    const pushLine = (lineText, { bold = false, size = 11, gapAfter = 0 } = {}) => {
        const escaped = sanitizePdfText(lineText);
        const fontKey = bold ? '/F2' : '/F1';
        content += `${fontKey} ${size} Tf\n1 0 0 1 40 ${y} Tm\n(${escaped}) Tj\n`;
        y -= size + 8 + gapAfter;
    };

    rows.forEach((row) => {
        if (row.pageBreak) {
            content += 'ET\n';
            pageContents.push(content);
            content = 'BT\n';
            y = 800;
            return;
        }
        const wrapped = wrapPdfLine(row.text, row.bold ? 70 : 88);
        wrapped.forEach((line, index) => {
            if (y < 60) {
                content += 'ET\n';
                pageContents.push(content);
                content = 'BT\n';
                y = 800;
            }
            pushLine(line, {
                bold: row.bold,
                size: row.size || 11,
                gapAfter: index === wrapped.length - 1 ? row.gapAfter || 0 : 0
            });
        });
    });

    content += 'ET\n';
    pageContents.push(content);

    await fs.promises.writeFile(pdfPath, buildSimplePdfBuffer(pageContents));
    return { tempDir, pdfPath };
}
const normalizeKioskIdInput = (value) => String(value || '').trim();
const isNumeric = (value) => /^[0-9]+$/.test(String(value || '').trim());

async function resolveKioskId(kioskValue) {
    const raw = normalizeKioskIdInput(kioskValue);
    if (!raw) return null;

    if (isNumeric(raw)) return Number(raw);

    const byUuid = await db.query('SELECT id FROM kiosks WHERE kiosk_uuid = ? LIMIT 1', [raw]);
    if (byUuid.length > 0) return byUuid[0].id;

    return null;
}

async function ensurePanDetailsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS pan_details (
            id INT AUTO_INCREMENT PRIMARY KEY,
            user_id INT NULL,
            mobile_number VARCHAR(15) NOT NULL,
            pan VARCHAR(10) NOT NULL,
            pan_type VARCHAR(50) NULL,
            fullname VARCHAR(255) NULL,
            first_name VARCHAR(100) NULL,
            middle_name VARCHAR(100) NULL,
            last_name VARCHAR(100) NULL,
            gender VARCHAR(20) NULL,
            aadhaar_number VARCHAR(50) NULL,
            aadhaar_linked BOOLEAN NULL,
            dob VARCHAR(50) NULL,
            mobile VARCHAR(30) NULL,
            email VARCHAR(255) NULL,
            address_json JSON NULL,
            api_result_code INT NULL,
            request_id VARCHAR(100) NULL,
            client_ref_num VARCHAR(100) NULL,
            response_payload JSON NULL,
            verified_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_pan_details_mobile (mobile_number),
            INDEX idx_pan_details_pan (pan)
        )
    `;
    await db.execute(sql);
}

async function ensureUserPanAuditLogsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS user_pan_audit_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            user_id INT NULL,
            mobile_number VARCHAR(15) NULL,
            route_path VARCHAR(255) NULL,
            action VARCHAR(40) NOT NULL,
            old_pan_number VARCHAR(10) NULL,
            new_pan_number VARCHAR(10) NULL,
            attempted_pan_number VARCHAR(10) NULL,
            reason VARCHAR(255) NULL,
            request_payload JSON NULL,
            ip_address VARCHAR(100) NULL,
            user_agent VARCHAR(500) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_user_pan_audit_user (user_id),
            INDEX idx_user_pan_audit_mobile (mobile_number),
            INDEX idx_user_pan_audit_action (action),
            INDEX idx_user_pan_audit_created (created_at)
        )
    `;
    await db.execute(sql);
}

async function ensureEmailOtpTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS email_otps (
            id INT AUTO_INCREMENT PRIMARY KEY,
            email VARCHAR(255) NOT NULL,
            otp_code VARCHAR(10) NOT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            expires_at TIMESTAMP DEFAULT (CURRENT_TIMESTAMP + INTERVAL 10 MINUTE),
            is_used BOOLEAN DEFAULT FALSE,
            INDEX idx_email_otp (email, otp_code)
        )
    `;
    await db.execute(sql);
}

async function ensureTroubleLoginRequestsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS trouble_login_requests (
            id INT AUTO_INCREMENT PRIMARY KEY,
            contact_number VARCHAR(15) NOT NULL,
            email VARCHAR(255) NOT NULL,
            pan_number VARCHAR(10) NOT NULL,
            issue_description TEXT NOT NULL,
            kiosk_id VARCHAR(64) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_trouble_login_contact (contact_number),
            INDEX idx_trouble_login_pan (pan_number),
            INDEX idx_trouble_login_created (created_at)
        )
    `;
    await db.execute(sql);
}

async function ensureLoanJourneysTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS loan_journeys (
            id INT AUTO_INCREMENT PRIMARY KEY,
            loan_id VARCHAR(32) NOT NULL UNIQUE,
            user_id INT NULL,
            mobile_number VARCHAR(15) NULL,
            email VARCHAR(255) NOT NULL,
            customer_name VARCHAR(255) NULL,
            customer_address TEXT NULL,
            date_of_birth VARCHAR(50) NULL,
            pan_number VARCHAR(10) NULL,
            aadhaar_request_id VARCHAR(100) NULL,
            aadhaar_last4 VARCHAR(4) NULL,
            stage ENUM('EMAIL_AADHAAR_VERIFIED','SUMMARY_CONFIRMED','DISBURSEMENT_READY','DISBURSED') DEFAULT 'EMAIL_AADHAAR_VERIFIED',
            sanctioned_amount DECIMAL(15, 2) NOT NULL,
            processing_fee DECIMAL(15, 2) NOT NULL,
            gst_amount DECIMAL(15, 2) NOT NULL,
            final_disbursement DECIMAL(15, 2) NOT NULL,
            tenure_days INT NOT NULL DEFAULT 30,
            total_interest_charge DECIMAL(15, 2) NOT NULL DEFAULT 0,
            total_repayment_amount DECIMAL(15, 2) NOT NULL DEFAULT 0,
            repayment_date VARCHAR(32) NULL,
            bank_name VARCHAR(100) NULL,
            account_last4 VARCHAR(4) NULL,
            ifsc_code VARCHAR(11) NULL,
            sanction_letter_html LONGTEXT NULL,
            sanction_letter_sent_at DATETIME NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_loan_journeys_user_id (user_id),
            INDEX idx_loan_journeys_mobile (mobile_number),
            INDEX idx_loan_journeys_email (email),
            INDEX idx_loan_journeys_stage (stage),
            CONSTRAINT fk_loan_journeys_user
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        )
    `;
    await db.execute(sql);

    await ensureTableColumn('loan_journeys', 'customer_name', 'VARCHAR(255) NULL');
    await ensureTableColumn('loan_journeys', 'customer_address', 'TEXT NULL');
    await ensureTableColumn('loan_journeys', 'date_of_birth', 'VARCHAR(50) NULL');
    await ensureTableColumn('loan_journeys', 'aadhaar_request_id', 'VARCHAR(100) NULL');
    await ensureTableColumn('loan_journeys', 'tenure_days', 'INT NOT NULL DEFAULT 30');
    await ensureTableColumn('loan_journeys', 'total_interest_charge', 'DECIMAL(15, 2) NOT NULL DEFAULT 0');
    await ensureTableColumn('loan_journeys', 'total_repayment_amount', 'DECIMAL(15, 2) NOT NULL DEFAULT 0');
    await ensureTableColumn('loan_journeys', 'repayment_date', 'VARCHAR(32) NULL');

    await db.execute(
        `DELETE lj
         FROM loan_journeys lj
         LEFT JOIN users u ON u.id = lj.user_id
         WHERE lj.user_id IS NOT NULL
           AND u.id IS NULL`
    );

    const loanJourneyUserFk = await db.query(
        `SELECT CONSTRAINT_NAME
         FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'loan_journeys'
           AND COLUMN_NAME = 'user_id'
           AND REFERENCED_TABLE_NAME = 'users'
         LIMIT 1`
    );
    if (!loanJourneyUserFk.length) {
        await db.execute(
            `ALTER TABLE loan_journeys
             ADD CONSTRAINT fk_loan_journeys_user
             FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE`
        );
    }
}

async function ensureEAadhaarVerificationsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS e_aadhaar_verifications (
            id INT AUTO_INCREMENT PRIMARY KEY,
            request_id VARCHAR(100) NOT NULL UNIQUE,
            user_id INT NULL,
            mobile_number VARCHAR(15) NULL,
            email VARCHAR(255) NULL,
            name VARCHAR(255) NULL,
            masked_uid VARCHAR(20) NULL,
            aadhaar_last4 VARCHAR(4) NULL,
            dob VARCHAR(20) NULL,
            gender VARCHAR(20) NULL,
            address TEXT NULL,
            district VARCHAR(120) NULL,
            city VARCHAR(120) NULL,
            state VARCHAR(120) NULL,
            pincode VARCHAR(12) NULL,
            country VARCHAR(120) NULL,
            photo_url TEXT NULL,
            aadhaar_pdf_url TEXT NULL,
            aadhaar_jpeg_url TEXT NULL,
            x509_subject_name VARCHAR(255) NULL,
            valid_aadhaar_dsc VARCHAR(10) NULL,
            response_payload JSON NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_e_aadhaar_mobile (mobile_number),
            INDEX idx_e_aadhaar_email (email)
        )
    `;
    await db.execute(sql);
}

async function ensureTableColumn(tableName, columnName, definitionSql) {
    const rows = await db.query(
        `SELECT 1
         FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = ?
           AND COLUMN_NAME = ?
         LIMIT 1`,
        [tableName, columnName]
    );
    if (rows.length) return;
    await db.execute(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definitionSql}`);
}

async function ensureDatabaseExists(databaseName) {
    const normalized = String(databaseName || '').trim();
    if (!normalized) {
        throw new Error('Database name is required');
    }
    await db.execute(`CREATE DATABASE IF NOT EXISTS \`${normalized}\``);
}

async function ensureSanctionEmailRetryJobsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS sanction_email_retry_jobs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            loan_id VARCHAR(32) NOT NULL UNIQUE,
            status ENUM('PENDING', 'SENT', 'FAILED') NOT NULL DEFAULT 'PENDING',
            attempt_count INT NOT NULL DEFAULT 0,
            next_attempt_at DATETIME NOT NULL,
            last_attempt_at DATETIME NULL,
            last_error TEXT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_sanction_retry_status_next (status, next_attempt_at),
            INDEX idx_sanction_retry_loan (loan_id)
        )
    `;
    await db.execute(sql);
}

async function ensureVoucherOrdersTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS voucher_orders (
            id INT AUTO_INCREMENT PRIMARY KEY,
            loan_id VARCHAR(32) NOT NULL,
            user_id INT NULL,
            email VARCHAR(255) NULL,
            product_id VARCHAR(120) NOT NULL,
            product_title VARCHAR(255) NULL,
            reference_id VARCHAR(120) NOT NULL UNIQUE,
            hubble_order_id VARCHAR(120) NULL,
            request_id VARCHAR(120) NULL,
            amount DECIMAL(15, 2) NOT NULL DEFAULT 0,
            currency VARCHAR(10) NOT NULL DEFAULT 'INR',
            status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
            voucher_count INT NOT NULL DEFAULT 0,
            vouchers_json JSON NULL,
            customer_details_json JSON NULL,
            recipient_details_json JSON NULL,
            denomination_details_json JSON NULL,
            request_payload JSON NULL,
            response_payload JSON NULL,
            email_sent_at DATETIME NULL,
            email_error TEXT NULL,
            poll_attempt_count INT NOT NULL DEFAULT 0,
            next_poll_at DATETIME NULL,
            last_polled_at DATETIME NULL,
            terminal_at DATETIME NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_voucher_orders_loan (loan_id),
            INDEX idx_voucher_orders_status (status),
            INDEX idx_voucher_orders_hubble_order (hubble_order_id),
            INDEX idx_voucher_orders_next_poll (status, next_poll_at)
        )
    `;
    await executeHubbleDb(sql);
}

async function ensureHubbleWebhookLogsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS hubble_webhook_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            event_type VARCHAR(120) NULL,
            hubble_order_id VARCHAR(120) NULL,
            reference_id VARCHAR(120) NULL,
            request_id VARCHAR(120) NULL,
            signature VARCHAR(255) NULL,
            verified BOOLEAN DEFAULT FALSE,
            payload JSON NULL,
            headers_json JSON NULL,
            ip_address VARCHAR(100) NULL,
            user_agent VARCHAR(500) NULL,
            status VARCHAR(80) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_hubble_webhook_order (hubble_order_id),
            INDEX idx_hubble_webhook_reference (reference_id),
            INDEX idx_hubble_webhook_status (status),
            INDEX idx_hubble_webhook_created_at (created_at)
        )
    `;
    await executeHubbleDb(sql);
}

async function ensureHubbleBrandUpdatesTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS hubble_brand_updates (
            id INT AUTO_INCREMENT PRIMARY KEY,
            product_id VARCHAR(120) NOT NULL,
            product_status VARCHAR(32) NULL,
            denomination_type VARCHAR(32) NULL,
            denominations_json JSON NULL,
            amount_restrictions_json JSON NULL,
            payload JSON NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            UNIQUE KEY uniq_hubble_brand_product (product_id),
            INDEX idx_hubble_brand_status (product_status),
            INDEX idx_hubble_brand_updated_at (updated_at)
        )
    `;
    await executeHubbleDb(sql);
}

async function ensureHubbleWalletAlertsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS hubble_wallet_alerts (
            id INT AUTO_INCREMENT PRIMARY KEY,
            balance DECIMAL(15, 2) NULL,
            threshold_amount DECIMAL(15, 2) NULL,
            payload JSON NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_hubble_wallet_alert_created_at (created_at),
            INDEX idx_hubble_wallet_alert_threshold (threshold_amount)
        )
    `;
    await executeHubbleDb(sql);
}

async function ensureBankVerificationLogsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS bank_verification_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            mobile_number VARCHAR(15) NULL,
            beneficiary_name VARCHAR(255) NULL,
            account_last4 VARCHAR(4) NULL,
            ifsc_code VARCHAR(11) NULL,
            request_payload JSON NULL,
            response_payload JSON NULL,
            verification_status VARCHAR(32) NULL,
            reason VARCHAR(255) NULL,
            provider_reference_id VARCHAR(128) NULL,
            ip_address VARCHAR(64) NULL,
            user_agent VARCHAR(512) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_bank_verification_mobile (mobile_number),
            INDEX idx_bank_verification_status (verification_status),
            INDEX idx_bank_verification_created_at (created_at)
        )
    `;
    await db.execute(sql);
}

async function ensurePennyDropLogsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS penny_drop_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            user_id INT NULL,
            mobile_number VARCHAR(15) NULL,
            pan_number VARCHAR(10) NULL,
            account_number VARCHAR(40) NULL,
            ifsc_code VARCHAR(11) NULL,
            beneficiary_name VARCHAR(255) NULL,
            email VARCHAR(255) NULL,
            user_validation_status VARCHAR(32) NULL,
            penny_drop_status VARCHAR(32) NULL,
            failure_stage VARCHAR(64) NULL,
            reason VARCHAR(255) NULL,
            provider_reference_id VARCHAR(128) NULL,
            request_payload JSON NULL,
            response_payload JSON NULL,
            ip_address VARCHAR(64) NULL,
            user_agent VARCHAR(512) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_penny_drop_user_id (user_id),
            INDEX idx_penny_drop_mobile (mobile_number),
            INDEX idx_penny_drop_pan (pan_number),
            INDEX idx_penny_drop_status (penny_drop_status),
            INDEX idx_penny_drop_created_at (created_at)
        )
    `;
    await db.execute(sql);
}

async function ensureFaceMatchLogsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS face_match_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            user_id INT NULL,
            mobile_number VARCHAR(15) NULL,
            email VARCHAR(255) NULL,
            aadhaar_request_id VARCHAR(100) NULL,
            aadhaar_image_url TEXT NULL,
            selfie_image_url TEXT NULL,
            provider_name VARCHAR(50) NOT NULL DEFAULT 'aws-rekognition',
            similarity_score DECIMAL(5,2) NULL,
            threshold_score DECIMAL(5,2) NULL,
            match_status VARCHAR(32) NULL,
            reason VARCHAR(255) NULL,
            request_payload JSON NULL,
            response_payload JSON NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_face_match_user (user_id),
            INDEX idx_face_match_mobile (mobile_number),
            INDEX idx_face_match_email (email),
            INDEX idx_face_match_aadhaar_request (aadhaar_request_id),
            INDEX idx_face_match_status (match_status)
        )
    `;
    await db.execute(sql);
}

async function ensureEsignLogsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS esign_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            endpoint VARCHAR(64) NOT NULL,
            flow_type VARCHAR(32) NULL,
            loan_id VARCHAR(32) NULL,
            user_id INT NULL,
            mobile_number VARCHAR(15) NULL,
            email VARCHAR(255) NULL,
            customer_name VARCHAR(255) NULL,
            signer_name VARCHAR(255) NULL,
            signer_designation VARCHAR(255) NULL,
            certificate_id VARCHAR(255) NULL,
            provider_reference_id VARCHAR(128) NULL,
            request_payload JSON NULL,
            response_payload LONGTEXT NULL,
            status VARCHAR(32) NULL,
            reason VARCHAR(255) NULL,
            ip_address VARCHAR(64) NULL,
            user_agent VARCHAR(512) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_esign_logs_endpoint (endpoint),
            INDEX idx_esign_logs_flow_type (flow_type),
            INDEX idx_esign_logs_loan_id (loan_id),
            INDEX idx_esign_logs_mobile (mobile_number),
            INDEX idx_esign_logs_status (status),
            INDEX idx_esign_logs_created_at (created_at)
        )
    `;
    await db.execute(sql);
}

async function ensureMoneyoneConsentLogsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS moneyone_consent_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            user_id INT NULL,
            mobile_number VARCHAR(15) NULL,
            email VARCHAR(255) NULL,
            consent_handle VARCHAR(120) NULL,
            consent_id VARCHAR(120) NULL,
            vua VARCHAR(120) NULL,
            account_id VARCHAR(120) NULL,
            product_id VARCHAR(120) NULL,
            fetch_type VARCHAR(40) NULL,
            status VARCHAR(80) NULL,
            redirect_url TEXT NULL,
            request_payload JSON NULL,
            response_payload JSON NULL,
            ip_address VARCHAR(100) NULL,
            user_agent VARCHAR(500) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_moneyone_consent_handle (consent_handle),
            INDEX idx_moneyone_consent_id (consent_id),
            INDEX idx_moneyone_consent_user (user_id),
            INDEX idx_moneyone_consent_mobile (mobile_number)
        )
    `;
    await db.execute(sql);
}

async function ensureMoneyoneWebhookLogsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS moneyone_webhook_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            consent_handle VARCHAR(120) NULL,
            consent_id VARCHAR(120) NULL,
            event_type VARCHAR(80) NULL,
            event_status VARCHAR(120) NULL,
            vua VARCHAR(120) NULL,
            account_id VARCHAR(120) NULL,
            product_id VARCHAR(120) NULL,
            session_id VARCHAR(120) NULL,
            signature VARCHAR(255) NULL,
            verified BOOLEAN DEFAULT FALSE,
            payload JSON NULL,
            ip_address VARCHAR(100) NULL,
            user_agent VARCHAR(500) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_moneyone_webhook_consent_handle (consent_handle),
            INDEX idx_moneyone_webhook_consent_id (consent_id),
            INDEX idx_moneyone_webhook_event_status (event_status)
        )
    `;
    await db.execute(sql);
}

async function ensureMoneyoneFiDataLogsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS moneyone_fi_data_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            user_id INT NULL,
            mobile_number VARCHAR(15) NULL,
            email VARCHAR(255) NULL,
            consent_handle VARCHAR(120) NULL,
            consent_id VARCHAR(120) NULL,
            session_id VARCHAR(120) NULL,
            fi_request_id VARCHAR(120) NULL,
            status VARCHAR(80) NULL,
            request_payload JSON NULL,
            response_payload LONGTEXT NULL,
            analysis_payload JSON NULL,
            ip_address VARCHAR(100) NULL,
            user_agent VARCHAR(500) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_moneyone_fi_consent_handle (consent_handle),
            INDEX idx_moneyone_fi_consent_id (consent_id),
            INDEX idx_moneyone_fi_session_id (session_id)
        )
    `;
    await db.execute(sql);
}

async function ensureMoneyoneSessionsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS moneyone_sessions (
            id INT AUTO_INCREMENT PRIMARY KEY,
            loan_id VARCHAR(32) NULL,
            user_id INT NULL,
            mobile_number VARCHAR(15) NULL,
            email VARCHAR(255) NULL,
            consent_handle VARCHAR(120) NULL,
            consent_id VARCHAR(120) NULL,
            session_id VARCHAR(120) NULL,
            fi_request_id VARCHAR(120) NULL,
            vua VARCHAR(120) NULL,
            account_id VARCHAR(120) NULL,
            product_id VARCHAR(120) NULL,
            fetch_type VARCHAR(40) NULL,
            status VARCHAR(80) NULL,
            last_event_type VARCHAR(80) NULL,
            last_event_status VARCHAR(120) NULL,
            redirect_url TEXT NULL,
            source VARCHAR(32) NULL,
            request_payload JSON NULL,
            response_payload JSON NULL,
            analysis_payload JSON NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_moneyone_sessions_loan (loan_id),
            INDEX idx_moneyone_sessions_user (user_id),
            INDEX idx_moneyone_sessions_mobile (mobile_number),
            INDEX idx_moneyone_sessions_mobile_status_updated (mobile_number, status, updated_at, id),
            INDEX idx_moneyone_sessions_mobile_updated (mobile_number, updated_at, id),
            INDEX idx_moneyone_sessions_consent_handle (consent_handle),
            INDEX idx_moneyone_sessions_consent_id (consent_id),
            INDEX idx_moneyone_sessions_session_id (session_id),
            INDEX idx_moneyone_sessions_fi_request_id (fi_request_id)
        )
    `;
    await db.execute(sql);

    try {
        await db.execute(
            'ALTER TABLE moneyone_sessions ADD INDEX idx_moneyone_sessions_mobile_status_updated (mobile_number, status, updated_at, id)'
        );
    } catch (error) {
        if (error?.code !== 'ER_DUP_KEYNAME') throw error;
    }

    try {
        await db.execute(
            'ALTER TABLE moneyone_sessions ADD INDEX idx_moneyone_sessions_mobile_updated (mobile_number, updated_at, id)'
        );
    } catch (error) {
        if (error?.code !== 'ER_DUP_KEYNAME') throw error;
    }
}

async function ensureGeneralWebhookLogsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS general_webhook_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            source VARCHAR(120) NULL,
            event_type VARCHAR(120) NULL,
            reference_id VARCHAR(160) NULL,
            signature VARCHAR(255) NULL,
            verified BOOLEAN DEFAULT FALSE,
            payload JSON NULL,
            headers_json JSON NULL,
            ip_address VARCHAR(100) NULL,
            user_agent VARCHAR(500) NULL,
            status VARCHAR(80) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_general_webhook_source (source),
            INDEX idx_general_webhook_event_type (event_type),
            INDEX idx_general_webhook_reference_id (reference_id),
            INDEX idx_general_webhook_status (status),
            INDEX idx_general_webhook_created_at (created_at)
        )
    `;
    await executeWebhookDb(sql);
}

async function ensureCamsWebhookEventsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS cams_webhook_events (
            id INT AUTO_INCREMENT PRIMARY KEY,
            source VARCHAR(80) NULL,
            purpose VARCHAR(120) NULL,
            version VARCHAR(32) NULL,
            timestamp_utc VARCHAR(64) NULL,
            txnid VARCHAR(160) NULL,
            clienttxnid VARCHAR(160) NULL,
            customer_id VARCHAR(160) NULL,
            notifier_type VARCHAR(80) NULL,
            notifier_id VARCHAR(160) NULL,
            fip_id VARCHAR(160) NULL,
            consent_id VARCHAR(160) NULL,
            consent_handle VARCHAR(160) NULL,
            consent_status VARCHAR(80) NULL,
            masked_account_number VARCHAR(80) NULL,
            acc_ref_number VARCHAR(160) NULL,
            data_requested VARCHAR(120) NULL,
            encryption_enabled BOOLEAN NULL,
            signature VARCHAR(255) NULL,
            verified BOOLEAN DEFAULT FALSE,
            status VARCHAR(80) NULL,
            redirect_target TEXT NULL,
            query_json JSON NULL,
            body_json JSON NULL,
            headers_json JSON NULL,
            ip_address VARCHAR(100) NULL,
            user_agent VARCHAR(500) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_cams_webhook_purpose (purpose),
            INDEX idx_cams_webhook_clienttxnid (clienttxnid),
            INDEX idx_cams_webhook_customer_id (customer_id),
            INDEX idx_cams_webhook_consent_handle (consent_handle),
            INDEX idx_cams_webhook_consent_id (consent_id),
            INDEX idx_cams_webhook_status (status),
            INDEX idx_cams_webhook_created (created_at)
        )
    `;
    await executeWebhookDb(sql);
}

async function ensureCamsProcessedDataTables() {
    await executeWebhookDb(
        `CREATE TABLE IF NOT EXISTS cams_processed_data_batches (
            id INT AUTO_INCREMENT PRIMARY KEY,
            general_webhook_log_id INT NULL,
            cams_webhook_event_id INT NULL,
            source VARCHAR(80) NULL,
            purpose VARCHAR(120) NULL,
            consent_id VARCHAR(160) NULL,
            consent_handle VARCHAR(160) NULL,
            clienttxnid VARCHAR(160) NULL,
            txnid VARCHAR(160) NULL,
            customer_id VARCHAR(160) NULL,
            masked_account_number VARCHAR(80) NULL,
            acc_ref_number VARCHAR(160) NULL,
            fi_type VARCHAR(80) NULL,
            fip_id VARCHAR(160) NULL,
            fip_name VARCHAR(255) NULL,
            data_ref_no VARCHAR(160) NULL,
            pan VARCHAR(20) NULL,
            is_pfm_enabled BOOLEAN NULL,
            payload_timestamp_utc VARCHAR(64) NULL,
            batch_status VARCHAR(80) NULL,
            total_accounts INT NOT NULL DEFAULT 0,
            total_categories INT NOT NULL DEFAULT 0,
            total_transactions INT NOT NULL DEFAULT 0,
            raw_data_detail_json JSON NULL,
            txn_data_json JSON NULL,
            json_data_json JSON NULL,
            report_data_json JSON NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_cams_processed_batches_general_log (general_webhook_log_id),
            INDEX idx_cams_processed_batches_event_log (cams_webhook_event_id),
            INDEX idx_cams_processed_batches_consent_id (consent_id),
            INDEX idx_cams_processed_batches_clienttxnid (clienttxnid),
            INDEX idx_cams_processed_batches_customer_id (customer_id),
            INDEX idx_cams_processed_batches_created_at (created_at)
        )`
    );

    await executeWebhookDb(
        `CREATE TABLE IF NOT EXISTS cams_processed_accounts (
            id INT AUTO_INCREMENT PRIMARY KEY,
            batch_id INT NOT NULL,
            entity_index INT NOT NULL DEFAULT 0,
            acc_type VARCHAR(80) NULL,
            account_number_masked VARCHAR(80) NULL,
            bank_name VARCHAR(255) NULL,
            current_balance DECIMAL(18, 2) NULL,
            end_date VARCHAR(32) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_cams_processed_accounts_batch_id (batch_id),
            INDEX idx_cams_processed_accounts_bank_name (bank_name)
        )`
    );

    await executeWebhookDb(
        `CREATE TABLE IF NOT EXISTS cams_processed_category_summaries (
            id INT AUTO_INCREMENT PRIMARY KEY,
            account_id INT NOT NULL,
            category_index INT NOT NULL DEFAULT 0,
            category_name VARCHAR(120) NULL,
            total_amount DECIMAL(18, 2) NULL,
            transaction_count INT NOT NULL DEFAULT 0,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_cams_processed_categories_account_id (account_id),
            INDEX idx_cams_processed_categories_name (category_name)
        )`
    );

    await executeWebhookDb(
        `CREATE TABLE IF NOT EXISTS cams_processed_transactions (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            account_id INT NOT NULL,
            category_summary_id INT NULL,
            category_name VARCHAR(120) NULL,
            txn_index INT NOT NULL DEFAULT 0,
            txn_id VARCHAR(160) NULL,
            transaction_timestamp VARCHAR(64) NULL,
            txn_type VARCHAR(32) NULL,
            amount DECIMAL(18, 2) NULL,
            classification VARCHAR(160) NULL,
            counter_party VARCHAR(255) NULL,
            current_balance DECIMAL(18, 2) NULL,
            instrument VARCHAR(120) NULL,
            txn_mode VARCHAR(80) NULL,
            narration TEXT NULL,
            purpose VARCHAR(120) NULL,
            reference_id VARCHAR(255) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_cams_processed_transactions_account_id (account_id),
            INDEX idx_cams_processed_transactions_category_name (category_name),
            INDEX idx_cams_processed_transactions_txn_id (txn_id),
            INDEX idx_cams_processed_transactions_timestamp (transaction_timestamp)
        )`
    );

    await executeWebhookDb(
        `CREATE TABLE IF NOT EXISTS cams_salary_profiles (
            id INT AUTO_INCREMENT PRIMARY KEY,
            batch_id INT NOT NULL,
            general_webhook_log_id INT NULL,
            cams_webhook_event_id INT NULL,
            source VARCHAR(80) NULL,
            consent_id VARCHAR(160) NULL,
            consent_handle VARCHAR(160) NULL,
            clienttxnid VARCHAR(160) NULL,
            txnid VARCHAR(160) NULL,
            customer_id VARCHAR(160) NULL,
            mobile_number VARCHAR(20) NULL,
            pan_number VARCHAR(20) NULL,
            aadhaar_last4 VARCHAR(4) NULL,
            full_name VARCHAR(255) NULL,
            bank_name VARCHAR(255) NULL,
            account_type VARCHAR(80) NULL,
            account_number_masked VARCHAR(80) NULL,
            account_last4 VARCHAR(4) NULL,
            ifsc_code VARCHAR(11) NULL,
            salary_amount DECIMAL(18, 2) NULL,
            latest_salary_amount DECIMAL(18, 2) NULL,
            latest_salary_date VARCHAR(64) NULL,
            latest_salary_narration TEXT NULL,
            salary_credit_count INT NOT NULL DEFAULT 0,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_cams_salary_profiles_batch_id (batch_id),
            INDEX idx_cams_salary_profiles_mobile (mobile_number),
            INDEX idx_cams_salary_profiles_pan (pan_number),
            INDEX idx_cams_salary_profiles_customer_id (customer_id),
            INDEX idx_cams_salary_profiles_account_last4 (account_last4)
        )`
    );

    await executeWebhookDb(
        `CREATE TABLE IF NOT EXISTS cams_push_data_records (
            id INT AUTO_INCREMENT PRIMARY KEY,
            general_webhook_log_id INT NULL,
            cams_webhook_event_id INT NULL,
            source VARCHAR(80) NULL,
            purpose VARCHAR(120) NULL,
            consent_id VARCHAR(160) NULL,
            consent_handle VARCHAR(160) NULL,
            clienttxnid VARCHAR(160) NULL,
            txnid VARCHAR(160) NULL,
            customer_id VARCHAR(160) NULL,
            mobile_number VARCHAR(20) NULL,
            pan VARCHAR(20) NULL,
            fip_id VARCHAR(160) NULL,
            fip_name VARCHAR(255) NULL,
            acc_ref_number VARCHAR(160) NULL,
            masked_account_number VARCHAR(80) NULL,
            payload_timestamp_utc VARCHAR(64) NULL,
            status VARCHAR(80) NULL,
            error_message TEXT NULL,
            data_requested VARCHAR(255) NULL,
            json_data_json LONGTEXT NULL,
            pdf_base64 LONGTEXT NULL,
            pdf_binary LONGTEXT NULL,
            raw_data_detail_json LONGTEXT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_cams_push_data_general_log (general_webhook_log_id),
            INDEX idx_cams_push_data_event_log (cams_webhook_event_id),
            INDEX idx_cams_push_data_consent_id (consent_id),
            INDEX idx_cams_push_data_customer_id (customer_id),
            INDEX idx_cams_push_data_mobile (mobile_number),
            INDEX idx_cams_push_data_created_at (created_at)
        )`
    );
}

async function upsertMoneyoneSession(details = {}) {
    const loanId = String(details.loanId || '').trim() || null;
    const userId = details.userId ? Number(details.userId) : null;
    const mobileNumber = String(details.mobileNumber || '').trim() || null;
    const email = String(details.email || '').trim().toLowerCase() || null;
    const consentHandle = String(details.consentHandle || '').trim() || null;
    const consentId = String(details.consentId || '').trim() || null;
    const sessionId = String(details.sessionId || '').trim() || null;
    const fiRequestId = String(details.fiRequestId || '').trim() || null;

    const lookupClauses = [];
    const lookupParams = [];
    if (consentHandle) {
        lookupClauses.push('consent_handle = ?');
        lookupParams.push(consentHandle);
    }
    if (consentId) {
        lookupClauses.push('consent_id = ?');
        lookupParams.push(consentId);
    }
    if (sessionId) {
        lookupClauses.push('session_id = ?');
        lookupParams.push(sessionId);
    }
    if (fiRequestId) {
        lookupClauses.push('fi_request_id = ?');
        lookupParams.push(fiRequestId);
    }
    if (loanId) {
        lookupClauses.push('loan_id = ?');
        lookupParams.push(loanId);
    }
    if (!lookupClauses.length && userId) {
        lookupClauses.push('user_id = ?');
        lookupParams.push(userId);
    }
    if (!lookupClauses.length && mobileNumber) {
        lookupClauses.push('mobile_number = ?');
        lookupParams.push(mobileNumber);
    }

    let existing = null;
    if (lookupClauses.length) {
        const rows = await db.query(
            `SELECT id
             FROM moneyone_sessions
             WHERE ${lookupClauses.join(' OR ')}
             ORDER BY updated_at DESC, id DESC
             LIMIT 1`,
            lookupParams
        );
        existing = rows[0] || null;
    }

    const payload = {
        loan_id: loanId,
        user_id: userId,
        mobile_number: mobileNumber,
        email,
        consent_handle: consentHandle,
        consent_id: consentId,
        session_id: sessionId,
        fi_request_id: fiRequestId,
        vua: String(details.vua || '').trim() || null,
        account_id: String(details.accountId || '').trim() || null,
        product_id: String(details.productId || '').trim() || null,
        fetch_type: String(details.fetchType || '').trim() || null,
        status: String(details.status || '').trim() || null,
        last_event_type: String(details.lastEventType || '').trim() || null,
        last_event_status: String(details.lastEventStatus || '').trim() || null,
        redirect_url: String(details.redirectUrl || '').trim() || null,
        source: String(details.source || '').trim() || null,
        request_payload: details.requestPayload == null ? null : JSON.stringify(details.requestPayload),
        response_payload: details.responsePayload == null ? null : JSON.stringify(details.responsePayload),
        analysis_payload: details.analysisPayload == null ? null : JSON.stringify(details.analysisPayload)
    };

    if (existing?.id) {
        const setClauses = [];
        const values = [];
        Object.entries(payload).forEach(([key, value]) => {
            if (value === null || typeof value === 'undefined') return;
            setClauses.push(`${key} = ?`);
            values.push(value);
        });
        if (setClauses.length) {
            values.push(existing.id);
            await db.execute(
                `UPDATE moneyone_sessions
                 SET ${setClauses.join(', ')}
                 WHERE id = ?`,
                values
            );
        }
        return existing.id;
    }

    const keys = [];
    const placeholders = [];
    const values = [];
    Object.entries(payload).forEach(([key, value]) => {
        if (value === null || typeof value === 'undefined') return;
        keys.push(key);
        placeholders.push('?');
        values.push(value);
    });
    if (!keys.length) return null;
    const result = await db.execute(
        `INSERT INTO moneyone_sessions (${keys.join(', ')})
         VALUES (${placeholders.join(', ')})`,
        values
    );
    return result.insertId || null;
}

async function findMoneyoneSessionForWebhook(details = {}) {
    const consentId = String(details.consentId || '').trim() || null;
    const consentHandle = String(details.consentHandle || '').trim() || null;
    const sessionId = String(details.sessionId || '').trim() || null;
    const clientTxnId = String(details.clienttxnid || details.clientTxnId || '').trim() || null;
    const mobileNumber = String(details.mobileNumber || '').trim() || null;
    const reusableStatuses = ['PENDING', 'CONSENT_CREATED', 'CONSENT_APPROVED', 'ACTIVE', 'DATA_PUSH_RECEIVED'];

    const compareMoneyoneSessions = (left, right) => {
        if (!left) return right || null;
        if (!right) return left || null;
        const leftUpdated = new Date(left.updated_at || left.created_at || 0).getTime() || 0;
        const rightUpdated = new Date(right.updated_at || right.created_at || 0).getTime() || 0;
        if (leftUpdated !== rightUpdated) return leftUpdated > rightUpdated ? left : right;
        return Number(left.id || 0) >= Number(right.id || 0) ? left : right;
    };

    const lookupQueries = [
        consentId
            ? {
                sql: `SELECT *
                      FROM moneyone_sessions
                      WHERE consent_id = ?
                      ORDER BY updated_at DESC, id DESC
                      LIMIT 1`,
                params: [consentId]
            }
            : null,
        consentHandle
            ? {
                sql: `SELECT *
                      FROM moneyone_sessions
                      WHERE consent_handle = ?
                         OR session_id = ?
                         OR JSON_UNQUOTE(JSON_EXTRACT(response_payload, '$.consentHandle')) LIKE ?
                      ORDER BY updated_at DESC, id DESC
                      LIMIT 1`,
                params: [consentHandle, consentHandle, `%${consentHandle}%`]
            }
            : null,
        sessionId
            ? {
                sql: `SELECT *
                      FROM moneyone_sessions
                      WHERE session_id = ?
                         OR consent_handle = ?
                      ORDER BY updated_at DESC, id DESC
                      LIMIT 1`,
                params: [sessionId, sessionId]
            }
            : null,
        clientTxnId
            ? {
                sql: `SELECT *
                      FROM moneyone_sessions
                      WHERE JSON_UNQUOTE(JSON_EXTRACT(response_payload, '$.clienttxnid')) = ?
                         OR JSON_UNQUOTE(JSON_EXTRACT(request_payload, '$.clienttxnid')) = ?
                      ORDER BY updated_at DESC, id DESC
                      LIMIT 1`,
                params: [clientTxnId, clientTxnId]
            }
            : null,
        mobileNumber
            ? {
                sql: `SELECT *
                      FROM moneyone_sessions FORCE INDEX (idx_moneyone_sessions_mobile_updated)
                      WHERE mobile_number = ?
                      ORDER BY updated_at DESC, id DESC
                      LIMIT 1`,
                params: [mobileNumber]
            }
            : null
    ].filter(Boolean);

    for (const lookup of lookupQueries) {
        const rows = await db.query(lookup.sql, lookup.params);
        if (rows.length) {
            return rows[0];
        }
    }

    if (mobileNumber) {
        let bestReusableSession = null;
        for (const status of reusableStatuses) {
            const rows = await db.query(
                `SELECT *
                 FROM moneyone_sessions FORCE INDEX (idx_moneyone_sessions_mobile_status_updated)
                 WHERE mobile_number = ?
                   AND status = ?
                 ORDER BY updated_at DESC, id DESC
                 LIMIT 1`,
                [mobileNumber, status]
            );
            if (rows.length) {
                bestReusableSession = compareMoneyoneSessions(bestReusableSession, rows[0]);
            }
        }
        if (bestReusableSession) {
            return bestReusableSession;
        }
    }

    return null;
}

async function updateMoneyoneSessionById(id, details = {}) {
    if (!id) return null;

    const payload = {
        loan_id: details.loanId == null ? null : String(details.loanId || '').trim() || null,
        user_id: details.userId ? Number(details.userId) : null,
        mobile_number: String(details.mobileNumber || '').trim() || null,
        email: String(details.email || '').trim().toLowerCase() || null,
        consent_handle: String(details.consentHandle || '').trim() || null,
        consent_id: String(details.consentId || '').trim() || null,
        session_id: String(details.sessionId || '').trim() || null,
        fi_request_id: String(details.fiRequestId || '').trim() || null,
        vua: String(details.vua || '').trim() || null,
        account_id: String(details.accountId || '').trim() || null,
        product_id: String(details.productId || '').trim() || null,
        fetch_type: String(details.fetchType || '').trim() || null,
        status: String(details.status || '').trim() || null,
        last_event_type: String(details.lastEventType || '').trim() || null,
        last_event_status: String(details.lastEventStatus || '').trim() || null,
        redirect_url: String(details.redirectUrl || '').trim() || null,
        source: String(details.source || '').trim() || null,
        request_payload: details.requestPayload == null ? null : JSON.stringify(details.requestPayload),
        response_payload: details.responsePayload == null ? null : JSON.stringify(details.responsePayload),
        analysis_payload: details.analysisPayload == null ? null : JSON.stringify(details.analysisPayload)
    };

    const setClauses = [];
    const values = [];
    Object.entries(payload).forEach(([key, value]) => {
        if (value === null || typeof value === 'undefined') return;
        setClauses.push(`${key} = ?`);
        values.push(value);
    });

    if (!setClauses.length) return id;

    values.push(id);
    await db.execute(
        `UPDATE moneyone_sessions
         SET ${setClauses.join(', ')}
         WHERE id = ?`,
        values
    );

    return id;
}

function isReusableFinduitConsentStatus(status) {
    const normalized = String(status || '').trim().toUpperCase();
    return [
        'PENDING',
        'CONSENT_CREATED',
        'CONSENT_PENDING',
        'CONSENT',
        'ACTIVE',
        'WAITING_FOR_CONSENT'
    ].includes(normalized);
}

async function syncMoneyoneSessionFromCamsWebhook(normalized = {}, payload = {}, headersJson = {}) {
    const existing = await findMoneyoneSessionForWebhook({
        consentId: normalized.consentId,
        consentHandle: normalized.consentHandle,
        sessionId: normalized.consentHandle,
        clienttxnid: normalized.clienttxnid,
        mobileNumber: normalized.mobileNumber
    });

    if (existing?.id) {
        await updateMoneyoneSessionById(existing.id, {
            userId: existing.user_id,
            loanId: existing.loan_id,
            mobileNumber: normalized.mobileNumber || existing.mobile_number,
            email: existing.email,
            consentHandle: existing.consent_handle || normalized.consentHandle,
            consentId: normalized.consentId || existing.consent_id,
            sessionId: existing.session_id || existing.consent_handle || normalized.consentHandle,
            fiRequestId: existing.fi_request_id,
            vua: existing.vua,
            accountId: existing.account_id,
            productId: existing.product_id,
            fetchType: existing.fetch_type || String(payload?.Fetchtype || '').trim() || null,
            status: normalized.status,
            lastEventType: normalized.purpose || 'CAMS_WEBHOOK',
            lastEventStatus: normalized.status,
            redirectUrl: existing.redirect_url,
            source: 'CAMS_GENERAL_WEBHOOK',
            responsePayload: payload,
            analysisPayload: {
                matchedBy: {
                    consentId: normalized.consentId || null,
                    consentHandle: normalized.consentHandle || null,
                    clienttxnid: normalized.clienttxnid || null,
                    mobileNumber: normalized.mobileNumber || null
                },
                headers: headersJson,
                normalized
            }
        });
        return existing.id;
    }

    return upsertMoneyoneSession({
        consentHandle: normalized.consentHandle,
        consentId: normalized.consentId,
        sessionId: normalized.consentHandle,
        mobileNumber: normalized.mobileNumber,
        fetchType: String(payload?.Fetchtype || '').trim() || null,
        status: normalized.status,
        lastEventType: normalized.purpose || 'CAMS_WEBHOOK',
        lastEventStatus: normalized.status,
        source: 'CAMS_GENERAL_WEBHOOK',
        responsePayload: payload,
        analysisPayload: {
            headers: headersJson,
            normalized
        }
    });
}

async function ensurePaymentTransactionsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS payment_transactions (
            id INT AUTO_INCREMENT PRIMARY KEY,
            loan_id VARCHAR(32) NOT NULL,
            user_id INT NULL,
            mobile_number VARCHAR(15) NULL,
            email VARCHAR(255) NULL,
            txnid VARCHAR(64) NOT NULL UNIQUE,
            amount DECIMAL(15, 2) NOT NULL DEFAULT 0,
            status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
            provider_name VARCHAR(32) NOT NULL DEFAULT 'PAYU',
            provider_reference_id VARCHAR(100) NULL,
            request_payload JSON NULL,
            response_payload JSON NULL,
            error_message TEXT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_payment_transactions_loan (loan_id),
            INDEX idx_payment_transactions_user (user_id),
            INDEX idx_payment_transactions_status (status)
        )
    `;
    await db.execute(sql);
}

async function ensureCreditBureauChecksTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS credit_bureau_checks (
            id INT AUTO_INCREMENT PRIMARY KEY,
            user_id INT NULL,
            mobile_number VARCHAR(15) NULL,
            pan_number VARCHAR(10) NOT NULL,
            provider_name VARCHAR(64) NOT NULL DEFAULT 'CRIF_HIGH_MARK',
            inquiry_ref_no VARCHAR(64) NULL,
            provider_reference_id VARCHAR(128) NULL,
            bureau_status VARCHAR(64) NULL,
            credit_score INT NULL,
            applicant_name VARCHAR(255) NULL,
            report_generated_at DATETIME NULL,
            request_payload JSON NULL,
            parsed_summary JSON NULL,
            response_payload LONGTEXT NULL,
            report_html LONGTEXT NULL,
            decoded_report_type VARCHAR(32) NULL,
            decoded_report_content LONGBLOB NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_credit_bureau_user (user_id),
            INDEX idx_credit_bureau_mobile (mobile_number),
            INDEX idx_credit_bureau_pan (pan_number),
            INDEX idx_credit_bureau_created (created_at)
        )
    `;
    await db.execute(sql);
    try {
        await db.getPool().execute('ALTER TABLE credit_bureau_checks ADD COLUMN decoded_report_type VARCHAR(32) NULL');
    } catch (error) {
        if (!(error && error.code === 'ER_DUP_FIELDNAME')) throw error;
    }
    try {
        await db.getPool().execute('ALTER TABLE credit_bureau_checks ADD COLUMN decoded_report_content LONGBLOB NULL');
    } catch (error) {
        if (!(error && error.code === 'ER_DUP_FIELDNAME')) throw error;
    }
}

async function ensureCreditBureauReportsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS credit_bureau_reports (
            id INT AUTO_INCREMENT PRIMARY KEY,
            credit_bureau_check_id INT NOT NULL,
            pan_number VARCHAR(10) NOT NULL,
            applicant_name VARCHAR(255) NULL,
            applicant_address JSON NULL,
            report_type VARCHAR(32) NOT NULL DEFAULT 'html',
            report_content LONGTEXT NOT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            UNIQUE KEY uniq_credit_bureau_report_check_type (credit_bureau_check_id, report_type),
            INDEX idx_credit_bureau_reports_pan (pan_number),
            INDEX idx_credit_bureau_reports_created (created_at)
        )
    `;
    await db.execute(sql);
}

const flattenAddressPart = (value) => {
    if (Array.isArray(value)) {
        return value
            .map((item) => flattenAddressPart(item))
            .filter(Boolean)
            .join(', ');
    }
    return String(value || '').trim();
};

const parseEAadhaarResult = (result = {}) => {
    const maskedUid = String(result.uid || '').trim();
    const uidDigits = maskedUid.replace(/\D/g, '');
    const splitAddress = result.splitAddress || {};
    return {
        name: String(result.name || '').trim() || null,
        maskedUid: maskedUid || null,
        aadhaarLast4: uidDigits.length >= 4 ? uidDigits.slice(-4) : null,
        dob: String(result.dob || '').trim() || null,
        gender: String(result.gender || '').trim() || null,
        address: String(result.address || splitAddress.addressLine || '').trim() || null,
        district: flattenAddressPart(splitAddress.district) || null,
        city: flattenAddressPart(splitAddress.city) || null,
        state: flattenAddressPart(splitAddress.state) || null,
        pincode: String(splitAddress.pincode || '').trim() || null,
        country: flattenAddressPart(splitAddress.country) || null,
        photoUrl: String(result.photo || '').trim() || null,
        aadhaarPdfUrl: String(result.aadhaarPdf || '').trim() || null,
        aadhaarJpegUrl: String(result.aadhaarJpeg || '').trim() || null,
        x509SubjectName: String(result.x509Data?.subjectName || '').trim() || null,
        validAadhaarDsc: String(result.x509Data?.validAadhaarDSC || '').trim() || null
    };
};

async function fetchEAadhaarFromSignzy(requestId) {
    if (!SIGNZY_DIGILOCKER_GET_EAADHAAR_URL || !SIGNZY_DIGILOCKER_AUTH_TOKEN) {
        throw new Error('Signzy Digilocker e-Aadhaar is not configured');
    }
    const response = await fetch(SIGNZY_DIGILOCKER_GET_EAADHAAR_URL, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: SIGNZY_DIGILOCKER_AUTH_TOKEN
        },
        body: JSON.stringify({
            requestId,
            extraDigitalCertificateParams: toProviderBoolean(SIGNZY_DIGILOCKER_EXTRA_CERT_PARAMS),
            getBase64Files: toProviderBoolean(SIGNZY_DIGILOCKER_GET_BASE64_FILES),
            getEAadhaarPdf: toProviderBoolean(SIGNZY_DIGILOCKER_GET_PDF),
            getEAadhaarJpeg: toProviderBoolean(SIGNZY_DIGILOCKER_GET_JPEG)
        })
    });

    const rawText = await response.text();
    let payload = {};
    try {
        payload = rawText ? JSON.parse(rawText) : {};
    } catch (_error) {
        payload = { raw: rawText };
    }

    if (!response.ok) {
        const message = extractProviderErrorMessage(payload, `Signzy geteAadhaar failed with status ${response.status}`);
        const err = new Error(message);
        err.statusCode = response.status;
        err.payload = payload;
        throw err;
    }

    return payload;
}

async function createDigilockerUrlViaSignzy({ internalId } = {}) {
    if (!SIGNZY_DIGILOCKER_CREATE_URL || !SIGNZY_DIGILOCKER_AUTH_TOKEN) {
        throw new Error('Signzy Digilocker createUrl is not configured');
    }
    const requestBody = {
        signup: toProviderBooleanString(SIGNZY_DIGILOCKER_SIGNUP),
        logoVisible: toProviderBooleanString(SIGNZY_DIGILOCKER_LOGO_VISIBLE),
        docType: SIGNZY_DIGILOCKER_DOC_TYPES,
        purpose: SIGNZY_DIGILOCKER_PURPOSE,
        getScope: toProviderBooleanString(SIGNZY_DIGILOCKER_GET_SCOPE),
        getBase64Files: toProviderBooleanString(SIGNZY_DIGILOCKER_GET_BASE64_FILES),
        getEAadhaarPdf: toProviderBoolean(SIGNZY_DIGILOCKER_GET_PDF),
        getEAadhaarJpeg: toProviderBoolean(SIGNZY_DIGILOCKER_GET_JPEG)
    };

    if (SIGNZY_DIGILOCKER_CALLBACK_URL) requestBody.callbackUrl = SIGNZY_DIGILOCKER_CALLBACK_URL;
    if (SIGNZY_DIGILOCKER_SUCCESS_REDIRECT_URL) requestBody.successRedirectUrl = SIGNZY_DIGILOCKER_SUCCESS_REDIRECT_URL;
    if (SIGNZY_DIGILOCKER_FAILURE_REDIRECT_URL) requestBody.failureRedirectUrl = SIGNZY_DIGILOCKER_FAILURE_REDIRECT_URL;
    if (SIGNZY_DIGILOCKER_SUCCESS_REDIRECT_TIME > 0) requestBody.successRedirectTime = SIGNZY_DIGILOCKER_SUCCESS_REDIRECT_TIME;
    if (SIGNZY_DIGILOCKER_FAILURE_REDIRECT_TIME > 0) requestBody.failureRedirectTime = SIGNZY_DIGILOCKER_FAILURE_REDIRECT_TIME;
    if (SIGNZY_DIGILOCKER_LOGO) requestBody.logo = SIGNZY_DIGILOCKER_LOGO;
    if (internalId) requestBody.internalId = internalId;
    if (SIGNZY_DIGILOCKER_PERSIST_PASSWORD) requestBody.persistPassword = SIGNZY_DIGILOCKER_PERSIST_PASSWORD;
    if (SIGNZY_DIGILOCKER_PINLESS_AUTHENTICATION) requestBody.pinlessAuthentication = true;

    const response = await fetch(SIGNZY_DIGILOCKER_CREATE_URL, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: SIGNZY_DIGILOCKER_AUTH_TOKEN
        },
        body: JSON.stringify(requestBody)
    });

    const rawText = await response.text();
    let payload = {};
    try {
        payload = rawText ? JSON.parse(rawText) : {};
    } catch (_error) {
        payload = { raw: rawText };
    }

    if (!response.ok) {
        const message = extractProviderErrorMessage(payload, `Signzy createUrl failed with status ${response.status}`);
        const err = new Error(message);
        err.statusCode = response.status;
        err.payload = payload;
        throw err;
    }

    return payload;
}

async function saveDigilockerSession({ requestId, userId, mobile, email, payload }) {
    await db.execute(
        `INSERT INTO e_aadhaar_verifications
         (request_id, user_id, mobile_number, email, response_payload)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
            user_id = VALUES(user_id),
            mobile_number = VALUES(mobile_number),
            email = VALUES(email),
            response_payload = VALUES(response_payload)`,
        [
            requestId,
            Number.isFinite(userId) ? userId : null,
            mobile || null,
            email || null,
            JSON.stringify(payload || {})
        ]
    );
}

async function findLatestDigilockerSession({ userId, mobile, email }) {
    const conditions = [];
    const params = [];

    if (Number.isFinite(userId)) {
        conditions.push('user_id = ?');
        params.push(userId);
    }
    if (mobile) {
        conditions.push('mobile_number = ?');
        params.push(mobile);
    }
    if (email) {
        conditions.push('email = ?');
        params.push(email);
    }
    if (!conditions.length) return null;

    const rows = await db.query(
        `SELECT request_id, user_id, mobile_number, email, name, masked_uid, aadhaar_last4, dob, gender, address, district, city, state, pincode, country,
                photo_url, aadhaar_pdf_url, aadhaar_jpeg_url, x509_subject_name, valid_aadhaar_dsc, created_at, updated_at
         FROM e_aadhaar_verifications
         WHERE ${conditions.join(' OR ')}
         ORDER BY updated_at DESC, id DESC
         LIMIT 1`,
        params
    );

    return rows[0] || null;
}

async function upsertEAadhaarVerification({ requestId, userId, mobile, email, parsed, payload }) {
    await db.execute(
        `INSERT INTO e_aadhaar_verifications
         (request_id, user_id, mobile_number, email, name, masked_uid, aadhaar_last4, dob, gender, address, district, city, state, pincode, country, photo_url, aadhaar_pdf_url, aadhaar_jpeg_url, x509_subject_name, valid_aadhaar_dsc, response_payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
            user_id = VALUES(user_id),
            mobile_number = VALUES(mobile_number),
            email = VALUES(email),
            name = VALUES(name),
            masked_uid = VALUES(masked_uid),
            aadhaar_last4 = VALUES(aadhaar_last4),
            dob = VALUES(dob),
            gender = VALUES(gender),
            address = VALUES(address),
            district = VALUES(district),
            city = VALUES(city),
            state = VALUES(state),
            pincode = VALUES(pincode),
            country = VALUES(country),
            photo_url = VALUES(photo_url),
            aadhaar_pdf_url = VALUES(aadhaar_pdf_url),
            aadhaar_jpeg_url = VALUES(aadhaar_jpeg_url),
            x509_subject_name = VALUES(x509_subject_name),
            valid_aadhaar_dsc = VALUES(valid_aadhaar_dsc),
            response_payload = VALUES(response_payload)`,
        [
            requestId,
            Number.isFinite(userId) ? userId : null,
            mobile || null,
            email || null,
            parsed.name,
            parsed.maskedUid,
            parsed.aadhaarLast4,
            parsed.dob,
            parsed.gender,
            parsed.address,
            parsed.district,
            parsed.city,
            parsed.state,
            parsed.pincode,
            parsed.country,
            parsed.photoUrl,
            parsed.aadhaarPdfUrl,
            parsed.aadhaarJpegUrl,
            parsed.x509SubjectName,
            parsed.validAadhaarDsc,
            JSON.stringify(payload || {})
        ]
    );
}

function mapEAadhaarRowToResponse(row = {}) {
    return {
        requestId: String(row.request_id || '').trim() || null,
        name: row.name || null,
        maskedUid: row.masked_uid || null,
        aadhaarLast4: row.aadhaar_last4 || null,
        dob: row.dob || null,
        gender: row.gender || null,
        address: row.address || null,
        district: row.district || null,
        city: row.city || null,
        state: row.state || null,
        pincode: row.pincode || null,
        country: row.country || null,
        photoUrl: row.photo_url || null,
        aadhaarPdfUrl: row.aadhaar_pdf_url || null,
        aadhaarJpegUrl: row.aadhaar_jpeg_url || null,
        x509SubjectName: row.x509_subject_name || null,
        validAadhaarDsc: row.valid_aadhaar_dsc || null
    };
}

function streamToBuffer(stream) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        stream.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        stream.on('error', reject);
        stream.on('end', () => resolve(Buffer.concat(chunks)));
    });
}

function sha256Hex(value) {
    return crypto.createHash('sha256').update(value).digest('hex');
}

function hmacSha256(key, value, encoding) {
    return crypto.createHmac('sha256', key).update(value).digest(encoding);
}

function getAwsSignatureKey(secretAccessKey, dateStamp, region, service) {
    const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, region);
    const kService = hmacSha256(kRegion, service);
    return hmacSha256(kService, 'aws4_request');
}

async function callAwsRekognitionCompareFaces({ sourceBytes, targetBytes, similarityThreshold = FACE_MATCH_SIMILARITY_THRESHOLD } = {}) {
    const accessKeyId = String(process.env.AWS_ACCESS_KEY_ID || '').trim();
    const secretAccessKey = String(process.env.AWS_SECRET_ACCESS_KEY || '').trim();
    const sessionToken = String(process.env.AWS_SESSION_TOKEN || '').trim();
    if (!accessKeyId || !secretAccessKey) {
        throw new Error('AWS credentials are not configured for face matching');
    }

    const region = FACE_MATCH_AWS_REGION || 'ap-south-1';
    const service = 'rekognition';
    const host = `rekognition.${region}.amazonaws.com`;
    const endpoint = `https://${host}/`;
    const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const payload = JSON.stringify({
        SourceImage: { Bytes: Buffer.from(sourceBytes).toString('base64') },
        TargetImage: { Bytes: Buffer.from(targetBytes).toString('base64') },
        SimilarityThreshold: similarityThreshold
    });
    const payloadHash = sha256Hex(payload);
    const canonicalHeaders = [
        `content-type:application/x-amz-json-1.1`,
        `host:${host}`,
        `x-amz-date:${amzDate}`,
        `x-amz-target:RekognitionService.CompareFaces`
    ];
    const signedHeaders = 'content-type;host;x-amz-date;x-amz-target';
    const canonicalRequest = [
        'POST',
        '/',
        '',
        `${canonicalHeaders.join('\n')}\n`,
        signedHeaders,
        payloadHash
    ].join('\n');
    const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
    const stringToSign = [
        'AWS4-HMAC-SHA256',
        amzDate,
        credentialScope,
        sha256Hex(canonicalRequest)
    ].join('\n');
    const signingKey = getAwsSignatureKey(secretAccessKey, dateStamp, region, service);
    const signature = hmacSha256(signingKey, stringToSign, 'hex');
    const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    const headers = {
        'Content-Type': 'application/x-amz-json-1.1',
        'X-Amz-Date': amzDate,
        'X-Amz-Target': 'RekognitionService.CompareFaces',
        Authorization: authorization
    };
    if (sessionToken) {
        headers['X-Amz-Security-Token'] = sessionToken;
    }

    const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: payload
    });
    const responsePayload = await parseJsonOrText(response);
    if (!response.ok) {
        const providerMessage = extractProviderErrorMessage(responsePayload, '');
        const message = providerMessage || `AWS Rekognition CompareFaces failed with status ${response.status}`;
        const error = new Error(message);
        error.statusCode = response.status;
        error.payload = responsePayload;
        throw error;
    }
    return responsePayload;
}

function resolveInternalImageUrlParts(inputUrl = '') {
    const raw = String(inputUrl || '').trim();
    if (!raw) return null;

    try {
        const normalized = raw.startsWith('http://') || raw.startsWith('https://')
            ? new URL(raw)
            : new URL(raw, 'http://internal.local');
        const pathname = normalized.pathname || '';
        if (pathname === '/api/view-image') {
            const key = String(normalized.searchParams.get('key') || '').trim();
            return key ? { type: 's3', key } : null;
        }
        if (pathname.startsWith('/api/uploads/')) {
            const relativePath = decodeURIComponent(pathname.replace('/api/uploads/', '')).replace(/^\/+/, '');
            return relativePath ? { type: 'local', relativePath } : null;
        }
    } catch (_error) {
        return null;
    }

    return null;
}

async function loadImageBufferFromStoredUrl(inputUrl = '') {
    const raw = String(inputUrl || '').trim();
    if (!raw) {
        throw new Error('Image URL is missing');
    }

    const internal = resolveInternalImageUrlParts(raw);
    if (internal?.type === 's3') {
        if (!s3Enabled || !s3) {
            throw new Error('S3 is not configured for image retrieval');
        }
        const response = await s3.send(new GetObjectCommand({
            Bucket: process.env.AWS_S3_BUCKET,
            Key: internal.key
        }));
        return streamToBuffer(response.Body);
    }

    if (internal?.type === 'local') {
        const fullPath = path.resolve(uploadDir, internal.relativePath || '');
        const safeRoot = path.resolve(uploadDir);
        if (!fullPath.startsWith(safeRoot)) {
            throw new Error('Invalid local image path');
        }
        return fs.promises.readFile(fullPath);
    }

    if (raw.startsWith('http://') || raw.startsWith('https://')) {
        const response = await fetch(raw);
        if (!response.ok) {
            throw new Error(`Failed to fetch image bytes (HTTP ${response.status})`);
        }
        return Buffer.from(await response.arrayBuffer());
    }

    throw new Error('Unsupported image URL format');
}

function buildStoredFileUrl(file, baseUrl = '') {
    const localRelativePath = file?.path
        ? path.relative(uploadDir, file.path).split(path.sep).join('/')
        : file?.filename;
    return file?.key
        ? `${baseUrl}/api/view-image?key=${encodeURIComponent(file.key)}`
        : `${baseUrl}/api/uploads/${encodeURIComponent(localRelativePath || '')}`;
}

function inferContentTypeFromUrl(fileUrl = '', fallback = 'image/png') {
    const normalized = String(fileUrl || '').trim().toLowerCase();
    if (normalized.endsWith('.jpg') || normalized.endsWith('.jpeg')) return 'image/jpeg';
    if (normalized.endsWith('.webp')) return 'image/webp';
    if (normalized.endsWith('.heic')) return 'image/heic';
    return fallback;
}

async function promoteSelfieToPermanentStorage({ selfieUrl = '', mobile = '', userId = null } = {}) {
    const normalizedSelfieUrl = String(selfieUrl || '').trim();
    if (!normalizedSelfieUrl) {
        return { finalUrl: '', promoted: false };
    }

    const internal = resolveInternalImageUrlParts(normalizedSelfieUrl);
    if (!internal || internal.type !== 'local' || !s3Enabled || !s3) {
        return { finalUrl: normalizedSelfieUrl, promoted: false };
    }

    const selfieBytes = await loadImageBufferFromStoredUrl(normalizedSelfieUrl);
    const mobileSegment = sanitizeUploadPathSegment(mobile || 'anonymous', 'anonymous');
    const sourceExtension = path.extname(internal.relativePath || '').toLowerCase() || '.png';
    const promotedKey = path.posix.join(
        'users',
        mobileSegment,
        'LIVE_PHOTO',
        `${Date.now()}-matched-selfie${sourceExtension}`
    );
    const contentType = inferContentTypeFromUrl(internal.relativePath, 'image/png');
    await s3.send(new PutObjectCommand({
        Bucket: process.env.AWS_S3_BUCKET,
        Key: promotedKey,
        Body: selfieBytes,
        ContentType: contentType
    }));

    const baseUrl = process.env.VERCEL ? '' : `http://localhost:${port}`;
    const promotedUrl = `${baseUrl}/api/view-image?key=${encodeURIComponent(promotedKey)}`;

    if (userId) {
        const existingUser = await db.query('SELECT profile_pic_url FROM users WHERE id = ? LIMIT 1', [userId]);
        const hasProfilePic = Boolean(existingUser?.[0]?.profile_pic_url);
        if (!hasProfilePic) {
            await db.execute('UPDATE users SET profile_pic_url = ? WHERE id = ?', [promotedUrl, userId]);
        }
    }

    return { finalUrl: promotedUrl, promoted: true };
}

async function findLatestEAadhaarVerification({ requestId = '', userId = null, mobile = '', email = '' } = {}) {
    if (requestId) {
        const byRequestId = await db.query(
            `SELECT *
             FROM e_aadhaar_verifications
             WHERE request_id = ?
             ORDER BY updated_at DESC, created_at DESC
             LIMIT 1`,
            [requestId]
        );
        if (byRequestId.length) return byRequestId[0];
    }

    if (Number.isFinite(userId) && userId > 0) {
        const byUser = await db.query(
            `SELECT *
             FROM e_aadhaar_verifications
             WHERE user_id = ?
             ORDER BY updated_at DESC, created_at DESC
             LIMIT 1`,
            [userId]
        );
        if (byUser.length) return byUser[0];
    }

    if (mobile) {
        const byMobile = await db.query(
            `SELECT *
             FROM e_aadhaar_verifications
             WHERE mobile_number = ?
             ORDER BY updated_at DESC, created_at DESC
             LIMIT 1`,
            [mobile]
        );
        if (byMobile.length) return byMobile[0];
    }

    if (email) {
        const byEmail = await db.query(
            `SELECT *
             FROM e_aadhaar_verifications
             WHERE email = ?
             ORDER BY updated_at DESC, created_at DESC
             LIMIT 1`,
            [email]
        );
        if (byEmail.length) return byEmail[0];
    }

    return null;
}

async function insertFaceMatchLog({
    userId = null,
    mobile = '',
    email = '',
    aadhaarRequestId = '',
    aadhaarImageUrl = '',
    selfieImageUrl = '',
    similarityScore = null,
    thresholdScore = FACE_MATCH_SIMILARITY_THRESHOLD,
    matchStatus = '',
    reason = '',
    requestPayload = null,
    responsePayload = null
} = {}) {
    return db.execute(
        `INSERT INTO face_match_logs
         (user_id, mobile_number, email, aadhaar_request_id, aadhaar_image_url, selfie_image_url, provider_name, similarity_score, threshold_score, match_status, reason, request_payload, response_payload)
         VALUES (?, ?, ?, ?, ?, ?, 'aws-rekognition', ?, ?, ?, ?, ?, ?)`,
        [
            Number.isFinite(userId) ? userId : null,
            mobile || null,
            email || null,
            aadhaarRequestId || null,
            aadhaarImageUrl || null,
            selfieImageUrl || null,
            similarityScore != null ? Number(similarityScore) : null,
            Number(thresholdScore),
            matchStatus || null,
            reason || null,
            requestPayload ? JSON.stringify(requestPayload) : null,
            responsePayload ? JSON.stringify(responsePayload) : null
        ]
    );
}

const BRE_SETTING_DEFINITIONS = {
    defaultAmount: { valueType: 'number', defaultValue: DEFAULT_OFFER_RULE_CONFIG.defaultAmount, description: 'Fallback offer amount when no higher rule matches' },
    highTierAmount: { valueType: 'number', defaultValue: DEFAULT_OFFER_RULE_CONFIG.highTierAmount, description: 'Offer amount for top-tier borrowers' },
    score700TierAmount: { valueType: 'number', defaultValue: DEFAULT_OFFER_RULE_CONFIG.score700TierAmount, description: 'Offer amount for bureau score >= 700' },
    score650TierAmount: { valueType: 'number', defaultValue: DEFAULT_OFFER_RULE_CONFIG.score650TierAmount, description: 'Offer amount for bureau score between 650 and 699' },
    score600TierAmount: { valueType: 'number', defaultValue: DEFAULT_OFFER_RULE_CONFIG.score600TierAmount, description: 'Offer amount for bureau score between 600 and 649' },
    minLargeLoanAmount: { valueType: 'number', defaultValue: DEFAULT_OFFER_RULE_CONFIG.minLargeLoanAmount, description: 'Minimum historical loan size treated as large loan signal' },
    minHighTierScore: { valueType: 'number', defaultValue: DEFAULT_OFFER_RULE_CONFIG.minHighTierScore, description: 'Minimum high-tier bureau score threshold' },
    minScore650: { valueType: 'number', defaultValue: DEFAULT_OFFER_RULE_CONFIG.minScore650, description: 'Lower bound for 650 offer tier' },
    minScore600: { valueType: 'number', defaultValue: DEFAULT_OFFER_RULE_CONFIG.minScore600, description: 'Lower bound for 600 offer tier' },
    maxEligibleAge: { valueType: 'number', defaultValue: DEFAULT_OFFER_RULE_CONFIG.maxEligibleAge, description: 'Maximum eligible borrower age in years' }
};

async function ensureBreRuleSettingsTable() {
    await db.execute(`
        CREATE TABLE IF NOT EXISTS bre_rule_settings (
            setting_key VARCHAR(100) PRIMARY KEY,
            setting_value VARCHAR(255) NOT NULL,
            value_type ENUM('number','string','boolean') NOT NULL DEFAULT 'number',
            description VARCHAR(500) NULL,
            updated_by VARCHAR(100) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )
    `);

    for (const [settingKey, definition] of Object.entries(BRE_SETTING_DEFINITIONS)) {
        await db.execute(
            `INSERT INTO bre_rule_settings (setting_key, setting_value, value_type, description, updated_by)
             VALUES (?, ?, ?, ?, 'system_seed')
             ON DUPLICATE KEY UPDATE
                value_type = VALUES(value_type),
                description = VALUES(description)`,
            [settingKey, String(definition.defaultValue), definition.valueType, definition.description]
        );
    }
}

function normalizeBreSettingValue(settingKey, rawValue) {
    const definition = BRE_SETTING_DEFINITIONS[settingKey];
    if (!definition) {
        throw new Error(`Unsupported BRE setting: ${settingKey}`);
    }
    if (definition.valueType === 'number') {
        const parsed = Number(rawValue);
        if (!Number.isFinite(parsed)) {
            throw new Error(`Invalid numeric value for ${settingKey}`);
        }
        return String(parsed);
    }
    if (definition.valueType === 'boolean') {
        return String(String(rawValue).trim().toLowerCase() === 'true');
    }
    return String(rawValue ?? '');
}

async function getBreRuleConfigFromDb() {
    const rows = await db.query(
        `SELECT setting_key, setting_value
         FROM bre_rule_settings
         WHERE setting_key IN (?)`,
        [Object.keys(BRE_SETTING_DEFINITIONS)]
    );

    const config = { ...DEFAULT_OFFER_RULE_CONFIG };
    for (const row of rows) {
        const key = String(row.setting_key || '').trim();
        const definition = BRE_SETTING_DEFINITIONS[key];
        if (!definition) continue;
        if (definition.valueType === 'number') {
            const parsed = Number(row.setting_value);
            if (Number.isFinite(parsed)) config[key] = parsed;
        } else if (definition.valueType === 'boolean') {
            config[key] = String(row.setting_value || '').trim().toLowerCase() === 'true';
        } else {
            config[key] = row.setting_value;
        }
    }
    return config;
}

async function ensureAdminOpsTables() {
    const safeMigrationExecute = async (sql) => {
        try {
            await db.getPool().execute(sql);
        } catch (error) {
            // Expected when column/index already exists in upgraded DBs.
            if (error && (error.code === 'ER_DUP_FIELDNAME' || error.code === 'ER_DUP_KEYNAME')) return;
            throw error;
        }
    };

    await db.execute(`
        CREATE TABLE IF NOT EXISTS admin_audit_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            performed_by VARCHAR(100) NOT NULL,
            target_admin VARCHAR(100) NULL,
            action VARCHAR(100) NOT NULL,
            details JSON NULL,
            ip_address VARCHAR(64) NULL,
            user_agent VARCHAR(512) NULL,
            before_state JSON NULL,
            after_state JSON NULL,
            state_diff JSON NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_admin_audit_created_at (created_at),
            INDEX idx_admin_audit_action (action)
        )
    `);
    // Backward-compatible migration for older installations
    await safeMigrationExecute('ALTER TABLE admin_audit_logs ADD COLUMN ip_address VARCHAR(64) NULL');
    await safeMigrationExecute('ALTER TABLE admin_audit_logs ADD COLUMN user_agent VARCHAR(512) NULL');
    await safeMigrationExecute('ALTER TABLE admin_audit_logs ADD COLUMN before_state JSON NULL');
    await safeMigrationExecute('ALTER TABLE admin_audit_logs ADD COLUMN after_state JSON NULL');
    await safeMigrationExecute('ALTER TABLE admin_audit_logs ADD COLUMN state_diff JSON NULL');
    await safeMigrationExecute('ALTER TABLE admin_audit_logs ADD INDEX idx_admin_audit_created_at (created_at)');
    await safeMigrationExecute('ALTER TABLE admin_audit_logs ADD INDEX idx_admin_audit_action (action)');

    await db.execute(`
        CREATE TABLE IF NOT EXISTS admin_approval_requests (
            id INT AUTO_INCREMENT PRIMARY KEY,
            action VARCHAR(64) NOT NULL,
            target_admin_id INT NULL,
            requested_by VARCHAR(100) NOT NULL,
            second_approver VARCHAR(100) NOT NULL,
            otp_code VARCHAR(12) NOT NULL,
            status ENUM('PENDING','APPROVED','EXPIRED','USED') DEFAULT 'PENDING',
            expires_at TIMESTAMP NOT NULL,
            approved_at TIMESTAMP NULL,
            used_at TIMESTAMP NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_admin_approval_lookup (action, target_admin_id, second_approver, status, expires_at)
        )
    `);

    await safeMigrationExecute('ALTER TABLE admins ADD COLUMN permissions JSON NULL');
    await safeMigrationExecute('ALTER TABLE admins ADD COLUMN is_active BOOLEAN DEFAULT TRUE');
    await safeMigrationExecute('ALTER TABLE admins ADD COLUMN expires_at DATETIME NULL');
    await safeMigrationExecute('ALTER TABLE admins ADD COLUMN session_version INT NOT NULL DEFAULT 1');
    await safeMigrationExecute('ALTER TABLE users ADD COLUMN is_blocked BOOLEAN DEFAULT FALSE');
    await safeMigrationExecute("ALTER TABLE users ADD COLUMN risk_level ENUM('LOW','MEDIUM','HIGH') DEFAULT 'LOW'");
    await safeMigrationExecute('ALTER TABLE users ADD COLUMN admin_note TEXT NULL');
}

async function ensureKioskHeartbeatColumns() {
    await ensureTableColumn('kiosks', 'last_seen_at', 'DATETIME NULL');
    await ensureTableColumn('kiosks', 'last_heartbeat_at', 'DATETIME NULL');
    await ensureTableColumn('kiosks', 'last_heartbeat_ip', 'VARCHAR(64) NULL');
    await ensureTableColumn('kiosks', 'device_version', 'VARCHAR(50) NULL');
}

async function ensureKioskHeartbeatLogsTable() {
    await db.execute(`
        CREATE TABLE IF NOT EXISTS kiosk_heartbeats (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            kiosk_id INT NOT NULL,
            heartbeat_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
            ip_address VARCHAR(64) NULL,
            app_version VARCHAR(50) NULL,
            device_status VARCHAR(50) NULL,
            payload JSON NULL,
            INDEX idx_kiosk_heartbeat_kiosk_time (kiosk_id, heartbeat_at),
            INDEX idx_kiosk_heartbeat_time (heartbeat_at)
        )
    `);
}

async function verifyPanWithDigitap(pan, mobile) {
    const clientRefNum = `${mobile || 'client'}-${Date.now()}`;
    const response = await fetch(DIGITAP_PAN_URL, {
        method: 'POST',
        headers: {
            Authorization: DIGITAP_PAN_AUTHORIZATION,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            client_ref_num: clientRefNum,
            pan
        })
    });

    const responseJson = await response.json();
    const apiPan = normalizePan(responseJson?.result?.pan);
    const isValid =
        response.ok &&
        Number(responseJson?.http_response_code) === 200 &&
        Number(responseJson?.result_code) === 101 &&
        !!responseJson?.result &&
        apiPan === pan;

    return {
        isValid,
        responseJson,
        clientRefNum
    };
}

async function getSavedPanVerification(pan, userId = null, mobile = null) {
    if (!pan) return null;

    const rows = await db.query(
        `SELECT *
         FROM pan_details
         WHERE pan = ?
           AND (
               (? IS NOT NULL AND user_id = ?)
               OR (? IS NOT NULL AND mobile_number = ?)
               OR (? IS NULL AND ? IS NULL)
           )
         ORDER BY verified_at DESC, id DESC
         LIMIT 1`,
        [pan, userId, userId, mobile, mobile, userId, mobile]
    );

    if (!rows.length) return null;

    const row = rows[0];
    let responsePayload = null;
    try {
        responsePayload = typeof row.response_payload === 'string'
            ? JSON.parse(row.response_payload)
            : row.response_payload;
    } catch (_error) {
        responsePayload = null;
    }

    const result = {
        pan: row.pan || pan,
        pan_type: row.pan_type || null,
        fullname: row.fullname || null,
        first_name: row.first_name || null,
        middle_name: row.middle_name || null,
        last_name: row.last_name || null,
        gender: row.gender || null,
        aadhaar_number: row.aadhaar_number || null,
        aadhaar_linked: typeof row.aadhaar_linked === 'boolean' ? row.aadhaar_linked : row.aadhaar_linked === 1,
        dob: row.dob || null,
        mobile: row.mobile || row.mobile_number || null,
        email: row.email || null,
        address: row.address_json || {}
    };

    return {
        isValid: true,
        fromCache: true,
        clientRefNum: row.client_ref_num || null,
        responseJson: responsePayload || {
            result_code: row.api_result_code || 101,
            request_id: row.request_id || null,
            client_ref_num: row.client_ref_num || null,
            result
        }
    };
}

function normalizeMobileForComparison(value) {
    const digits = String(value || '').replace(/\D/g, '');
    if (!digits) return '';
    return digits.length > 10 ? digits.slice(-10) : digits;
}

const PAN_MOBILE_MISMATCH_MESSAGE = 'This mobile number is not associated with the PAN number given.';

function extractPanLinkedMobile(panVerification) {
    const candidates = [
        panVerification?.responseJson?.result?.mobile,
        panVerification?.responseJson?.result?.phone,
        panVerification?.responseJson?.mobile,
        panVerification?.mobile
    ];

    for (const candidate of candidates) {
        const normalized = normalizeMobileForComparison(candidate);
        if (normalized.length === 10) return normalized;
    }
    return '';
}

function formatCrifDate(date = new Date()) {
    const dd = String(date.getDate()).padStart(2, '0');
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const yyyy = String(date.getFullYear());
    return `${dd}-${mm}-${yyyy}`;
}

function formatCrifDateTime(date = new Date()) {
    const hh = String(date.getHours()).padStart(2, '0');
    const mi = String(date.getMinutes()).padStart(2, '0');
    const ss = String(date.getSeconds()).padStart(2, '0');
    return `${formatCrifDate(date)} ${hh}:${mi}:${ss}`;
}

function normalizeDateOfBirthForCrif(rawDob) {
    const value = String(rawDob || '').trim();
    if (!value) return '';
    if (/^\d{2}-\d{2}-\d{4}$/.test(value)) return value;
    if (/^\d{2}\/\d{2}\/\d{4}$/.test(value)) {
        const [dd, mm, yyyy] = value.split('/');
        return `${dd}-${mm}-${yyyy}`;
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        const [yyyy, mm, dd] = value.split('-');
        return `${dd}-${mm}-${yyyy}`;
    }
    if (/^\d{4}\/\d{2}\/\d{2}$/.test(value)) {
        const [yyyy, mm, dd] = value.split('/');
        return `${dd}-${mm}-${yyyy}`;
    }
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : formatCrifDate(parsed);
}

function extractPanAddress(address) {
    if (!address) return {};
    if (typeof address === 'string') {
        try {
            return JSON.parse(address);
        } catch (_error) {
            return { raw: address };
        }
    }
    return address;
}

function buildAddressText(addressObj = {}) {
    return [
        addressObj.building_name,
        addressObj.flat_no,
        addressObj.locality,
        addressObj.street_name,
        addressObj.address,
        addressObj.line1,
        addressObj.line2,
        addressObj.raw
    ].map((x) => String(x || '').trim()).filter(Boolean).join(', ');
}

const CRIF_STATE_CODES = {
    'ANDAMAN AND NICOBAR ISLANDS': 'AN',
    'ANDHRA PRADESH': 'AP',
    'ARUNACHAL PRADESH': 'AR',
    ASSAM: 'AS',
    BIHAR: 'BR',
    CHANDIGARH: 'CH',
    CHHATTISGARH: 'CG',
    'DADRA AND NAGAR HAVELI': 'DN',
    'DAMAN AND DIU': 'DD',
    DELHI: 'DL',
    GOA: 'GA',
    GUJARAT: 'GJ',
    HARYANA: 'HR',
    'HIMACHAL PRADESH': 'HP',
    'JAMMU AND KASHMIR': 'JK',
    JHARKHAND: 'JH',
    KARNATAKA: 'KA',
    KERALA: 'KL',
    LADAKH: 'LA',
    LAKSHADWEEP: 'LD',
    'MADHYA PRADESH': 'MP',
    MAHARASHTRA: 'MH',
    MANIPUR: 'MN',
    MEGHALAYA: 'ML',
    MIZORAM: 'MZ',
    NAGALAND: 'NL',
    ODISHA: 'OR',
    ORISSA: 'OR',
    PUDUCHERRY: 'PY',
    PONDICHERRY: 'PY',
    PUNJAB: 'PB',
    RAJASTHAN: 'RJ',
    SIKKIM: 'SK',
    'TAMIL NADU': 'TN',
    TELANGANA: 'TS',
    TRIPURA: 'TR',
    'UTTAR PRADESH': 'UP',
    UTTARAKHAND: 'UK',
    'WEST BENGAL': 'WB'
};

function normalizeCrifState(value) {
    const raw = String(value || '').trim().toUpperCase();
    if (!raw) return '';
    if (raw.length === 2) return raw;
    return CRIF_STATE_CODES[raw] || '';
}

function sanitizeCrifCity(value) {
    return String(value || '').trim().toUpperCase();
}

function sanitizeCrifPin(value) {
    const pin = String(value || '').replace(/\D/g, '').slice(0, 6);
    return pin.length === 6 ? pin : '';
}

function getApplicantNames(panData = {}) {
    const fullName = String(panData.fullname || panData.full_name || '').trim();
    const firstName = String(panData.first_name || '').trim() || fullName.split(/\s+/)[0] || 'CUSTOMER';
    const lastName = String(panData.last_name || '').trim() || fullName.split(/\s+/).slice(1).join(' ') || 'NA';
    return { firstName, lastName };
}

function getCrifAddress(address = {}) {
    const normalizedState = normalizeCrifState(address.state);
    const normalizedPin = sanitizeCrifPin(address.pincode || address.pin);
    const normalizedCity = sanitizeCrifCity(address.city || address.district || address.town);
    const addressText = buildAddressText(address);
    return {
        normalizedState,
        normalizedPin,
        normalizedCity,
        addressText
    };
}

function getCrifFallbackAddress() {
    const normalizedState = normalizeCrifState(CRIF_FALLBACK_STATE);
    const normalizedPin = sanitizeCrifPin(CRIF_FALLBACK_PIN);
    const normalizedCity = sanitizeCrifCity(CRIF_FALLBACK_CITY);
    const addressText = String(CRIF_FALLBACK_ADDRESS_TEXT || CRIF_FALLBACK_CITY).trim();

    return {
        normalizedState,
        normalizedPin,
        normalizedCity,
        addressText,
        country: String(CRIF_FALLBACK_COUNTRY || 'INDIA').trim().toUpperCase()
    };
}

function resolveCrifAddress(address = {}) {
    const primary = getCrifAddress(address);
    const hasPrimary = !!(primary.normalizedState && primary.normalizedPin && primary.normalizedCity && primary.addressText);
    if (hasPrimary || !CRIF_ALLOW_ADDRESS_FALLBACK) {
        return {
            normalizedState: primary.normalizedState,
            normalizedPin: primary.normalizedPin,
            normalizedCity: primary.normalizedCity,
            addressText: primary.addressText,
            country: String(address.country || 'INDIA').trim().toUpperCase(),
            locality: String(address.locality || '').trim(),
            usedFallback: false
        };
    }

    const fallback = getCrifFallbackAddress();
    return {
        normalizedState: primary.normalizedState || fallback.normalizedState,
        normalizedPin: primary.normalizedPin || fallback.normalizedPin,
        normalizedCity: primary.normalizedCity || fallback.normalizedCity,
        addressText: primary.addressText || fallback.addressText,
        country: String(address.country || fallback.country || 'INDIA').trim().toUpperCase(),
        locality: String(address.locality || primary.normalizedCity || fallback.normalizedCity || '').trim(),
        usedFallback: true
    };
}

function buildCrifInquiryRef(date = new Date()) {
    const yyyy = String(date.getFullYear());
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    const hh = String(date.getHours()).padStart(2, '0');
    const mi = String(date.getMinutes()).padStart(2, '0');
    const ss = String(date.getSeconds()).padStart(2, '0');
    return `${yyyy}${mm}${dd}${hh}${mi}${ss}${CRIF_CUSTOMER_ID || 'CRIF'}`;
}

function maskPanForLogs(pan = '') {
    const value = String(pan || '').toUpperCase();
    if (value.length < 4) return value;
    return `${value.slice(0, 3)}***${value.slice(-2)}`;
}

function buildCrifRequestPayload({ panNumber, mobile, panData = {} }) {
    const now = new Date();
    const inquiryRefNo = buildCrifInquiryRef(now);
    const address = extractPanAddress(panData.address || panData.address_json);
    const { firstName, lastName } = getApplicantNames(panData);
    const resolvedAddress = resolveCrifAddress(address);
    const { normalizedState, normalizedPin, normalizedCity, addressText, country, locality, usedFallback } = resolvedAddress;
    const dobDt = normalizeDateOfBirthForCrif(panData.dob);
    const phoneValue = String(mobile || panData.mobile_number || panData.mobile || '').replace(/\D/g, '');

    if (!dobDt) {
        throw new Error('CRIF request blocked: DOB is missing');
    }
    if (!phoneValue || phoneValue.length < 10) {
        throw new Error('CRIF request blocked: mobile number is missing or invalid');
    }
    if (!normalizedState || !normalizedPin || !normalizedCity || !addressText) {
        throw new Error('CRIF request blocked: address is missing and fallback address is not configured');
    }
    if (usedFallback) {
        console.warn(`[CRIF] Address fallback used for PAN ${panNumber}. city=${normalizedCity} state=${normalizedState} pin=${normalizedPin}`);
    }

    const payload = {
        'REQUEST-FILE': {
            'HEADER-SEGMENT': {
                'PRODUCT-TYPE': CRIF_PRODUCT_TYPE,
                'PRODUCT-VER': CRIF_PRODUCT_VER,
                'USER-ID': CRIF_USER_ID,
                'USER-PWD': CRIF_PASSWORD,
                'REQ-MBR': CRIF_REQ_MBR,
                'INQ-DT-TM': formatCrifDate(now),
                'REQ-VOL-TYPE': CRIF_REQ_VOL_TYPE,
                'REQ-ACTN-TYPE': CRIF_REQ_ACTN_TYPE,
                'AUTH-FLG': 'Y',
                'AUTH-TITLE': 'USER',
                'RES-FRMT': CRIF_RES_FRMT,
                'MEMBER-PREF-OVERRIDE': 'N',
                'RES-FRMT-EMBD': CRIF_RES_FRMT_EMBD,
                'LOS-NAME': 'INHOUSE',
                'LOS-VENDOR': '',
                'LOS-VERSION': '',
                'REQ-SERVICES-TYPE': CRIF_REQ_SERVICES_TYPE
            },
            INQUIRY: {
                'APPLICANT-SEGMENT': {
                    'APPLICANT-ID': '1',
                    'FIRST-NAME': firstName.toUpperCase(),
                    'LAST-NAME': lastName.toUpperCase(),
                    DOB: {
                        'DOB-DT': dobDt
                    },
                    IDS: [
                        {
                            TYPE: CRIF_ID_TYPE,
                            VALUE: panNumber
                        }
                    ],
                    PHONES: [
                        {
                            TYPE: CRIF_PHONE_TYPE,
                            VALUE: phoneValue
                        }
                    ],
                    EMAILS: String(panData.email || '').trim() ? [{ EMAIL: String(panData.email || '').trim() }] : [],
                    'ACCOUNT-NUMBER': '',
                    ADDRESSES: [
                        {
                            TYPE: CRIF_ADDRESS_TYPE,
                            'ADDRESS-TEXT': addressText,
                            CITY: normalizedCity,
                            LOCALITY: locality,
                            STATE: normalizedState,
                            PIN: normalizedPin,
                            COUNTRY: country
                        }
                    ]
                },
                'APPLICATION-SEGMENT': {
                    'INQUIRY-UNIQUE-REF-NO': inquiryRefNo,
                    'CREDIT-RPT-ID': '',
                    'CREDIT-RPT-TRN-DT-TM': formatCrifDateTime(now),
                    'CREDIT-INQ-PURPS-TYPE': CRIF_CREDIT_PURPOSE_TYPE,
                    'CREDIT-INQUIRY-STAGE': '',
                    'CLIENT-CONTRIBUTOR-ID': '',
                    'BRANCH-ID': '',
                    'APPLICATION-ID': inquiryRefNo,
                    'ACNT-OPEN-DT': '',
                    'LOAN-AMT': '',
                    'LTV': '',
                    'TERM': '',
                    'LOAN-TYPE': CRIF_LOAN_TYPE
                }
            }
        }
    };

    const applicantSegment = payload?.['REQUEST-FILE']?.INQUIRY?.['APPLICANT-SEGMENT'] || {};
    const addressSegment = applicantSegment.ADDRESSES?.[0] || null;
    console.log('[CRIF] Request payload snapshot', {
        inquiryRefNo,
        pan: maskPanForLogs(panNumber),
        usedFallbackAddress: usedFallback,
        dob: applicantSegment?.DOB?.['DOB-DT'] || null,
        phone: applicantSegment?.PHONES?.[0]?.VALUE || null,
        address: addressSegment
    });

    return {
        inquiryRefNo,
        payload
    };
}

function findFirstNumericByKey(input, matcher) {
    const stack = [input];
    while (stack.length > 0) {
        const current = stack.pop();
        if (!current || typeof current !== 'object') continue;
        for (const [key, value] of Object.entries(current)) {
            if (matcher(key, value)) {
                const numeric = Number(String(value).replace(/[^\d.-]/g, ''));
                if (Number.isFinite(numeric)) return numeric;
            }
            if (value && typeof value === 'object') {
                stack.push(value);
            }
        }
    }
    return null;
}

function findFirstStringByPredicate(input, predicate) {
    const stack = [input];
    while (stack.length > 0) {
        const current = stack.pop();
        if (!current) continue;
        if (typeof current === 'string' && predicate(current)) return current;
        if (typeof current === 'object') {
            for (const value of Object.values(current)) {
                if (value && typeof value === 'object') stack.push(value);
                else if (typeof value === 'string' && predicate(value)) return value;
            }
        }
    }
    return null;
}

function collectStringValues(input, collector = []) {
    if (input === null || typeof input === 'undefined') return collector;
    if (typeof input === 'string') {
        collector.push(input);
        return collector;
    }
    if (typeof input === 'object') {
        for (const value of Object.values(input)) {
            collectStringValues(value, collector);
        }
    }
    return collector;
}

function detectAndDecodeEmbeddedReport(responseJson) {
    const candidates = collectStringValues(responseJson)
        .map((value) => String(value || '').trim())
        .filter((value) => value.length > 1000 && /^[A-Za-z0-9+/=\s]+$/.test(value));

    for (const candidate of candidates) {
        try {
            const buffer = Buffer.from(candidate.replace(/\s+/g, ''), 'base64');
            if (!buffer.length) continue;

            const pdfHeader = buffer.slice(0, 5).toString('utf8');
            if (pdfHeader === '%PDF-') {
                return {
                    type: 'pdf',
                    content: buffer
                };
            }

            const utf8 = buffer.toString('utf8');
            if (utf8.toLowerCase().includes('<html') || utf8.toLowerCase().includes('<body') || utf8.toLowerCase().includes('<table')) {
                return {
                    type: 'html',
                    content: Buffer.from(utf8, 'utf8')
                };
            }
        } catch (_error) {
            // Ignore invalid base64 candidates.
        }
    }

    const inlineHtml = findFirstStringByPredicate(responseJson, (value) => {
        const text = value.trim().toLowerCase();
        return text.startsWith('<html') || text.includes('<body') || text.includes('<table');
    });
    if (inlineHtml) {
        return {
            type: 'html',
            content: Buffer.from(inlineHtml, 'utf8')
        };
    }

    return null;
}

function sanitizeCrifResponsePayloadForStorage(responseJson, rawText) {
    const parsed = (responseJson && typeof responseJson === 'object')
        ? responseJson
        : (() => {
            try {
                return rawText ? JSON.parse(rawText) : {};
            } catch (_error) {
                return {};
            }
        })();

    const sanitizeNode = (value) => {
        if (Array.isArray(value)) {
            const isByteArray = value.length > 200
                && value.every((item) => Number.isInteger(item) && item >= 0 && item <= 255);
            if (isByteArray) return null;
            return value.map((item) => sanitizeNode(item));
        }

        if (value && typeof value === 'object') {
            const out = {};
            for (const [key, child] of Object.entries(value)) {
                out[key] = sanitizeNode(child);
            }
            return out;
        }

        if (typeof value === 'string') {
            const trimmed = value.trim();
            if (trimmed.length > 500 && (/<html|<body|<table/i.test(trimmed))) {
                return null;
            }
            const normalized = trimmed.replace(/\s+/g, '');
            if (normalized.length > 1000 && normalized.length % 4 === 0 && /^[A-Za-z0-9+/=]+$/.test(normalized)) {
                try {
                    const decoded = Buffer.from(normalized, 'base64');
                    const isPdf = decoded.slice(0, 5).toString('utf8') === '%PDF-';
                    const decodedText = decoded.toString('utf8');
                    const isHtml = /<html|<body|<table/i.test(decodedText);
                    if (isPdf || isHtml) return null;
                } catch (_error) {
                    // Keep original string when decode fails.
                }
            }
            return value;
        }

        return value;
    };

    return JSON.stringify(sanitizeNode(parsed));
}

function parseNumberLike(value) {
    if (value === null || typeof value === 'undefined') return null;
    const numeric = Number(String(value).replace(/[^\d.-]/g, ''));
    return Number.isFinite(numeric) ? numeric : null;
}

function extractTradelineTypeText(tradeline) {
    const candidates = [
        tradeline?.['ACCOUNT-TYPE'],
        tradeline?.['ACCOUNT-TYPE-DESC'],
        tradeline?.['ACCT-TYPE'],
        tradeline?.['LOAN-TYPE'],
        tradeline?.TYPE,
        tradeline?.['CREDIT-TYPE']
    ];

    const parts = [];
    for (const candidate of candidates) {
        if (!candidate) continue;
        if (typeof candidate === 'string') {
            parts.push(candidate);
            continue;
        }
        if (typeof candidate === 'object') {
            for (const value of Object.values(candidate)) {
                if (typeof value === 'string') parts.push(value);
            }
        }
    }

    return parts.join(' ').toLowerCase();
}

function extractTradelineAmount(tradeline) {
    const amountCandidates = [
        tradeline?.['HIGH-CREDIT'],
        tradeline?.['DISBURSED-AMT'],
        tradeline?.['DISBURSED-AMOUNT'],
        tradeline?.['SANCTIONED-AMT'],
        tradeline?.['CREDIT-LIMIT'],
        tradeline?.['AMOUNT'],
        tradeline?.['LOAN-AMT']
    ];

    for (const candidate of amountCandidates) {
        const numeric = parseNumberLike(candidate);
        if (numeric !== null) return numeric;
    }
    return null;
}

function computeCrifSignals(tradelines, accountSummary) {
    const normalizedTradelines = Array.isArray(tradelines) ? tradelines : [];
    const loanKeywords = ['auto', 'car', 'vehicle', 'personal'];
    let maxAutoOrPersonalLoanAmount = null;

    for (const tradeline of normalizedTradelines) {
        const typeText = extractTradelineTypeText(tradeline);
        if (!loanKeywords.some((keyword) => typeText.includes(keyword))) continue;
        const amount = extractTradelineAmount(tradeline);
        if (amount === null) continue;
        if (maxAutoOrPersonalLoanAmount === null || amount > maxAutoOrPersonalLoanAmount) {
            maxAutoOrPersonalLoanAmount = amount;
        }
    }

    const primarySummary = accountSummary?.['PRIMARY-ACCOUNTS-SUMMARY'] || {};
    const overdueAccounts = parseNumberLike(primarySummary?.['OVERDUE-ACCOUNTS']);
    const totalAmountOverdue = parseNumberLike(primarySummary?.['TOTAL-AMT-OVERDUE']);
    const noCurrentOverdue = (overdueAccounts === null || overdueAccounts <= 0)
        && (totalAmountOverdue === null || totalAmountOverdue <= 0);

    const performAttrs = Array.isArray(accountSummary?.['PERFORM-ATTRIBUTES']) ? accountSummary['PERFORM-ATTRIBUTES'] : [];
    const attrMap = {};
    for (const item of performAttrs) {
        const key = String(item?.['ATTR-NAME'] || '').trim().toUpperCase();
        if (!key) continue;
        attrMap[key] = item?.['ATTR-VALUE'];
    }
    const recentRepaymentIndicators = [
        'NEW-DELINQ-ACCOUNT-IN-LAST-SIX-MONTHS',
        'NUMBER-OF-LOANS-DELINQUENT-IN-LAST-12-MONTHS',
        'MAX-DELINQ-INCREASE-12-MONTHS',
        'TOTAL-DELINQ-INCREASE-12-MONTHS'
    ];
    let hasAnyIndicator = false;
    let hasRecentDelinquency = false;
    for (const key of recentRepaymentIndicators) {
        const numeric = parseNumberLike(attrMap[key]);
        if (numeric === null) continue;
        hasAnyIndicator = true;
        if (numeric > 0) {
            hasRecentDelinquency = true;
            break;
        }
    }
    const goodRepaymentHistoryRecently = hasAnyIndicator && !hasRecentDelinquency;

    return {
        maxAutoOrPersonalLoanAmount,
        hasLargeAutoOrPersonalLoan: maxAutoOrPersonalLoanAmount !== null && maxAutoOrPersonalLoanAmount >= 500000,
        noCurrentOverdue,
        goodRepaymentHistoryRecently
    };
}

function findFirstValueByKey(input, keyMatcher) {
    const stack = [input];
    while (stack.length > 0) {
        const current = stack.pop();
        if (!current || typeof current !== 'object') continue;
        for (const [key, value] of Object.entries(current)) {
            if (keyMatcher(key, value)) return value;
            if (value && typeof value === 'object') stack.push(value);
        }
    }
    return null;
}

function collectPhoneNumbersFromCrifNode(node, path = [], collector = new Set()) {
    if (!node || typeof node === 'undefined') return collector;
    if (Array.isArray(node)) {
        node.forEach((item, index) => collectPhoneNumbersFromCrifNode(item, [...path, String(index)], collector));
        return collector;
    }
    if (typeof node !== 'object') return collector;

    for (const [key, value] of Object.entries(node)) {
        const nextPath = [...path, key];
        const keyText = String(key || '').toUpperCase();
        const looksLikePhoneField = (
            keyText.includes('PHONE') ||
            keyText.includes('MOBILE') ||
            keyText.includes('CONTACT') ||
            keyText.includes('TEL')
        );

        if (looksLikePhoneField && value !== null && typeof value !== 'object') {
            const normalized = normalizeMobileForComparison(value);
            if (normalized.length === 10) collector.add(normalized);
        } else if (looksLikePhoneField && value && typeof value === 'object') {
            const nestedValues = Array.isArray(value) ? value : Object.values(value);
            nestedValues.forEach((nestedValue) => {
                const normalized = normalizeMobileForComparison(nestedValue);
                if (normalized.length === 10) collector.add(normalized);
            });
        }

        if (value && typeof value === 'object') {
            collectPhoneNumbersFromCrifNode(value, nextPath, collector);
        }
    }

    return collector;
}

function extractBureauMobilesFromCrifResponse(cirReport = {}) {
    const collector = new Set();
    collectPhoneNumbersFromCrifNode(cirReport?.['REQUEST-DATA'] || {}, ['REQUEST-DATA'], collector);
    collectPhoneNumbersFromCrifNode(cirReport?.['REPORT-DATA'] || {}, ['REPORT-DATA'], collector);
    return Array.from(collector);
}

function parseCrifResponseSummary(responseJson, rawText, fallbackInquiryRefNo) {
    const cirReport = responseJson?.['CIR-REPORT-FILE'] || {};
    const standardData = cirReport?.['REPORT-DATA']?.['STANDARD-DATA'] || {};
    const decodedReport = detectAndDecodeEmbeddedReport(responseJson);
    const scoreArray = Array.isArray(standardData?.SCORE) ? standardData.SCORE : [];
    const creditScoreFromArray = scoreArray.find((item) => {
        const numeric = Number(String(item?.VALUE || item?.['SCORE-VALUE'] || '').replace(/[^\d.-]/g, ''));
        return Number.isFinite(numeric) && numeric >= 300 && numeric <= 950;
    });
    const creditScore = (creditScoreFromArray
        ? Number(String(creditScoreFromArray.VALUE || creditScoreFromArray['SCORE-VALUE']).replace(/[^\d.-]/g, ''))
        : null) || findFirstNumericByKey(responseJson, (key, value) => {
        if (value === null || typeof value === 'object') return false;
        const keyText = String(key || '').toLowerCase();
        const numeric = Number(String(value).replace(/[^\d.-]/g, ''));
        return Number.isFinite(numeric) && numeric >= 300 && numeric <= 950 && (
            keyText.includes('score') ||
            keyText.includes('cibil')
        );
    }) || (() => {
        const match = String(rawText || '').match(/\b(?:credit score|cibil score|score)\D{0,20}([3-9]\d{2})\b/i);
        return match ? Number(match[1]) : null;
    })();

    const reportHtml = decodedReport?.type === 'html' ? decodedReport.content.toString('utf8') : null;

    const applicantSegment = cirReport?.['REQUEST-DATA']?.['APPLICANT-SEGMENT'] || {};
    const applicantName = [
        applicantSegment['FIRST-NAME'],
        applicantSegment['MIDDLE-NAME'],
        applicantSegment['LAST-NAME']
    ].map((x) => String(x || '').trim()).filter(Boolean).join(' ') || null;
    const providerReferenceId = cirReport?.['HEADER-SEGMENT']?.['REPORT-ID'] || null;
    const bureauStatus = cirReport?.['HEADER-SEGMENT']?.STATUS
        || cirReport?.ERRORS?.[0]?.['ERROR-CODE']
        || null;
    const tradelines = Array.isArray(standardData?.TRADELINES) ? standardData.TRADELINES : [];
    const inquiryHistory = Array.isArray(standardData?.['INQUIRY-HISTORY']) ? standardData['INQUIRY-HISTORY'] : [];
    const accountSummary = cirReport?.['REPORT-DATA']?.['ACCOUNTS-SUMMARY'] || null;
    const signals = computeCrifSignals(tradelines, accountSummary);
    const bureauMobiles = extractBureauMobilesFromCrifResponse(cirReport);

    return {
        creditScore: Number.isFinite(creditScore) ? creditScore : null,
        applicantName: applicantName ? String(applicantName) : null,
        providerReferenceId: providerReferenceId ? String(providerReferenceId) : null,
        bureauStatus: bureauStatus ? String(bureauStatus) : null,
        inquiryRefNo: fallbackInquiryRefNo || null,
        reportHtml,
        decodedReportType: decodedReport?.type || null,
        decodedReportContent: decodedReport?.content || null,
        tradelineCount: tradelines.length,
        inquiryHistoryCount: inquiryHistory.length,
        accountSummary,
        maxAutoOrPersonalLoanAmount: signals.maxAutoOrPersonalLoanAmount,
        hasLargeAutoOrPersonalLoan: signals.hasLargeAutoOrPersonalLoan,
        noCurrentOverdue: signals.noCurrentOverdue,
        goodRepaymentHistoryRecently: signals.goodRepaymentHistoryRecently,
        bureauMobiles,
        requestErrors: cirReport?.ERRORS || []
    };
}

function extractApplicantAddressFromCrifPayload(payload) {
    const raw = payload?.['REQUEST-FILE']?.INQUIRY?.['APPLICANT-SEGMENT']?.ADDRESSES?.[0] || null;
    if (!raw || typeof raw !== 'object') return null;
    return {
        type: raw.TYPE || null,
        addressText: raw['ADDRESS-TEXT'] || null,
        city: raw.CITY || null,
        state: raw.STATE || null,
        pin: raw.PIN || null,
        country: raw.COUNTRY || null
    };
}

function buildCrifSummaryForStorage(summary) {
    // Keep parsed_summary lightweight and avoid storing binary byte arrays in JSON.
    return {
        creditScore: Number.isFinite(Number(summary?.creditScore)) ? Number(summary.creditScore) : null,
        applicantName: summary?.applicantName || null,
        providerReferenceId: summary?.providerReferenceId || null,
        bureauStatus: summary?.bureauStatus || null,
        inquiryRefNo: summary?.inquiryRefNo || null,
        tradelineCount: Number.isFinite(Number(summary?.tradelineCount)) ? Number(summary.tradelineCount) : 0,
        inquiryHistoryCount: Number.isFinite(Number(summary?.inquiryHistoryCount)) ? Number(summary.inquiryHistoryCount) : 0,
        accountSummary: summary?.accountSummary || null,
        maxAutoOrPersonalLoanAmount: parseNumberLike(summary?.maxAutoOrPersonalLoanAmount),
        hasLargeAutoOrPersonalLoan: Boolean(summary?.hasLargeAutoOrPersonalLoan),
        noCurrentOverdue: typeof summary?.noCurrentOverdue === 'boolean' ? summary.noCurrentOverdue : null,
        goodRepaymentHistoryRecently: typeof summary?.goodRepaymentHistoryRecently === 'boolean' ? summary.goodRepaymentHistoryRecently : null,
        bureauMobiles: Array.isArray(summary?.bureauMobiles) ? summary.bureauMobiles : [],
        requestErrors: Array.isArray(summary?.requestErrors) ? summary.requestErrors : [],
        decodedReportType: summary?.decodedReportType || null,
        hasReportHtml: Boolean(summary?.reportHtml),
        decodedReportSize: Buffer.isBuffer(summary?.decodedReportContent) ? summary.decodedReportContent.length : null
    };
}

function buildCrifClientResult(summary, extra = {}) {
    return {
        fromCache: Boolean(extra.fromCache),
        httpStatus: Number.isFinite(Number(extra.httpStatus)) ? Number(extra.httpStatus) : null,
        creditScore: Number.isFinite(Number(summary?.creditScore)) ? Number(summary.creditScore) : null,
        bureauStatus: summary?.bureauStatus || null,
        inquiryRefNo: summary?.inquiryRefNo || null,
        applicantName: summary?.applicantName || null,
        providerReferenceId: summary?.providerReferenceId || null,
        tradelineCount: Number.isFinite(Number(summary?.tradelineCount)) ? Number(summary.tradelineCount) : 0,
        inquiryHistoryCount: Number.isFinite(Number(summary?.inquiryHistoryCount)) ? Number(summary.inquiryHistoryCount) : 0,
        accountSummary: summary?.accountSummary || null,
        maxAutoOrPersonalLoanAmount: parseNumberLike(summary?.maxAutoOrPersonalLoanAmount),
        hasLargeAutoOrPersonalLoan: Boolean(summary?.hasLargeAutoOrPersonalLoan),
        noCurrentOverdue: typeof summary?.noCurrentOverdue === 'boolean' ? summary.noCurrentOverdue : null,
        goodRepaymentHistoryRecently: typeof summary?.goodRepaymentHistoryRecently === 'boolean' ? summary.goodRepaymentHistoryRecently : null,
        bureauMobiles: Array.isArray(summary?.bureauMobiles) ? summary.bureauMobiles : [],
        requestErrors: Array.isArray(summary?.requestErrors) ? summary.requestErrors : [],
        reportHtml: summary?.reportHtml || null,
        decodedReportType: summary?.decodedReportType || null,
        decodedReportAvailable: Boolean(summary?.decodedReportType)
    };
}

function isCrifConfigured() {
    return !!(CRIF_API_URL && CRIF_CUSTOMER_ID && CRIF_PASSWORD && CRIF_USER_ID);
}

async function getLatestCreditBureauCheck(userId, panNumber) {
    const cacheHours = Number.isFinite(CRIF_CACHE_HOURS) ? CRIF_CACHE_HOURS : 168;
    const cutoff = new Date(Date.now() - (cacheHours * 60 * 60 * 1000));
    const sql = userId
        ? `SELECT *
           FROM credit_bureau_checks
           WHERE (user_id = ? OR pan_number = ?)
             AND credit_score IS NOT NULL
             AND created_at >= ?
           ORDER BY created_at DESC, id DESC
           LIMIT 1`
        : `SELECT *
           FROM credit_bureau_checks
           WHERE pan_number = ?
             AND credit_score IS NOT NULL
             AND created_at >= ?
           ORDER BY created_at DESC, id DESC
           LIMIT 1`;
    const params = userId ? [userId, panNumber, cutoff] : [panNumber, cutoff];
    const rows = await db.query(sql, params);
    return rows[0] || null;
}

async function saveEligibilityCheck({ userId, aadhaar, panNumber, creditScore }) {
    if (!panNumber || !Number.isFinite(creditScore)) return;
    await db.execute(
        `INSERT INTO eligibility_checks (user_id, aadhaar_number, pan_number, cibil_score, is_eligible)
         VALUES (?, ?, ?, ?, ?)`,
        [userId || null, aadhaar || 'NA', panNumber, creditScore, creditScore > 700]
    );
}

async function fetchAndStoreCrifCreditReport({ userId, mobile, panNumber, panData = {}, aadhaar = null }) {
    if (!panNumber) {
        throw new Error('PAN number is required for CRIF check');
    }
    if (!isCrifConfigured()) {
        throw new Error('CRIF credentials are not configured');
    }

    const panDetailRows = await db.query(
        `SELECT *
         FROM pan_details
         WHERE (? IS NOT NULL AND user_id = ?) OR pan = ?
         ORDER BY verified_at DESC, id DESC
         LIMIT 1`,
        [userId || null, userId || null, panNumber]
    );
    const mergedPanData = {
        ...(panDetailRows[0] || {}),
        ...panData
    };

    const cached = await getLatestCreditBureauCheck(userId, panNumber);
    if (cached) {
        const cachedSummary = (() => {
            try {
                return cached.parsed_summary
                    ? (typeof cached.parsed_summary === 'string' ? JSON.parse(cached.parsed_summary) : cached.parsed_summary)
                    : {};
            } catch (_error) {
                return {};
            }
        })();

        if (Number.isFinite(Number(cached.credit_score))) {
            await saveEligibilityCheck({
                userId,
                aadhaar,
                panNumber,
                creditScore: Number(cached.credit_score)
            });
        }
        return buildCrifClientResult(
            {
                creditScore: Number.isFinite(Number(cached.credit_score)) ? Number(cached.credit_score) : null,
                bureauStatus: cached.bureau_status || null,
                inquiryRefNo: cached.inquiry_ref_no || null,
                applicantName: cached.applicant_name || null,
                providerReferenceId: cached.provider_reference_id || cachedSummary?.providerReferenceId || null,
                tradelineCount: cachedSummary?.tradelineCount || 0,
                inquiryHistoryCount: cachedSummary?.inquiryHistoryCount || 0,
                accountSummary: cachedSummary?.accountSummary || null,
                maxAutoOrPersonalLoanAmount: cachedSummary?.maxAutoOrPersonalLoanAmount || null,
                hasLargeAutoOrPersonalLoan: Boolean(cachedSummary?.hasLargeAutoOrPersonalLoan),
                noCurrentOverdue: typeof cachedSummary?.noCurrentOverdue === 'boolean' ? cachedSummary.noCurrentOverdue : null,
                goodRepaymentHistoryRecently: typeof cachedSummary?.goodRepaymentHistoryRecently === 'boolean'
                    ? cachedSummary.goodRepaymentHistoryRecently
                    : null,
                bureauMobiles: Array.isArray(cachedSummary?.bureauMobiles) ? cachedSummary.bureauMobiles : [],
                requestErrors: cachedSummary?.requestErrors || [],
                reportHtml: cached.report_html || null,
                decodedReportType: cached.decoded_report_type || cachedSummary?.decodedReportType || null
            },
            { fromCache: true, httpStatus: null }
        );
    }

    const { inquiryRefNo, payload } = buildCrifRequestPayload({ panNumber, mobile, panData: mergedPanData });
    const response = await fetch(CRIF_API_URL, {
        method: 'POST',
        headers: {
            'CUSTOMER-ID': CRIF_CUSTOMER_ID,
            'PRODUCT-TYPE': CRIF_PRODUCT_TYPE,
            'PRODUCT-VER': CRIF_PRODUCT_VER,
            'Content-Type': 'application/json',
            password: CRIF_PASSWORD,
            userId: CRIF_USER_ID
        },
        body: JSON.stringify(payload)
    });

    const rawText = await response.text();
    let responseJson = {};
    try {
        responseJson = rawText ? JSON.parse(rawText) : {};
    } catch (_error) {
        responseJson = { raw: rawText };
    }

    const summary = parseCrifResponseSummary(responseJson, rawText, inquiryRefNo);
    const summaryForStorage = buildCrifSummaryForStorage(summary);
    const sanitizedResponsePayload = sanitizeCrifResponsePayloadForStorage(responseJson, rawText);
    const insertResult = await db.execute(
        `INSERT INTO credit_bureau_checks
         (user_id, mobile_number, pan_number, provider_name, inquiry_ref_no, provider_reference_id, bureau_status, credit_score, applicant_name, report_generated_at, request_payload, parsed_summary, response_payload, report_html, decoded_report_type, decoded_report_content)
         VALUES (?, ?, ?, 'CRIF_HIGH_MARK', ?, ?, ?, ?, ?, NOW(), ?, ?, ?, ?, ?, ?)`,
        [
            userId || null,
            mobile || null,
            panNumber,
            inquiryRefNo,
            summary.providerReferenceId,
            summary.bureauStatus || `${response.status}`,
            summary.creditScore,
            summary.applicantName,
            JSON.stringify(payload),
            JSON.stringify(summaryForStorage),
            sanitizedResponsePayload,
            null,
            summary.decodedReportType === 'pdf' ? summary.decodedReportType : null,
            summary.decodedReportType === 'pdf' ? summary.decodedReportContent : null
        ]
    );

    const insertedCheckId = Number(insertResult?.insertId || 0);
    const reportHtmlContent = summary.reportHtml
        || (summary.decodedReportType === 'html' && Buffer.isBuffer(summary.decodedReportContent)
            ? summary.decodedReportContent.toString('utf8')
            : null);
    if (insertedCheckId > 0 && reportHtmlContent) {
        await db.execute(
            `INSERT INTO credit_bureau_reports
             (credit_bureau_check_id, pan_number, applicant_name, applicant_address, report_type, report_content)
             VALUES (?, ?, ?, ?, 'html', ?)`,
            [
                insertedCheckId,
                panNumber,
                summary.applicantName || null,
                JSON.stringify(extractApplicantAddressFromCrifPayload(payload)),
                reportHtmlContent
            ]
        );
    }

    if (Number.isFinite(summary.creditScore)) {
        await saveEligibilityCheck({
            userId,
            aadhaar,
            panNumber,
        creditScore: summary.creditScore
        });
    }

    return buildCrifClientResult(summary, {
        fromCache: false,
        httpStatus: response.status
    });
}

async function cleanupLegacyCrifByteArraysInParsedSummary() {
    try {
        const [result] = await db.getPool().execute(
            `UPDATE credit_bureau_checks
             SET parsed_summary = JSON_REMOVE(parsed_summary, '$.decodedReportContent')
             WHERE parsed_summary IS NOT NULL
               AND JSON_EXTRACT(parsed_summary, '$.decodedReportContent') IS NOT NULL`
        );
        if (result && Number(result.affectedRows || 0) > 0) {
            console.log(`[CRIF] Cleaned legacy parsed_summary byte-array rows: ${result.affectedRows}`);
        }
    } catch (error) {
        console.warn('[CRIF] Legacy parsed_summary cleanup skipped:', error.message);
    }
}

async function migrateLegacyCrifHtmlToReportsTable() {
    try {
        const migrateSql = `
            INSERT INTO credit_bureau_reports
            (credit_bureau_check_id, pan_number, applicant_name, applicant_address, report_type, report_content)
            SELECT
                c.id,
                c.pan_number,
                c.applicant_name,
                JSON_EXTRACT(c.request_payload, '$."REQUEST-FILE"."INQUIRY"."APPLICANT-SEGMENT"."ADDRESSES"[0]'),
                'html',
                CASE
                    WHEN c.decoded_report_type = 'html' AND c.decoded_report_content IS NOT NULL THEN CONVERT(c.decoded_report_content USING utf8mb4)
                    WHEN c.report_html IS NOT NULL THEN c.report_html
                    ELSE NULL
                END AS report_content
            FROM credit_bureau_checks c
            LEFT JOIN credit_bureau_reports r
              ON r.credit_bureau_check_id = c.id AND r.report_type = 'html'
            WHERE r.id IS NULL
              AND (
                c.report_html IS NOT NULL
                OR (c.decoded_report_type = 'html' AND c.decoded_report_content IS NOT NULL)
              )
        `;
        const [migrateResult] = await db.getPool().execute(migrateSql);
        if (migrateResult && Number(migrateResult.affectedRows || 0) > 0) {
            console.log(`[CRIF] Migrated legacy HTML reports: ${migrateResult.affectedRows}`);
        }

        const [cleanupResult] = await db.getPool().execute(
            `UPDATE credit_bureau_checks
             SET report_html = NULL,
                 decoded_report_content = CASE WHEN decoded_report_type = 'html' THEN NULL ELSE decoded_report_content END,
                 decoded_report_type = CASE WHEN decoded_report_type = 'html' THEN NULL ELSE decoded_report_type END
             WHERE report_html IS NOT NULL
                OR decoded_report_type = 'html'`
        );
        if (cleanupResult && Number(cleanupResult.affectedRows || 0) > 0) {
            console.log(`[CRIF] Cleared legacy HTML from credit_bureau_checks: ${cleanupResult.affectedRows}`);
        }
    } catch (error) {
        console.warn('[CRIF] Legacy HTML migration skipped:', error.message);
    }
}

async function createApprovalRequest({ action, targetAdminId, requestedBy, secondApprover }) {
    const otpCode = String(Math.floor(100000 + Math.random() * 900000));
    await db.execute(
        `INSERT INTO admin_approval_requests (action, target_admin_id, requested_by, second_approver, otp_code, expires_at)
         VALUES (?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 10 MINUTE))`,
        [action, targetAdminId || null, requestedBy, secondApprover, otpCode]
    );
    return otpCode;
}

async function validateApproval({ action, targetAdminId, secondApprover, otpCode }) {
    const rows = await db.query(
        `SELECT id FROM admin_approval_requests
         WHERE action = ? AND (target_admin_id <=> ?) AND second_approver = ? AND otp_code = ?
         AND status = 'PENDING' AND expires_at > NOW()
         ORDER BY created_at DESC LIMIT 1`,
        [action, targetAdminId || null, secondApprover, otpCode]
    );
    if (!rows.length) return false;
    await db.execute(
        `UPDATE admin_approval_requests
         SET status = 'USED', approved_at = NOW(), used_at = NOW()
         WHERE id = ?`,
        [rows[0].id]
    );
    return true;
}

function getPaginationQuery(req) {
    const page = Math.max(1, parseInteger(req.query.page, 1));
    const pageSize = Math.min(100, Math.max(5, parseInteger(req.query.pageSize, 20)));
    return { page, pageSize, offset: (page - 1) * pageSize };
}

ensurePanDetailsTable().catch((err) => {
    console.error('PAN Details Table Init Error:', err.message);
});
ensureUserPanAuditLogsTable().catch((err) => {
    console.error('User PAN Audit Logs Table Init Error:', err.message);
});
ensureEmailOtpTable().catch((err) => {
    console.error('Email OTP Table Init Error:', err.message);
});
ensureTroubleLoginRequestsTable().catch((err) => {
    console.error('Trouble Login Requests Table Init Error:', err.message);
});
ensureLoanJourneysTable().catch((err) => {
    console.error('Loan Journeys Table Init Error:', err.message);
});
ensureEAadhaarVerificationsTable().catch((err) => {
    console.error('e-Aadhaar Verifications Table Init Error:', err.message);
});
ensureSanctionEmailRetryJobsTable().catch((err) => {
    console.error('Sanction Email Retry Jobs Table Init Error:', err.message);
});
ensureDatabaseExists(HUBBLE_WEBHOOK_DB_NAME)
    .then(() => ensureVoucherOrdersTable())
    .then(() => ensureHubbleWebhookLogsTable())
    .then(() => ensureHubbleBrandUpdatesTable())
    .then(() => ensureHubbleWalletAlertsTable())
    .catch((err) => {
        console.error('Hubble Webhook DB Init Error:', err.message);
    });
ensureBankVerificationLogsTable().catch((err) => {
    console.error('Bank Verification Logs Table Init Error:', err.message);
});
ensurePennyDropLogsTable().catch((err) => {
    console.error('Penny Drop Logs Table Init Error:', err.message);
});
ensureFaceMatchLogsTable().catch((err) => {
    console.error('Face Match Logs Table Init Error:', err.message);
});
ensureEsignLogsTable().catch((err) => {
    console.error('eSign Logs Table Init Error:', err.message);
});
ensureMoneyoneConsentLogsTable().catch((err) => {
    console.error('Moneyone Consent Logs Table Init Error:', err.message);
});
ensureMoneyoneWebhookLogsTable().catch((err) => {
    console.error('Moneyone Webhook Logs Table Init Error:', err.message);
});
ensureMoneyoneFiDataLogsTable().catch((err) => {
    console.error('Moneyone FI Data Logs Table Init Error:', err.message);
});
ensureMoneyoneSessionsTable().catch((err) => {
    console.error('Moneyone Sessions Table Init Error:', err.message);
});
ensureGeneralWebhookLogsTable().catch((err) => {
    console.error('General Webhook Logs Table Init Error:', err.message);
});
ensureCamsWebhookEventsTable().catch((err) => {
    console.error('CAMS Webhook Events Table Init Error:', err.message);
});
ensureCamsProcessedDataTables().catch((err) => {
    console.error('CAMS Processed Data Tables Init Error:', err.message);
});
ensurePaymentTransactionsTable().catch((err) => {
    console.error('Payment Transactions Table Init Error:', err.message);
});
ensureBreRuleSettingsTable().catch((err) => {
    console.error('BRE Rule Settings Table Init Error:', err.message);
});
ensureAdminOpsTables().catch((err) => {
    console.error('Admin Ops Tables Init Error:', err.message);
});
ensureKioskHeartbeatColumns().catch((err) => {
    console.error('Kiosk Heartbeat Columns Init Error:', err.message);
});
ensureKioskHeartbeatLogsTable().catch((err) => {
    console.error('Kiosk Heartbeat Logs Table Init Error:', err.message);
});
ensureRateLimitSettingsTable()
    .then(() => refreshRateLimitSettingsCache(true))
    .catch((err) => {
        console.error('Rate Limit Settings Table Init Error:', err.message);
    });
ensureCreditBureauChecksTable()
    .then(() => ensureCreditBureauReportsTable())
    .then(() => cleanupLegacyCrifByteArraysInParsedSummary())
    .then(() => migrateLegacyCrifHtmlToReportsTable())
    .catch((err) => {
        console.error('Credit Bureau Checks Table Init Error:', err.message);
    });

setInterval(() => {
    processSanctionEmailRetryJobs().catch((error) => {
        console.error('[SANCTION_EMAIL_RETRY] Unhandled interval error', error.message);
    });
}, SANCTION_EMAIL_RETRY_POLL_MS);
processSanctionEmailRetryJobs().catch((error) => {
    console.error('[SANCTION_EMAIL_RETRY] Initial run error', error.message);
});
setInterval(() => {
    processVoucherOrderPollingJobs().catch((error) => {
        console.error('[HUBBLE_VOUCHER] Unhandled polling interval error', error.message);
    });
}, HUBBLE_ORDER_STATUS_POLL_MS);
processVoucherOrderPollingJobs().catch((error) => {
    console.error('[HUBBLE_VOUCHER] Initial polling error', error.message);
});

const UNUSED_API_BLOCKLIST = new Set([
    'GET /',
    'POST /api/signup',
    'POST /api/apply-loan'
]);

const isBlockedByUnusedApiPolicy = (method, pathName) => {
    const exactKey = `${method} ${pathName}`;
    if (UNUSED_API_BLOCKLIST.has(exactKey)) return true;

    return false;
};

app.use((req, res, next) => {
    if (isBlockedByUnusedApiPolicy(req.method, req.path)) {
        return res.status(410).json({
            success: false,
            message: 'This API is disabled because it is not in active use'
        });
    }
    return next();
});

// Kiosk setup remains disabled in this client app build.
app.use('/api/kiosk/setup', (_req, res) => {
    res.status(410).json({ success: false, message: 'Kiosk setup API is disabled in this client app' });
});

// --- 1. Admin & Kiosk Setup Routes ---

// Admin Login: Step 1 (Credentials)
app.post('/api/admin/login', async (req, res) => {
    const { username, password } = req.body;
    try {
        const results = await db.query('SELECT * FROM admins WHERE username = ? AND password_hash = ?', [username, password]);
        if (results.length > 0) {
            // Check if account is active
            if (results[0].is_active === 0) {
                console.warn(`Admin Login Blocked: ${username} (Account Inactive)`);
                return res.status(403).json({ success: false, message: 'Your account is inactive. Please contact Super Admin.' });
            }

            // Check if account has expired
            if (results[0].expires_at && new Date(results[0].expires_at) < new Date()) {
                console.warn(`Admin Login Blocked: ${username} (Account Expired)`);
                return res.status(403).json({ success: false, message: 'Your account has expired. Please contact Super Admin.' });
            }

            console.log(`Admin Login Success: ${username} (Role: ${results[0].role})`);
            res.json({
                success: true,
                message: 'Credentials verified',
                mobile: results[0].mobile_number,
                role: results[0].role,
                username: results[0].username,
                permissions: results[0].permissions,
                sessionVersion: results[0].session_version || 1
            });
        } else {
            console.warn(`Admin Login Invalid: ${username}`);
            res.status(401).json({ success: false, message: 'Invalid credentials' });
        }
    } catch (err) {
        console.error(`Admin Login DB Error:`, err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/admin/approval/request', async (req, res) => {
    const { action, targetAdminId, requestedBy, secondApprover } = req.body;
    if (!action || !requestedBy || !secondApprover) {
        return res.status(400).json({ success: false, message: 'action, requestedBy, secondApprover are required' });
    }
    try {
        const otpCode = await createApprovalRequest({ action, targetAdminId, requestedBy, secondApprover });
        await logAudit(req, requestedBy, secondApprover, 'REQUEST_APPROVAL', { action, targetAdminId }, null, null);
        res.json({
            success: true,
            message: 'Approval OTP generated'
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// Create New Admin (Restricted Endpoint)
app.post('/api/admin/create', async (req, res) => {
    const { username, password, mobile, role, expires_at, performedBy } = req.body;
    try {
        const sql = `INSERT INTO admins (username, password_hash, mobile_number, role, expires_at) VALUES (?, ?, ?, ?, ?)`;
        const result = await db.execute(sql, [username, password, mobile, role || 'VIEW_ONLY', expires_at || null]);

        await logAudit(req, performedBy || 'System', username, 'CREATE_ADMIN', { role, mobile }, null, {
            id: result.insertId,
            username,
            role: role || 'VIEW_ONLY',
            mobile_number: mobile,
            expires_at: expires_at || null
        });

        res.json({ success: true, message: 'Admin created successfully' });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 4. Unified Admin Profile Update (role + permissions + expiry in one save)
app.post('/api/admin/update-profile', async (req, res) => {
    const { id, role, permissions, expires_at, performedBy, secondApprover, approvalCode } = req.body;
    try {
        const check = await db.query('SELECT id, username, role, permissions, expires_at FROM admins WHERE id = ?', [id]);
        if (!check[0]) return res.status(404).json({ success: false, message: 'Admin not found' });

        const requiresApproval = check[0].role !== 'SUPER_ADMIN' && role === 'SUPER_ADMIN';
        if (requiresApproval) {
            if (!secondApprover || !approvalCode) {
                return res.status(403).json({ success: false, message: 'Second approver OTP required for role escalation' });
            }
            const approved = await validateApproval({
                action: 'ROLE_ESCALATION',
                targetAdminId: id,
                secondApprover,
                otpCode: approvalCode
            });
            if (!approved) {
                return res.status(403).json({ success: false, message: 'Invalid or expired approval OTP' });
            }
        }

        await db.execute(
            'UPDATE admins SET role = ?, permissions = ?, expires_at = ? WHERE id = ?',
            [role, JSON.stringify(permissions), expires_at || null, id]
        );
        await logAudit(req, performedBy || 'System', check[0].username, 'UPDATE_PROFILE', { role, permissions, expires_at }, {
            role: check[0].role,
            permissions: check[0].permissions,
            expires_at: check[0].expires_at
        }, {
            role,
            permissions,
            expires_at: expires_at || null
        });
        res.json({ success: true, message: 'Profile saved successfully' });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 4c. Toggle Admin Status (Super Admin only)
app.post('/api/admin/toggle-status', async (req, res) => {
    const { id, is_active, performedBy } = req.body;
    try {
        const check = await db.query('SELECT username, is_active FROM admins WHERE id = ?', [id]);
        if (!check[0]) return res.status(404).json({ success: false, message: 'Admin not found' });
        await db.execute('UPDATE admins SET is_active = ? WHERE id = ?', [is_active ? 1 : 0, id]);
        await logAudit(req, performedBy || 'System', check[0]?.username, is_active ? 'ACTIVATE_ACCOUNT' : 'DEACTIVATE_ACCOUNT', {}, {
            is_active: check[0].is_active
        }, {
            is_active: is_active ? 1 : 0
        });
        res.json({ success: true, message: `Status updated to ${is_active ? 'Active' : 'Inactive'}` });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 4d. Reset Admin Password (Super Admin only)
app.post('/api/admin/reset-password', async (req, res) => {
    const { id, password, performedBy } = req.body;
    try {
        const check = await db.query('SELECT username FROM admins WHERE id = ?', [id]);
        if (!check[0]) return res.status(404).json({ success: false, message: 'Admin not found' });
        await db.execute('UPDATE admins SET password_hash = ? WHERE id = ?', [password, id]);
        await logAudit(req, performedBy || 'System', check[0]?.username, 'RESET_PASSWORD', {}, null, { password_reset: true });
        res.json({ success: true, message: 'Password reset successfully' });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 4e. Delete Admin Account (Super Admin only)
app.post('/api/admin/delete', async (req, res) => {
    const { id, performedBy, secondApprover, approvalCode } = req.body;
    try {
        const check = await db.query('SELECT id, username, role, mobile_number, is_active, expires_at FROM admins WHERE id = ?', [id]);
        if (!check[0]) return res.status(404).json({ success: false, message: 'Admin not found' });

        if (check[0].username === 'superadmin') {
            return res.status(403).json({ success: false, message: 'Cannot delete the primary superadmin account' });
        }

        if (!secondApprover || !approvalCode) {
            return res.status(403).json({ success: false, message: 'Second approver OTP required for delete' });
        }
        const approved = await validateApproval({
            action: 'DELETE_ADMIN',
            targetAdminId: id,
            secondApprover,
            otpCode: approvalCode
        });
        if (!approved) {
            return res.status(403).json({ success: false, message: 'Invalid or expired approval OTP' });
        }

        await db.execute('DELETE FROM admins WHERE id = ?', [id]);

        await logAudit(req, performedBy || 'System', check[0].username, 'DELETE_ADMIN', {}, check[0], null);

        res.json({ success: true, message: 'Account deleted successfully' });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 5. Fetch OTP Leads (Mobile entered but not registered)
app.get('/api/admin/otp-leads', async (req, res) => {
    try {
        const { page, pageSize, offset } = getPaginationQuery(req);
        const search = String(req.query.search || '').trim();
        const sortDir = String(req.query.sortDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
        const allowedSort = { last_otp_at: 'last_otp_at', otp_count: 'otp_count', mobile_number: 'mobile_number' };
        const sortBy = allowedSort[req.query.sortBy] || 'last_otp_at';
        const whereSql = search ? 'AND o.mobile_number LIKE ?' : '';
        const params = search ? [safeLikeValue(search)] : [];

        const countSql = `
            SELECT COUNT(*) AS total
            FROM (
                SELECT o.mobile_number
                FROM otps o
                LEFT JOIN users u ON o.mobile_number = u.mobile_number
                WHERE u.id IS NULL ${whereSql}
                GROUP BY o.mobile_number
            ) t
        `;
        const totalRows = await db.query(countSql, params);

        const sql = `
            SELECT o.mobile_number, MAX(o.created_at) as last_otp_at, COUNT(o.id) as otp_count
            FROM otps o
            LEFT JOIN users u ON o.mobile_number = u.mobile_number
            WHERE u.id IS NULL ${whereSql}
            GROUP BY o.mobile_number
            ORDER BY ${sortBy} ${sortDir}
            LIMIT ? OFFSET ?
        `;
        const results = await db.query(sql, [...params, pageSize, offset]);
        const paged = buildPagedResponse(results, totalRows[0]?.total || 0, page, pageSize);
        res.json({ success: true, leads: paged.rows, rows: paged.rows, pagination: paged });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 6. Fetch All Admin Users
app.get('/api/admin/admins', async (req, res) => {
    try {
        const { page, pageSize, offset } = getPaginationQuery(req);
        const search = String(req.query.search || '').trim();
        const status = String(req.query.status || '').trim().toLowerCase();
        const sortDir = String(req.query.sortDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
        const allowedSort = { created_at: 'created_at', username: 'username', role: 'role', expires_at: 'expires_at' };
        const sortBy = allowedSort[req.query.sortBy] || 'created_at';
        const where = [];
        const params = [];
        if (search) {
            where.push('(username LIKE ? OR mobile_number LIKE ?)');
            params.push(safeLikeValue(search), safeLikeValue(search));
        }
        if (status === 'active') where.push('(is_active = 1 AND (expires_at IS NULL OR expires_at >= NOW()))');
        if (status === 'inactive') where.push('is_active = 0');
        if (status === 'expired') where.push('(expires_at IS NOT NULL AND expires_at < NOW())');
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

        const totalRows = await db.query(`SELECT COUNT(*) AS total FROM admins ${whereSql}`, params);
        const results = await db.query(
            `SELECT id, username, mobile_number, role, permissions, is_active, expires_at, created_at, session_version
             FROM admins ${whereSql} ORDER BY ${sortBy} ${sortDir} LIMIT ? OFFSET ?`,
            [...params, pageSize, offset]
        );
        const paged = buildPagedResponse(results, totalRows[0]?.total || 0, page, pageSize);
        res.json({ success: true, admins: paged.rows, rows: paged.rows, pagination: paged });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 7. Fetch Audit Logs
app.get('/api/admin/audit-logs', async (req, res) => {
    try {
        const { page, pageSize, offset } = getPaginationQuery(req);
        const search = String(req.query.search || '').trim();
        const action = String(req.query.action || '').trim();
        const sortDir = String(req.query.sortDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
        const allowedSort = { created_at: 'created_at', action: 'action', performed_by: 'performed_by' };
        const sortBy = allowedSort[req.query.sortBy] || 'created_at';
        const where = [];
        const params = [];
        if (search) {
            where.push('(performed_by LIKE ? OR target_admin LIKE ? OR action LIKE ?)');
            params.push(safeLikeValue(search), safeLikeValue(search), safeLikeValue(search));
        }
        if (action) {
            where.push('action = ?');
            params.push(action);
        }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

        const totalRows = await db.query(`SELECT COUNT(*) AS total FROM admin_audit_logs ${whereSql}`, params);
        const results = await db.query(
            `SELECT id, performed_by, target_admin, action, details, ip_address, user_agent, before_state, after_state, state_diff, created_at
             FROM admin_audit_logs ${whereSql} ORDER BY ${sortBy} ${sortDir} LIMIT ? OFFSET ?`,
            [...params, pageSize, offset]
        );

        const anomalyRows = await db.query(`
            SELECT performed_by, action, COUNT(*) AS count_24h
            FROM admin_audit_logs
            WHERE created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)
              AND action IN ('RESET_PASSWORD','DELETE_ADMIN')
            GROUP BY performed_by, action
            HAVING COUNT(*) >= 3
            ORDER BY count_24h DESC
        `);
        const anomalies = anomalyRows.map((r) => ({
            severity: r.count_24h >= 8 ? 'high' : 'medium',
            performedBy: r.performed_by,
            action: r.action,
            count24h: Number(r.count_24h)
        }));
        const paged = buildPagedResponse(results, totalRows[0]?.total || 0, page, pageSize);
        res.json({ success: true, logs: paged.rows, rows: paged.rows, anomalies, pagination: paged });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/admin/audit-logs/export.csv', async (req, res) => {
    try {
        const logs = await db.query(
            `SELECT created_at, performed_by, target_admin, action, ip_address, user_agent, details
             FROM admin_audit_logs
             ORDER BY created_at DESC LIMIT 2000`
        );
        const csv = toCsv(logs);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="admin-audit-${Date.now()}.csv"`);
        res.send(csv);
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// Admin OTP: Step 2 (Register/Update Kiosk)
app.post('/api/kiosk/setup', async (req, res) => {
    const { kioskId, city, state, landmark, coordinates, mobile, otp } = req.body;
    try {
        // Verify OTP first
        const otpCheck = await db.query('SELECT * FROM otps WHERE mobile_number = ? AND otp_code = ? AND is_used = FALSE AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1', [mobile, otp]);

        if (otpCheck.length === 0) {
            console.warn('Kiosk Setup Invalid OTP/Mobile');
            return res.status(401).json({ success: false, message: 'Invalid or expired OTP' });
        }

        // Mark OTP as used
        await db.execute('UPDATE otps SET is_used = TRUE WHERE id = ?', [otpCheck[0].id]);
        console.log(`OTP Verified for Kiosk Setup: ${mobile}`);

        // Upsert Kiosk Info
        const sql = `INSERT INTO kiosks (kiosk_uuid, location_name, city, state, landmark, coordinates) 
                     VALUES (?, ?, ?, ?, ?, ?) 
                     ON DUPLICATE KEY UPDATE city=?, state=?, landmark=?, coordinates=?, location_name=?`;

        const locName = `${landmark}, ${city}`;
        await db.execute(sql, [kioskId, locName, city, state, landmark, coordinates, city, state, landmark, coordinates, locName]);
        console.log(`Kiosk Registered/Updated Success: ${kioskId}`);

        res.json({ success: true, message: 'Kiosk setup successfully' });
    } catch (err) {
        console.error(`Kiosk Setup Error:`, err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/kiosk/heartbeat', async (req, res) => {
    const kioskIdRaw = normalizeKioskIdInput(req.body?.kioskId);
    const reason = String(req.body?.reason || 'heartbeat').trim().slice(0, 32);
    const path = String(req.body?.path || '').trim().slice(0, 255);
    const source = String(req.body?.source || 'kiosk-main-ui').trim().slice(0, 64);
    const appVersion = String(req.body?.appVersion || req.body?.app_version || 'browser-test').trim().slice(0, 50);
    const deviceStatus = String(req.body?.deviceStatus || req.body?.device_status || 'RUNNING').trim().slice(0, 50);
    const payload = req.body?.payload && typeof req.body.payload === 'object' ? req.body.payload : {};
    const ipAddress = String(
        req.headers['x-forwarded-for']?.toString().split(',')[0]?.trim()
        || req.ip
        || req.socket?.remoteAddress
        || ''
    ).slice(0, 64) || null;

    if (!kioskIdRaw) {
        return res.status(400).json({ success: false, message: 'kioskId is required' });
    }

    try {
        const kioskId = await resolveKioskId(kioskIdRaw);
        if (!kioskId) {
            return res.status(404).json({ success: false, message: 'Kiosk not found' });
        }

        await db.execute(
            `UPDATE kiosks
             SET last_seen_at = NOW(),
                 last_heartbeat_at = NOW(),
                 last_heartbeat_ip = ?,
                 device_version = ?
             WHERE id = ?`,
            [ipAddress, appVersion, kioskId]
        );
        await db.execute(
            `INSERT INTO kiosk_heartbeats
             (kiosk_id, heartbeat_at, ip_address, app_version, device_status, payload)
             VALUES (?, NOW(), ?, ?, ?, ?)`,
            [
                kioskId,
                ipAddress,
                appVersion,
                deviceStatus,
                JSON.stringify({
                    source,
                    route: path || null,
                    reason: reason || null,
                    ...payload
                })
            ]
        );

        res.json({
            success: true,
            kioskId: kioskIdRaw,
            receivedAt: new Date().toISOString(),
            reason,
            path,
            source,
            appVersion,
            deviceStatus
        });
    } catch (err) {
        console.error('Kiosk Heartbeat Error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// --- Admin Dashboard API Routes ---

// 1. Overview Statistics
app.get('/api/admin/stats', async (req, res) => {
    try {
        const usersCount = await db.query('SELECT COUNT(*) as total FROM users');
        const leadsCount = await db.query('SELECT COUNT(*) as total FROM leads');
        const kiosksCount = await db.query('SELECT COUNT(*) as total FROM kiosks');
        const appsCount = await db.query('SELECT COUNT(*) as total FROM loan_applications');
        const pendingCount = await db.query("SELECT COUNT(*) as total FROM loan_applications WHERE application_status = 'PENDING'");

        res.json({
            success: true,
            stats: {
                totalUsers: usersCount[0]?.total || 0,
                totalLeads: leadsCount[0]?.total || 0,
                totalKiosks: kiosksCount[0]?.total || 0,
                totalApplications: appsCount[0]?.total || 0,
                pendingApplications: pendingCount[0]?.total || 0
            }
        });
    } catch (err) {
        console.error('Stats fetch error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/admin/observability', async (req, res) => {
    try {
        const dbStart = Date.now();
        await db.query('SELECT 1 AS ok');
        const dbLatencyMs = Date.now() - dbStart;
        const uptimeSec = Math.floor((Date.now() - runtimeMetrics.startedAt) / 1000);
        const total = runtimeMetrics.totalRequests || 1;
        const errorRatePct = Number(((runtimeMetrics.errorRequests / total) * 100).toFixed(2));
        let smsProvider = { status: 'unknown', latencyMs: null };
        const smsConfig = buildSmsProviderConfig();
        const shouldProbeSms = String(req.query.probeSms || 'false').toLowerCase() === 'true';
        if (smsConfig.isConfigured) {
            smsProvider = { status: 'configured', latencyMs: null };
        }
        if (shouldProbeSms && smsConfig.isConfigured) {
            const smsStart = Date.now();
            try {
                await dispatchSms(smsConfig, '9999999999', 'test');
                smsProvider = { status: 'reachable', latencyMs: Date.now() - smsStart };
            } catch (_err) {
                smsProvider = { status: 'degraded', latencyMs: Date.now() - smsStart };
            }
        }

        let failedJobs = [];
        try {
            failedJobs = await db.query(
                `SELECT id, action, details, created_at
                 FROM admin_audit_logs
                 WHERE action LIKE '%FAILED%'
                 ORDER BY created_at DESC
                 LIMIT 5`
            );
        } catch (_err) {
            failedJobs = [];
        }

        res.json({
            success: true,
            observability: {
                apiLatencyMs: dbLatencyMs,
                dbHealth: dbLatencyMs < 500 ? 'healthy' : 'slow',
                smsProvider,
                errorRatePct,
                uptimeSec,
                lastFailedJobs: failedJobs,
                recentErrors: runtimeMetrics.lastErrors.slice(0, 10)
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 2. Fetch All Clients (Users joined with Leads)
app.get('/api/admin/clients', async (req, res) => {
    try {
        const { page, pageSize, offset } = getPaginationQuery(req);
        const search = String(req.query.search || '').trim();
        const sortDir = String(req.query.sortDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
        const allowedSort = { created_at: 'u.created_at', full_name: 'u.full_name', mobile_number: 'u.mobile_number' };
        const sortBy = allowedSort[req.query.sortBy] || 'u.created_at';
        const where = [];
        const params = [];
        if (search) {
            where.push('(u.full_name LIKE ? OR u.mobile_number LIKE ? OR l.pan_number LIKE ?)');
            params.push(safeLikeValue(search), safeLikeValue(search), safeLikeValue(search));
        }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

        const totalRows = await db.query(
            `SELECT COUNT(*) AS total
             FROM users u
             LEFT JOIN leads l ON u.mobile_number = l.mobile_number
             LEFT JOIN kiosks k ON u.registered_at_kiosk_id = k.id
             ${whereSql}`,
            params
        );
        const sql = `
            SELECT u.*, l.pan_number, k.location_name as kiosk_name,
                   COALESCE(u.is_blocked, 0) AS is_blocked,
                   COALESCE(u.risk_level, 'LOW') AS risk_level,
                   COALESCE(u.admin_note, '') AS admin_note
            FROM users u
            LEFT JOIN leads l ON u.mobile_number = l.mobile_number
            LEFT JOIN kiosks k ON u.registered_at_kiosk_id = k.id
            ${whereSql}
            ORDER BY ${sortBy} ${sortDir}
            LIMIT ? OFFSET ?
        `;
        const results = await db.query(sql, [...params, pageSize, offset]);
        const paged = buildPagedResponse(results, totalRows[0]?.total || 0, page, pageSize);
        res.json({ success: true, clients: paged.rows, rows: paged.rows, pagination: paged });
    } catch (err) {
        console.error('Clients fetch error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/admin/client/:id/details', async (req, res) => {
    const clientId = Number(req.params.id);
    if (!Number.isInteger(clientId) || clientId <= 0) {
        return res.status(400).json({ success: false, message: 'Invalid client id' });
    }
    try {
        const users = await db.query(
            `SELECT u.id, u.full_name, u.mobile_number, u.email, u.pan_number, u.registration_location, u.profile_pic_url,
                    u.created_at, u.updated_at, COALESCE(u.is_blocked, 0) AS is_blocked, COALESCE(u.risk_level, 'LOW') AS risk_level,
                    COALESCE(u.admin_note, '') AS admin_note, k.location_name AS kiosk_name
             FROM users u
             LEFT JOIN kiosks k ON u.registered_at_kiosk_id = k.id
             WHERE u.id = ?
             LIMIT 1`,
            [clientId]
        );
        if (!users.length) return res.status(404).json({ success: false, message: 'Client not found' });
        const user = users[0];
        const panDetails = await db.query(
            `SELECT pan, fullname, aadhaar_linked, email, mobile, address_json, verified_at
             FROM pan_details
             WHERE user_id = ?
             ORDER BY verified_at DESC, id DESC
             LIMIT 1`,
            [clientId]
        );
        const applications = await db.query(
            `SELECT id, loan_amount, interest_rate, tenure_months, bank_name, application_status, applied_at
             FROM loan_applications
             WHERE user_id = ?
             ORDER BY applied_at DESC
             LIMIT 10`,
            [clientId]
        );
        const docs = await db.query(
            `SELECT d.id, d.document_type, d.file_path, d.uploaded_at
             FROM documents d
             JOIN loan_applications la ON la.id = d.application_id
             WHERE la.user_id = ?
             ORDER BY d.uploaded_at DESC
             LIMIT 20`,
            [clientId]
        );
        res.json({
            success: true,
            details: {
                user,
                pan: panDetails[0] || null,
                applications,
                documents: docs
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/admin/client/update-controls', async (req, res) => {
    const { id, is_blocked, risk_level, admin_note, performedBy } = req.body;
    const clientId = Number(id);
    if (!Number.isInteger(clientId) || clientId <= 0) {
        return res.status(400).json({ success: false, message: 'Invalid client id' });
    }
    const normalizedRisk = ['LOW', 'MEDIUM', 'HIGH'].includes(String(risk_level || '').toUpperCase())
        ? String(risk_level).toUpperCase()
        : 'LOW';
    const safeNote = String(admin_note || '').slice(0, 1500);
    try {
        const existing = await db.query(
            `SELECT id, full_name, is_blocked, risk_level, admin_note FROM users WHERE id = ? LIMIT 1`,
            [clientId]
        );
        if (!existing.length) return res.status(404).json({ success: false, message: 'Client not found' });
        await db.execute(
            `UPDATE users
             SET is_blocked = ?, risk_level = ?, admin_note = ?
             WHERE id = ?`,
            [is_blocked ? 1 : 0, normalizedRisk, safeNote || null, clientId]
        );
        await logAudit(
            req,
            performedBy || 'System',
            existing[0].full_name || `user:${clientId}`,
            'UPDATE_CLIENT_CONTROLS',
            { clientId },
            existing[0],
            { is_blocked: is_blocked ? 1 : 0, risk_level: normalizedRisk, admin_note: safeNote || null }
        );
        res.json({
            success: true,
            message: 'Client controls updated',
            client: { id: clientId, is_blocked: is_blocked ? 1 : 0, risk_level: normalizedRisk, admin_note: safeNote }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/admin/bre-config', async (_req, res) => {
    try {
        const config = await getBreRuleConfigFromDb();
        const settings = Object.entries(BRE_SETTING_DEFINITIONS).map(([key, definition]) => ({
            key,
            value: config[key],
            valueType: definition.valueType,
            description: definition.description
        }));
        res.json({ success: true, config, settings });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/admin/bre-config', async (req, res) => {
    const updates = req.body?.config && typeof req.body.config === 'object' ? req.body.config : null;
    const performedBy = String(req.body?.performedBy || 'System').trim();
    if (!updates || !Object.keys(updates).length) {
        return res.status(400).json({ success: false, message: 'config object is required' });
    }

    try {
        const beforeConfig = await getBreRuleConfigFromDb();
        for (const [key, rawValue] of Object.entries(updates)) {
            const normalizedValue = normalizeBreSettingValue(key, rawValue);
            await db.execute(
                `UPDATE bre_rule_settings
                 SET setting_value = ?, updated_by = ?
                 WHERE setting_key = ?`,
                [normalizedValue, performedBy || 'System', key]
            );
        }
        const afterConfig = await getBreRuleConfigFromDb();
        await logAudit(req, performedBy || 'System', 'BRE_RULE_ENGINE', 'UPDATE_BRE_CONFIG', { updatedKeys: Object.keys(updates) }, beforeConfig, afterConfig);
        res.json({ success: true, message: 'BRE configuration updated', config: afterConfig });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/admin/rate-limit-config', async (_req, res) => {
    try {
        const config = await refreshRateLimitSettingsCache(true);
        const settings = Object.entries(RATE_LIMIT_SETTING_DEFINITIONS).map(([key, definition]) => ({
            key,
            value: config[key],
            valueType: definition.valueType,
            category: definition.category,
            description: definition.description,
            min: definition.min ?? null
        }));
        res.json({ success: true, config, settings, database: ADMIN_DB_NAME });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/admin/rate-limit-config', async (req, res) => {
    const updates = req.body?.config && typeof req.body.config === 'object' ? req.body.config : null;
    const performedBy = String(req.body?.performedBy || 'System').trim();
    if (!updates || !Object.keys(updates).length) {
        return res.status(400).json({ success: false, message: 'config object is required' });
    }

    try {
        const beforeConfig = await refreshRateLimitSettingsCache(true);
        for (const [key, rawValue] of Object.entries(updates)) {
            const normalizedValue = normalizeRateLimitSettingValue(key, rawValue);
            await db.executeOnDatabase(
                ADMIN_DB_NAME,
                `UPDATE rate_limit_settings
                 SET setting_value = ?, updated_by = ?
                 WHERE setting_key = ?`,
                [normalizedValue, performedBy || 'System', key]
            );
        }
        const afterConfig = await refreshRateLimitSettingsCache(true);
        await logAudit(
            req,
            performedBy || 'System',
            'RATE_LIMITER',
            'UPDATE_RATE_LIMIT_CONFIG',
            { updatedKeys: Object.keys(updates), database: ADMIN_DB_NAME },
            beforeConfig,
            afterConfig
        );
        res.json({ success: true, message: 'Rate limit configuration updated', config: afterConfig, database: ADMIN_DB_NAME });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 3. Fetch All Kiosks
app.get('/api/admin/kiosks', async (req, res) => {
    try {
        const { page, pageSize, offset } = getPaginationQuery(req);
        const search = String(req.query.search || '').trim();
        const sortDir = String(req.query.sortDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
        const allowedSort = { installed_at: 'installed_at', kiosk_uuid: 'kiosk_uuid', city: 'city' };
        const sortBy = allowedSort[req.query.sortBy] || 'installed_at';
        const where = [];
        const params = [];
        if (search) {
            where.push('(kiosk_uuid LIKE ? OR city LIKE ? OR state LIKE ? OR landmark LIKE ?)');
            params.push(safeLikeValue(search), safeLikeValue(search), safeLikeValue(search), safeLikeValue(search));
        }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const totalRows = await db.query(`SELECT COUNT(*) AS total FROM kiosks ${whereSql}`, params);
        const results = await db.query(
            `SELECT *,
                    CASE
                        WHEN last_heartbeat_at IS NOT NULL
                         AND last_heartbeat_at >= DATE_SUB(NOW(), INTERVAL 5 MINUTE)
                        THEN TRUE
                        ELSE FALSE
                    END AS is_online
             FROM kiosks ${whereSql} ORDER BY ${sortBy} ${sortDir} LIMIT ? OFFSET ?`,
            [...params, pageSize, offset]
        );
        const paged = buildPagedResponse(results, totalRows[0]?.total || 0, page, pageSize);
        res.json({ success: true, kiosks: paged.rows, rows: paged.rows, pagination: paged });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 4. Fetch All Loan Applications
app.get('/api/admin/applications', async (req, res) => {
    try {
        const { page, pageSize, offset } = getPaginationQuery(req);
        const search = String(req.query.search || '').trim();
        const status = String(req.query.status || '').trim().toUpperCase();
        const sortDir = String(req.query.sortDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
        const allowedSort = { applied_at: 'la.applied_at', loan_amount: 'la.loan_amount', application_status: 'la.application_status' };
        const sortBy = allowedSort[req.query.sortBy] || 'la.applied_at';
        const where = [];
        const params = [];
        if (search) {
            where.push('(u.full_name LIKE ? OR u.mobile_number LIKE ? OR la.bank_name LIKE ?)');
            params.push(safeLikeValue(search), safeLikeValue(search), safeLikeValue(search));
        }
        if (status) {
            where.push('la.application_status = ?');
            params.push(status);
        }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const totalRows = await db.query(
            `SELECT COUNT(*) AS total
             FROM loan_applications la
             LEFT JOIN users u ON la.user_id = u.id
             ${whereSql}`,
            params
        );
        const sql = `
            SELECT la.*, u.full_name, u.mobile_number 
            FROM loan_applications la 
            LEFT JOIN users u ON la.user_id = u.id 
            ${whereSql}
            ORDER BY ${sortBy} ${sortDir}
            LIMIT ? OFFSET ?
        `;
        const results = await db.query(sql, [...params, pageSize, offset]);
        const paged = buildPagedResponse(results, totalRows[0]?.total || 0, page, pageSize);
        res.json({ success: true, applications: paged.rows, rows: paged.rows, pagination: paged });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/admin/bulk', async (req, res) => {
    const { adminIds, action, payload, performedBy } = req.body;
    if (!Array.isArray(adminIds) || adminIds.length === 0) {
        return res.status(400).json({ success: false, message: 'adminIds array is required' });
    }
    const ids = adminIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0);
    if (!ids.length) return res.status(400).json({ success: false, message: 'No valid admin IDs' });
    try {
        const placeholders = ids.map(() => '?').join(',');
        const targets = await db.query(`SELECT id, username, role, permissions, is_active, expires_at, session_version FROM admins WHERE id IN (${placeholders})`, ids);
        const targetMap = new Map(targets.map((t) => [t.id, t]));
        const applied = [];

        for (const id of ids) {
            const current = targetMap.get(id);
            if (!current || current.username === 'superadmin') continue;
            let updateSql = null;
            let updateParams = [];
            let before = current;
            let after = {};

            if (action === 'ACTIVATE') {
                updateSql = 'UPDATE admins SET is_active = 1 WHERE id = ?';
                updateParams = [id];
                after = { is_active: 1 };
            } else if (action === 'DEACTIVATE') {
                updateSql = 'UPDATE admins SET is_active = 0 WHERE id = ?';
                updateParams = [id];
                after = { is_active: 0 };
            } else if (action === 'SET_EXPIRY') {
                updateSql = 'UPDATE admins SET expires_at = ? WHERE id = ?';
                updateParams = [payload?.expires_at || null, id];
                after = { expires_at: payload?.expires_at || null };
            } else if (action === 'REVOKE_SESSIONS') {
                updateSql = 'UPDATE admins SET session_version = session_version + 1 WHERE id = ?';
                updateParams = [id];
                after = { session_version: (current.session_version || 1) + 1 };
            } else if (action === 'GRANT_MODULE' || action === 'REVOKE_MODULE') {
                const moduleKey = String(payload?.module || '').trim();
                if (!moduleKey) continue;
                let perms = {};
                try { perms = typeof current.permissions === 'string' ? JSON.parse(current.permissions) : (current.permissions || {}); } catch (_e) { perms = {}; }
                perms[moduleKey] = action === 'GRANT_MODULE';
                updateSql = 'UPDATE admins SET permissions = ? WHERE id = ?';
                updateParams = [JSON.stringify(perms), id];
                after = { permissions: perms };
            } else {
                return res.status(400).json({ success: false, message: 'Unsupported bulk action' });
            }

            await db.execute(updateSql, updateParams);
            await logAudit(req, performedBy || 'System', current.username, `BULK_${action}`, { adminIds: ids, payload: payload || {} }, before, after);
            applied.push(id);
        }

        res.json({ success: true, message: `Bulk action ${action} applied`, appliedCount: applied.length, appliedIds: applied });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/admin/reports', async (req, res) => {
    try {
        const rangeDays = Math.min(90, Math.max(7, parseInteger(req.query.rangeDays, 30)));

        const applicationSeries = await db.query(
            `SELECT DATE(applied_at) AS day, COUNT(*) AS count
             FROM loan_applications
             WHERE applied_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
             GROUP BY DATE(applied_at)
             ORDER BY day ASC`,
            [rangeDays]
        );
        const otpDropoffSeries = await db.query(
            `SELECT DATE(o.created_at) AS day, COUNT(DISTINCT o.mobile_number) AS count
             FROM otps o
             LEFT JOIN users u ON u.mobile_number = o.mobile_number
             WHERE o.created_at >= DATE_SUB(NOW(), INTERVAL ? DAY) AND u.id IS NULL
             GROUP BY DATE(o.created_at)
             ORDER BY day ASC`,
            [rangeDays]
        );
        const kioskPerformance = await db.query(
            `SELECT k.kiosk_uuid, k.city, COUNT(la.id) AS applications, COALESCE(SUM(la.loan_amount), 0) AS total_amount
             FROM kiosks k
             LEFT JOIN loan_applications la ON la.initiated_at_kiosk_id = k.id
                AND la.applied_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
             GROUP BY k.id, k.kiosk_uuid, k.city
             ORDER BY applications DESC
             LIMIT 20`,
            [rangeDays]
        );
        const adminActivity = await db.query(
            `SELECT performed_by, action, COUNT(*) AS count
             FROM admin_audit_logs
             WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
             GROUP BY performed_by, action
             ORDER BY count DESC
             LIMIT 100`,
            [rangeDays]
        );

        res.json({
            success: true,
            rangeDays,
            reports: {
                applicationSeries,
                otpDropoffSeries,
                kioskPerformance,
                adminActivity
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/admin/reports/export.csv', async (req, res) => {
    try {
        const rangeDays = Math.min(90, Math.max(7, parseInteger(req.query.rangeDays, 30)));
        const type = String(req.query.type || 'applications');
        let rows = [];
        if (type === 'applications') {
            rows = await db.query(
                `SELECT DATE(applied_at) AS day, COUNT(*) AS applications
                 FROM loan_applications
                 WHERE applied_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
                 GROUP BY DATE(applied_at)
                 ORDER BY day ASC`,
                [rangeDays]
            );
        } else if (type === 'otp-dropoff') {
            rows = await db.query(
                `SELECT DATE(o.created_at) AS day, COUNT(DISTINCT o.mobile_number) AS otp_dropoff
                 FROM otps o
                 LEFT JOIN users u ON u.mobile_number = o.mobile_number
                 WHERE o.created_at >= DATE_SUB(NOW(), INTERVAL ? DAY) AND u.id IS NULL
                 GROUP BY DATE(o.created_at)
                 ORDER BY day ASC`,
                [rangeDays]
            );
        } else if (type === 'kiosk') {
            rows = await db.query(
                `SELECT k.kiosk_uuid, k.city, COUNT(la.id) AS applications, COALESCE(SUM(la.loan_amount), 0) AS total_amount
                 FROM kiosks k
                 LEFT JOIN loan_applications la ON la.initiated_at_kiosk_id = k.id
                    AND la.applied_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
                 GROUP BY k.id, k.kiosk_uuid, k.city
                 ORDER BY applications DESC`,
                [rangeDays]
            );
        } else {
            rows = await db.query(
                `SELECT performed_by, action, COUNT(*) AS count
                 FROM admin_audit_logs
                 WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
                 GROUP BY performed_by, action
                 ORDER BY count DESC`,
                [rangeDays]
            );
        }
        const csv = toCsv(rows);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="admin-report-${type}-${Date.now()}.csv"`);
        res.send(csv);
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/health', async (req, res) => {
    try {
        await db.query('SELECT 1 AS ok');
        res.json({ backend: 'ok', db: 'ok', status: 'ok', database: process.env.DB_NAME || null });
    } catch (err) {
        res.status(500).json({ backend: 'ok', db: 'error', status: 'error', error: err.message });
    }
});

const { S3Client, GetObjectCommand, PutObjectCommand } = require('@aws-sdk/client-s3');
const multerS3 = require('multer-s3');

const isVercelRuntime = Boolean(process.env.VERCEL);
const hasS3Bucket = Boolean(process.env.AWS_S3_BUCKET);
const hasStaticAwsCreds = Boolean(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY);
// Vercel serverless does not provide instance-role credentials, so static keys are required there.
const s3Enabled = hasS3Bucket && (hasStaticAwsCreds || !isVercelRuntime);
let s3 = null;

function sanitizeUploadPathSegment(value, fallback = 'unknown') {
    const normalized = String(value || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_');
    return normalized || fallback;
}

function buildUploadRelativePath(req, file) {
    const mobile = sanitizeUploadPathSegment(req.body.mobile, 'anonymous');
    const docType = sanitizeUploadPathSegment(req.body.documentType, 'general');
    const safeOriginalName = sanitizeUploadPathSegment(file.originalname || 'upload.png', 'upload.png');
    const fileName = `${Date.now()}-${safeOriginalName}`;

    if (docType === 'SELFIE_TEMP') {
        return path.posix.join('temp', mobile, fileName);
    }

    return path.posix.join('users', mobile, docType, fileName);
}

if (s3Enabled) {
    const s3Config = {
        region: process.env.AWS_REGION || 'ap-south-1'
    };
    if (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) {
        s3Config.credentials = {
            accessKeyId: process.env.AWS_ACCESS_KEY_ID,
            secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
        };
    }
    s3 = new S3Client(s3Config);
} else {
    if (hasS3Bucket && isVercelRuntime && !hasStaticAwsCreds) {
        console.warn('S3 bucket is set but AWS keys are missing on Vercel. Falling back to ephemeral local storage.');
    } else {
        console.warn('AWS_S3_BUCKET is not set. File uploads will use local storage.');
    }
}

// Configure Multer for S3 uploads
const localStorage = multer.diskStorage({
    destination: async (req, file, cb) => {
        try {
            const relativePath = buildUploadRelativePath(req, file);
            const relativeDir = path.dirname(relativePath);
            const targetDir = path.join(uploadDir, relativeDir);
            await fs.promises.mkdir(targetDir, { recursive: true });
            cb(null, targetDir);
        } catch (error) {
            cb(error);
        }
    },
    filename: (req, file, cb) => {
        const relativePath = buildUploadRelativePath(req, file);
        cb(null, path.basename(relativePath));
    }
});

const uploadStorage = s3Enabled ? multerS3({
    s3: s3,
    bucket: process.env.AWS_S3_BUCKET,
    metadata: function (req, file, cb) {
        cb(null, { fieldName: file.fieldname });
    },
    key: function (req, file, cb) {
        cb(null, buildUploadRelativePath(req, file));
    }
}) : localStorage;

const upload = multer({
    storage: uploadStorage
});

const localUpload = multer({
    storage: localStorage
});


const SMS_TIMEOUT_MS = Number(process.env.SMS_TIMEOUT_MS || 25000);
const SMS_TEMPLATE_ID_SIGNUP = String(process.env.SMS_TEMPLATE_ID_SIGNUP || '').trim();
const SMS_TEMPLATE_ID_LOGIN = String(process.env.SMS_TEMPLATE_ID_LOGIN || '').trim();

function sendHttpRequest(url, options = {}, body = null) {
    const client = url.startsWith('https') ? https : http;
    return new Promise((resolve, reject) => {
        const req = client.request(url, options, (response) => {
            let body = '';
            response.on('data', (chunk) => {
                body += chunk;
            });
            response.on('end', () => {
                resolve({
                    statusCode: response.statusCode || 0,
                    body
                });
            });
        });

        if (body) {
            req.write(body);
        }
        req.end();
        req.setTimeout(SMS_TIMEOUT_MS, () => {
            req.destroy(new Error('SMS provider request timed out'));
        });
        req.on('error', reject);
    });
}

function execFileAsync(command, args, options = {}) {
    return new Promise((resolve, reject) => {
        execFile(command, args, options, (error, stdout, stderr) => {
            if (error) {
                error.stdout = stdout;
                error.stderr = stderr;
                reject(error);
                return;
            }
            resolve({ stdout, stderr });
        });
    });
}

async function createSanctionLetterDocx(html, loanId) {
    const safeLoanId = String(loanId || 'loan').replace(/[^a-zA-Z0-9_-]/g, '_');
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `sanction-${safeLoanId}-`));
    const docxPath = path.join(tempDir, `loan-sanction-letter-${safeLoanId}.docx`);
    const docxBuffer = await HTMLtoDOCX(html, null, {
        table: { row: { cantSplit: true } },
        footer: false,
        pageNumber: false
    });
    await fs.promises.writeFile(docxPath, docxBuffer);

    return { tempDir, docxPath };
}

async function cleanupTemporaryFiles(pathsToRemove = []) {
    await Promise.all(pathsToRemove.map(async (targetPath) => {
        if (!targetPath) return;
        try {
            await fs.promises.rm(targetPath, { recursive: true, force: true });
        } catch (_error) {
            // Cleanup errors should not fail the main request path.
        }
    }));
}

function sendSmsRequest(url) {
    return sendHttpRequest(url, { method: 'GET' });
}

function sendSmsViaCurl(url, method = 'GET', formBody = '') {
    const curlArgs = [
        '-sS',
        '--retry', '2',
        '--retry-delay', '1',
        '--retry-all-errors',
        '--connect-timeout', '8',
        '--max-time', String(Math.ceil(SMS_TIMEOUT_MS / 1000))
    ];

    if (String(method).toUpperCase() === 'POST') {
        curlArgs.push('-X', 'POST', '-H', 'Content-Type: application/x-www-form-urlencoded');
        if (formBody) curlArgs.push('--data', formBody);
    }
    curlArgs.push(url);

    return new Promise((resolve, reject) => {
        execFile('curl', curlArgs, (error, stdout, stderr) => {
            if (error) {
                return reject(new Error(stderr || error.message || 'curl SMS request failed'));
            }

            resolve({
                statusCode: 200,
                body: stdout || ''
            });
        });
    });
}

const buildSmsProviderConfig = () => {
    const method = String(process.env.SMS_PROVIDER_METHOD || 'POST').trim().toUpperCase();
    const apiUrl = String(process.env.SMS_PROVIDER_URL || '').trim();
    const apiId = String(process.env.SMS_API_ID || '').trim();
    const apiPassword = String(process.env.SMS_API_PASSWORD || '').trim();
    const smsType = String(process.env.SMS_TYPE || 'Transactional').trim();
    const smsEncoding = String(process.env.SMS_ENCODING || 'text').trim();
    const sender = String(process.env.SMS_SENDER || process.env.SMS_SENDER_ID || '').trim();
    const templateId = String(process.env.SMS_TEMPLATE_ID || '').trim();
    const countryCode = String(process.env.SMS_COUNTRY_CODE || '91').trim();
    const contentType = String(process.env.SMS_PROVIDER_CONTENT_TYPE || 'application/json').trim();

    return {
        method,
        apiUrl,
        apiId,
        apiPassword,
        smsType,
        smsEncoding,
        sender,
        templateId,
        countryCode,
        contentType,
        isConfigured: Boolean(apiUrl && apiId && apiPassword && sender)
    };
};

const buildSmsPayload = (providerConfig, mobile, message) => {
    const normalizedMobile = String(mobile || '').trim();
    const number = normalizedMobile.startsWith(providerConfig.countryCode)
        ? normalizedMobile
        : `${providerConfig.countryCode}${normalizedMobile}`;

    const payload = {
        api_id: providerConfig.apiId,
        api_password: providerConfig.apiPassword,
        sms_type: providerConfig.smsType,
        sms_encoding: providerConfig.smsEncoding,
        sender: providerConfig.sender,
        number,
        message
    };

    if (providerConfig.templateId) {
        payload.template_id = providerConfig.templateId;
    }

    return payload;
};

const getOtpSmsConfig = (purpose, otp) => {
    const normalizedPurpose = String(purpose || 'login').trim().toLowerCase();

    if (normalizedPurpose === 'signup') {
        return {
            templateId: SMS_TEMPLATE_ID_SIGNUP,
            message: `Dear customer your otp for signup to Finncube is ${otp}`
        };
    }

    return {
        templateId: SMS_TEMPLATE_ID_LOGIN,
        message: `Dear customer your otp for login to Finncube kiosk is ${otp}`
    };
};

const toFormUrlEncoded = (payload) => new URLSearchParams(payload).toString();

const isSmsSuccess = (response = {}) => {
    if (!response || response.statusCode < 200 || response.statusCode >= 300) {
        return false;
    }

    const body = String(response.body || '').toLowerCase();
    if (!body) return true;

    const failureMarkers = ['error', 'failed', 'invalid', 'unauthorized'];
    return !failureMarkers.some((marker) => body.includes(marker));
};

async function dispatchSms(providerConfig, mobile, message, templateIdOverride = '') {
    if (!providerConfig.isConfigured) {
        throw new Error('SMS provider is not fully configured');
    }

    const payload = buildSmsPayload(providerConfig, mobile, message);
    if (templateIdOverride) {
        payload.template_id = templateIdOverride;
    }

    if (providerConfig.method === 'GET') {
        const formBody = toFormUrlEncoded(payload);
        const url = `${providerConfig.apiUrl}?${formBody}`;
        return sendSmsRequest(url);
    }

    const requestBody = providerConfig.contentType === 'application/json'
        ? JSON.stringify(payload)
        : toFormUrlEncoded(payload);

    return sendHttpRequest(providerConfig.apiUrl, {
        method: 'POST',
        headers: {
            'Content-Type': providerConfig.contentType,
            'Content-Length': Buffer.byteLength(requestBody)
        }
    }, requestBody);
}

// Health endpoint already handled above

// 0. Record Lead (Partial Capture)
app.post('/api/record-lead', async (req, res) => {
    const { mobile, pan, kioskId } = req.body;
    if (!mobile) return res.status(400).json({ error: 'Mobile is required' });

    try {
        // Upsert logic: If mobile exists, update PAN, else insert
        const sql = `INSERT INTO leads (mobile_number, pan_number, kiosk_id) 
                     VALUES (?, ?, ?) 
                     ON DUPLICATE KEY UPDATE pan_number = VALUES(pan_number), updated_at = CURRENT_TIMESTAMP`;
        await db.execute(sql, [mobile, pan || null, kioskId || null]);
        res.json({ success: true, message: 'Lead recorded' });
    } catch (err) {
        console.error('Lead recording error:', err.message);
        res.status(500).json({ error: err.message });
    }
});


// 4. Get User Data Route
app.get('/api/user-data', async (req, res) => {
    const { mobile } = req.query;
    if (!mobile) return res.status(400).json({ message: 'Mobile is required' });

    try {
        const results = await db.query(`SELECT * FROM users WHERE mobile_number = ?`, [mobile]);
        if (results.length > 0) {
            const user = results[0];
            const panRows = await db.query(
                `SELECT aadhaar_number, address_json, pan, fullname, dob
                 FROM pan_details 
                 WHERE user_id = ? OR mobile_number = ? 
                 ORDER BY verified_at DESC, id DESC 
                 LIMIT 1`,
                [user.id, mobile]
            );
            const eligibilityRows = await db.query(
                `SELECT cibil_score
                 FROM eligibility_checks
                 WHERE user_id = ?
                 ORDER BY checked_at DESC, id DESC
                 LIMIT 1`,
                [user.id]
            );
            const creditBureauRows = await db.query(
                `SELECT provider_name, inquiry_ref_no, bureau_status, credit_score, applicant_name, report_generated_at, parsed_summary
                 FROM credit_bureau_checks
                 WHERE (user_id = ? OR pan_number = ?)
                   AND (
                       credit_score IS NOT NULL
                       OR bureau_status = 'SUCCESS'
                       OR report_html IS NOT NULL
                       OR decoded_report_type IS NOT NULL
                   )
                 ORDER BY created_at DESC, id DESC
                 LIMIT 1`,
                [user.id, user.pan_number || '']
            );
            const bankVerificationRows = await db.query(
                `SELECT beneficiary_name, ifsc_code, account_last4, request_payload, created_at
                 FROM bank_verification_logs
                 WHERE mobile_number = ? AND verification_status = 'SUCCESS'
                 ORDER BY created_at DESC, id DESC
                 LIMIT 1`,
                [mobile]
            );
            const moneyoneSessionRows = await db.query(
                `SELECT consent_handle, consent_id, session_id, status, last_event_status, updated_at
                 FROM moneyone_sessions
                 WHERE user_id = ? OR mobile_number = ?
                 ORDER BY updated_at DESC, id DESC
                 LIMIT 1`,
                [user.id, mobile]
            );
            const aadhaarVerificationRows = await db.query(
                `SELECT request_id, name, masked_uid, aadhaar_last4, dob, gender, address, district, city, state, pincode, country,
                        photo_url, aadhaar_pdf_url, aadhaar_jpeg_url, x509_subject_name, valid_aadhaar_dsc, updated_at
                 FROM e_aadhaar_verifications
                 WHERE user_id = ? OR mobile_number = ? OR email = ?
                 ORDER BY updated_at DESC, id DESC
                 LIMIT 1`,
                [user.id, mobile, user.email || '']
            );

            let aadhaarLast4 = null;
            let panAddress = null;
            let panFromDetails = null;
            let fullNameFromPanDetails = null;
            let savedBankSuggestion = null;
            const latestCamsProfile = await getLatestCamsSalaryProfile({
                mobileNumber: mobile,
                panNumber: user.pan_number || ''
            });
            if (panRows.length > 0) {
                const aadhaarNumber = String(panRows[0].aadhaar_number || '').replace(/\D/g, '');
                aadhaarLast4 = aadhaarNumber.length >= 4 ? aadhaarNumber.slice(-4) : null;
                panFromDetails = String(panRows[0].pan || '').trim().toUpperCase() || null;
                fullNameFromPanDetails = String(panRows[0].fullname || '').trim() || null;

                let addressObj = {};
                try {
                    if (panRows[0].address_json) {
                        addressObj = typeof panRows[0].address_json === 'string'
                            ? JSON.parse(panRows[0].address_json)
                            : panRows[0].address_json;
                    }
                } catch (_e) {
                    addressObj = {};
                }
                const addressParts = [
                    addressObj.building_name,
                    addressObj.locality,
                    addressObj.street_name,
                    addressObj.city,
                    addressObj.state,
                    addressObj.pincode,
                    addressObj.country
                ].map((x) => String(x || '').trim()).filter(Boolean);
                panAddress = addressParts.length ? addressParts.join(', ') : null;
            }
            if (bankVerificationRows.length > 0) {
                let requestPayload = {};
                try {
                    requestPayload = typeof bankVerificationRows[0].request_payload === 'string'
                        ? JSON.parse(bankVerificationRows[0].request_payload)
                        : (bankVerificationRows[0].request_payload || {});
                } catch (_error) {
                    requestPayload = {};
                }

                const beneficiaryAccount = String(requestPayload?.beneficiaryAccount || '').replace(/\D/g, '');
                const beneficiaryIFSC = String(bankVerificationRows[0].ifsc_code || requestPayload?.beneficiaryIFSC || '').trim().toUpperCase();
                if (beneficiaryAccount && beneficiaryIFSC) {
                    savedBankSuggestion = {
                        accountNumber: beneficiaryAccount,
                        accountLast4: beneficiaryAccount.slice(-4),
                        ifscCode: beneficiaryIFSC,
                        beneficiaryName: String(bankVerificationRows[0].beneficiary_name || '').trim() || null,
                        verifiedAt: bankVerificationRows[0].created_at || null
                    };
                }
            }
            const latestCamsPushDataRecord = await getLatestCamsPushDataRecord({
                mobileNumber: user.mobile_number,
                panNumber: user.pan_number
            });
            const resolvedAadhaarLast4 = aadhaarLast4 || latestCamsProfile?.aadhaar_last4 || null;
            const latestMoneyoneSession = moneyoneSessionRows[0] || null;
            const aaStatus = getSimpleAaStatus({
                camsProfile: latestCamsProfile,
                pushDataRecord: latestCamsPushDataRecord,
                session: latestMoneyoneSession
            });

            res.json({
                success: true,
                user: {
                    ...user,
                    full_name: fullNameFromPanDetails || user.full_name,
                    pan_number: panFromDetails || user.pan_number,
                    dob: panRows[0]?.dob || null,
                    aadhaar_last4: resolvedAadhaarLast4,
                    pan_address: panAddress,
                    cibil_score: eligibilityRows[0]?.cibil_score ?? null,
                    credit_report: creditBureauRows[0] || null,
                    aadhaar_verification: aadhaarVerificationRows[0] ? mapEAadhaarRowToResponse(aadhaarVerificationRows[0]) : null,
                    saved_bank_suggestion: savedBankSuggestion,
                    aa_status: {
                        status: aaStatus,
                        sourceDb: GENERAL_WEBHOOK_DB_NAME,
                        updatedAt: latestCamsProfile?.created_at || latestCamsPushDataRecord?.created_at || latestMoneyoneSession?.updated_at || null
                    },
                    cams_profile: latestCamsProfile ? {
                        mobileNumber: latestCamsProfile.mobile_number || null,
                        panNumber: latestCamsProfile.pan_number || null,
                        aadhaarLast4: latestCamsProfile.aadhaar_last4 || null,
                        fullName: latestCamsProfile.full_name || null,
                        bankName: latestCamsProfile.bank_name || null,
                        accountType: latestCamsProfile.account_type || null,
                        accountNumberMasked: latestCamsProfile.account_number_masked || null,
                        accountLast4: latestCamsProfile.account_last4 || null,
                        ifscCode: latestCamsProfile.ifsc_code || null,
                        salaryAmount: latestCamsProfile.salary_amount == null ? null : Number(latestCamsProfile.salary_amount),
                        latestSalaryAmount: latestCamsProfile.latest_salary_amount == null ? null : Number(latestCamsProfile.latest_salary_amount),
                        latestSalaryDate: latestCamsProfile.latest_salary_date || null,
                        latestSalaryNarration: latestCamsProfile.latest_salary_narration || null,
                        salaryCreditCount: Number(latestCamsProfile.salary_credit_count || 0),
                        createdAt: latestCamsProfile.created_at || null,
                        isFresh: isWithinLast24Hours(latestCamsProfile.created_at)
                    } : null
                }
            });
        } else {
            res.status(404).json({ success: false, message: 'User not found' });
        }
    } catch (error) {
        res.status(500).json({ success: false, error: 'Database error', details: error.message });
    }
});

app.get('/api/repayments', async (req, res) => {
    const userId = req.query?.userId ? Number(req.query.userId) : null;
    const mobile = String(req.query?.mobile || '').trim();

    if (!Number.isFinite(userId) && !mobile) {
        return res.status(400).json({ success: false, message: 'userId or mobile is required' });
    }

    try {
        const conditions = [];
        const params = [];
        if (Number.isFinite(userId)) {
            conditions.push('user_id = ?');
            params.push(userId);
        }
        if (mobile) {
            conditions.push('mobile_number = ?');
            params.push(mobile);
        }

        const loans = await db.query(
            `SELECT loan_id, user_id, mobile_number, email, customer_name, sanctioned_amount, total_repayment_amount,
                    repayment_date, stage, created_at
             FROM loan_journeys
             WHERE ${conditions.join(' OR ')}
             ORDER BY created_at DESC, id DESC`,
            params
        );

        const loanIds = loans.map((loan) => String(loan.loan_id || '').trim()).filter(Boolean);
        let payments = [];
        if (loanIds.length) {
            const placeholders = loanIds.map(() => '?').join(', ');
            payments = await db.query(
                `SELECT loan_id,
                        SUM(CASE WHEN status = 'SUCCESS' THEN amount ELSE 0 END) AS total_paid,
                        MAX(updated_at) AS latest_update
                 FROM payment_transactions
                 WHERE loan_id IN (${placeholders})
                 GROUP BY loan_id`,
                loanIds
            ).catch(() => []);
        }

        const paymentMap = new Map(
            (Array.isArray(payments) ? payments : []).map((row) => [
                String(row.loan_id || ''),
                {
                    totalPaid: Number(row.total_paid || 0)
                }
            ])
        );

        const rows = loans.map((loan) => {
            const paymentSummary = paymentMap.get(String(loan.loan_id || '')) || { totalPaid: 0, status: null };
            const totalRepaymentAmount = Number(loan.total_repayment_amount || loan.sanctioned_amount || 0);
            const dueAmount = Math.max(0, totalRepaymentAmount - Number(paymentSummary.totalPaid || 0));
            return {
                loanId: loan.loan_id,
                userId: loan.user_id,
                mobile: loan.mobile_number,
                email: loan.email,
                customerName: loan.customer_name,
                sanctionedAmount: Number(loan.sanctioned_amount || 0),
                totalRepaymentAmount,
                dueAmount,
                repaymentDate: loan.repayment_date || null,
                stage: loan.stage || null,
                createdAt: loan.created_at || null,
                paymentStatus: dueAmount <= 0 ? 'PAID' : 'PENDING'
            };
        });

        return res.json({ success: true, loans: rows });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Failed to fetch repayment data', error: error.message });
    }
});

app.post('/api/create-payment', async (req, res) => {
    const loanId = String(req.body?.loanId || '').trim();
    const userId = req.body?.userId ? Number(req.body.userId) : null;
    const mobile = String(req.body?.mobile || '').trim();

    if (!loanId) {
        return res.status(400).json({ success: false, message: 'loanId is required' });
    }
    if (!PAYU_KEY || !PAYU_SALT) {
        return res.status(500).json({ success: false, message: 'PayU is not configured' });
    }

    try {
        const conditions = ['loan_id = ?'];
        const params = [loanId];
        if (Number.isFinite(userId)) {
            conditions.push('user_id = ?');
            params.push(userId);
        } else if (mobile) {
            conditions.push('mobile_number = ?');
            params.push(mobile);
        }

        const loans = await db.query(
            `SELECT loan_id, user_id, mobile_number, email, customer_name, total_repayment_amount, sanctioned_amount
             FROM loan_journeys
             WHERE ${conditions.join(' AND ')}
             LIMIT 1`,
            params
        );

        if (!loans.length) {
            return res.status(404).json({ success: false, message: 'Loan not found for payment' });
        }

        const loan = loans[0];
        const amount = formatPayuAmount(loan.total_repayment_amount || loan.sanctioned_amount || 0);
        const txnid = `PAY${Date.now()}${Math.floor(Math.random() * 1000)}`;
        const paramsForPayu = {
            key: PAYU_KEY,
            txnid,
            amount,
            productinfo: `Loan Repayment ${loan.loan_id}`,
            firstname: String(loan.customer_name || 'Customer').trim(),
            email: String(loan.email || 'support@example.com').trim(),
            phone: String(loan.mobile_number || '').trim(),
            surl: `${PAYU_CALLBACK_BASE_URL}/api/payment/success`,
            furl: `${PAYU_CALLBACK_BASE_URL}/api/payment/failure`,
            udf1: loan.loan_id,
            udf2: String(loan.user_id || ''),
            udf3: String(loan.mobile_number || ''),
            udf4: '',
            udf5: ''
        };

        const hash = buildPayuHash(paramsForPayu);

        await upsertPaymentTransaction({
            loanId: loan.loan_id,
            userId: loan.user_id,
            mobileNumber: loan.mobile_number,
            email: loan.email,
            txnid,
            amount,
            status: 'PENDING',
            requestPayload: paramsForPayu,
            responsePayload: { action: PAYU_PAYMENT_URL, hash }
        });

        return res.json({
            success: true,
            action: PAYU_PAYMENT_URL,
            ...paramsForPayu,
            hash
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Failed to create payment request', error: error.message });
    }
});

app.post('/api/payment/success', async (req, res) => {
    const payload = req.body && typeof req.body === 'object' ? req.body : {};
    const loanId = String(payload.udf1 || '').trim();
    const txnid = String(payload.txnid || '').trim();
    const status = String(payload.status || '').trim().toUpperCase() || 'SUCCESS';

    try {
        const isValid = verifyPayuResponseHash(payload);
        await upsertPaymentTransaction({
            loanId,
            userId: payload.udf2 ? Number(payload.udf2) : null,
            mobileNumber: String(payload.udf3 || '').trim() || null,
            email: String(payload.email || '').trim() || null,
            txnid,
            amount: payload.amount || 0,
            status: isValid ? status : 'HASH_MISMATCH',
            providerReferenceId: String(payload.mihpayid || '').trim() || null,
            responsePayload: payload,
            errorMessage: isValid ? null : 'Hash mismatch'
        });

        const target = new URL(PAYU_SUCCESS_REDIRECT_URL);
        target.searchParams.set('txnid', txnid);
        target.searchParams.set('loanId', loanId);
        target.searchParams.set('status', isValid ? status : 'HASH_MISMATCH');
        return res.redirect(target.toString());
    } catch (error) {
        const target = new URL(PAYU_FAILURE_REDIRECT_URL);
        target.searchParams.set('txnid', txnid);
        target.searchParams.set('loanId', loanId);
        target.searchParams.set('reason', error.message || 'Payment handling failed');
        return res.redirect(target.toString());
    }
});

app.post('/api/payment/failure', async (req, res) => {
    const payload = req.body && typeof req.body === 'object' ? req.body : {};
    const loanId = String(payload.udf1 || '').trim();
    const txnid = String(payload.txnid || '').trim();
    const reason = String(payload.error_Message || payload.error || payload.unmappedstatus || 'Payment failed').trim();

    await upsertPaymentTransaction({
        loanId,
        userId: payload.udf2 ? Number(payload.udf2) : null,
        mobileNumber: String(payload.udf3 || '').trim() || null,
        email: String(payload.email || '').trim() || null,
        txnid,
        amount: payload.amount || 0,
        status: 'FAILED',
        providerReferenceId: String(payload.mihpayid || '').trim() || null,
        responsePayload: payload,
        errorMessage: reason
    });

    const target = new URL(PAYU_FAILURE_REDIRECT_URL);
    target.searchParams.set('txnid', txnid);
    target.searchParams.set('loanId', loanId);
    target.searchParams.set('reason', reason);
    return res.redirect(target.toString());
});

app.get('/api/credit-bureau-report/:id', async (req, res) => {
    const checkId = Number(req.params.id);
    if (!Number.isFinite(checkId) || checkId <= 0) {
        return res.status(400).json({ success: false, message: 'Valid credit bureau check id is required' });
    }

    try {
        const htmlRows = await db.query(
            `SELECT report_content
             FROM credit_bureau_reports
             WHERE credit_bureau_check_id = ?
               AND report_type = 'html'
             ORDER BY id DESC
             LIMIT 1`,
            [checkId]
        );

        if (htmlRows.length && htmlRows[0].report_content) {
            const rows = await db.query(
                `SELECT id, inquiry_ref_no
                 FROM credit_bureau_checks
                 WHERE id = ?
                 LIMIT 1`,
                [checkId]
            );
            if (!rows.length) {
                return res.status(404).json({ success: false, message: 'Credit bureau report not found' });
            }
            const row = rows[0];
            const download = String(req.query.download || '').trim() === '1';
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="crif-report-${row.inquiry_ref_no || row.id}.html"`);
            return res.send(htmlRows[0].report_content);
        }

        const rows = await db.query(
            `SELECT id, pan_number, inquiry_ref_no, decoded_report_type, decoded_report_content
             FROM credit_bureau_checks
             WHERE id = ?
             LIMIT 1`,
            [checkId]
        );
        if (!rows.length) {
            return res.status(404).json({ success: false, message: 'Credit bureau report not found' });
        }

        const row = rows[0];
        const download = String(req.query.download || '').trim() === '1';

        if (row.decoded_report_type === 'pdf' && row.decoded_report_content) {
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="crif-report-${row.inquiry_ref_no || row.id}.pdf"`);
            return res.send(row.decoded_report_content);
        }

        return res.status(404).json({ success: false, message: 'Decoded report content not available for this bureau check' });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Unable to load credit bureau report', error: error.message });
    }
});

// 1. Signup Route
app.post('/api/signup', async (req, res) => {
    const { name, mobile, email, panNumber, kioskId, location } = req.body;
    try {
        const resolvedKioskId = await resolveKioskId(kioskId);
        const sql = `INSERT INTO users (full_name, mobile_number, email, pan_number, registered_at_kiosk_id, registration_location) VALUES (?, ?, ?, ?, ?, ?)`;
        const result = await db.execute(sql, [name, mobile, email, panNumber, resolvedKioskId, location]);
        res.status(201).json({ message: 'User registered successfully', userId: result.insertId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 2. Send OTP Route
app.post('/api/send-otp', async (req, res) => {
    const { mobile, purpose } = req.body;
    const ip = getClientIp(req) || 'unknown';
    logOtpEvent('sms', 'triggered', { mobile, ip, purpose });
    if (!mobile || mobile.length !== 10) {
        logOtpEvent('sms', 'rejected', { mobile, ip, purpose, reason: 'invalid_mobile' });
        return res.status(400).json({ message: 'Invalid mobile number' });
    }

    const sendOtpRateKey = `send-otp:${ip}:${mobile}`;
    const sendOtpRate = hitRateLimit(
        sendOtpRateKey,
        getConfiguredRateLimitNumber('smsOtpRequestMax'),
        getConfiguredRateLimitNumber('smsOtpRequestWindowMs')
    );
    if (sendOtpRate.blocked) {
        logOtpEvent('sms', 'rate_limited', { mobile, ip, purpose, reason: `retry_${sendOtpRate.retryAfterSec}s` });
        return res.status(429).json({ success: false, message: `Too many OTP requests. Retry in ${sendOtpRate.retryAfterSec}s.` });
    }

    const otp = Math.floor(1000 + Math.random() * 9000).toString();

    try {
        // Invalidate any previous active OTPs for this mobile before issuing a new one.
        await db.execute(
            `UPDATE otps
             SET is_used = TRUE, expires_at = NOW()
             WHERE mobile_number = ? AND is_used = FALSE AND expires_at > NOW()`,
            [mobile]
        );

        // Store OTP with short kiosk expiry to keep the journey within a few minutes.
        const otpExpiryMinutes = getConfiguredRateLimitNumber('otpExpiryMinutes');
        const sqlInsert = `INSERT INTO otps (mobile_number, otp_code, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ${otpExpiryMinutes} MINUTE))`;
        await db.execute(sqlInsert, [mobile, otp]);

        const smsConfig = buildSmsProviderConfig();
        const otpSmsConfig = getOtpSmsConfig(purpose, otp);
        const response = await dispatchSms(smsConfig, mobile, otpSmsConfig.message, otpSmsConfig.templateId);

        if (isSmsSuccess(response)) {
            logOtpEvent('sms', 'sent', { mobile, ip, purpose });
            return res.json({ success: true, message: 'OTP sent successfully' });
        }

        throw new Error(`SMS Request Failed: ${response.body || `HTTP ${response.statusCode}`}`);
    } catch (error) {
        console.error('OTP Send Error:', error.message);
        logOtpEvent('sms', 'failed', { mobile, ip, purpose, reason: 'provider_error' });
        if (ALLOW_MOCK_OTP) {
            return res.status(503).json({ success: false, message: 'SMS service unavailable. Please retry shortly.' });
        }
        res.status(500).json({ success: false, message: 'Failed to send OTP', error: error.message });
    }
});

app.post('/api/trouble-login', async (req, res) => {
    const email = String(req.body?.email || '').trim();
    const contactNo = String(req.body?.contactNo || '').trim();
    const panNumber = normalizePan(req.body?.panNumber || '');
    const issueDescription = String(req.body?.issueDescription || '').trim();
    const kioskId = String(req.body?.kioskId || process.env.REACT_APP_KIOSK_ID || '').trim() || null;

    if (!EMAIL_REGEX.test(email)) {
        return res.status(400).json({ success: false, message: 'Please provide a valid email address.' });
    }
    if (!/^[6-9]\d{9}$/.test(contactNo)) {
        return res.status(400).json({ success: false, message: 'Please provide a valid mobile number.' });
    }
    if (!PAN_REGEX.test(panNumber)) {
        return res.status(400).json({ success: false, message: 'Please enter a valid PAN number.' });
    }
    if (!issueDescription) {
        return res.status(400).json({ success: false, message: 'Please describe the issue.' });
    }

    try {
        await db.execute(
            `INSERT INTO trouble_login_requests
             (contact_number, email, pan_number, issue_description, kiosk_id)
             VALUES (?, ?, ?, ?, ?)`,
            [contactNo, email, panNumber, issueDescription, kioskId]
        );

        return res.json({
            success: true,
            message: 'Your complaint has been registered. Our team will contact you soon.'
        });
    } catch (error) {
        console.error('Trouble login request save failed:', error.message);
        return res.status(500).json({ success: false, message: 'Unable to register complaint right now.' });
    }
});

app.post('/api/send-email-otp', async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const ip = getClientIp(req) || 'unknown';
    logOtpEvent('email', 'triggered', { email, ip });
    if (!EMAIL_REGEX.test(email)) {
        logOtpEvent('email', 'rejected', { email, ip, reason: 'invalid_email' });
        return res.status(400).json({ success: false, message: 'Invalid email address' });
    }

    const sendEmailOtpRateKey = `send-email-otp:${ip}:${email}`;
    const sendEmailOtpRate = hitRateLimit(
        sendEmailOtpRateKey,
        getConfiguredRateLimitNumber('emailOtpRequestMax'),
        getConfiguredRateLimitNumber('emailOtpRequestWindowMs')
    );
    if (sendEmailOtpRate.blocked) {
        logOtpEvent('email', 'rate_limited', { email, ip, reason: `retry_${sendEmailOtpRate.retryAfterSec}s` });
        return res.status(429).json({ success: false, message: `Too many email OTP requests. Retry in ${sendEmailOtpRate.retryAfterSec}s.` });
    }

    const otp = String(Math.floor(1000 + Math.random() * 9000));
    try {
        await db.execute(
            `INSERT INTO email_otps (email, otp_code, expires_at)
             VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ${getConfiguredRateLimitNumber('otpExpiryMinutes')} MINUTE))`,
            [email, otp]
        );
        await sendEmailOtp(email, otp);
        logOtpEvent('email', 'sent', { email, ip });
        return res.json({ success: true, message: 'Email OTP sent successfully' });
    } catch (error) {
        console.error('Email OTP Send Error:', error.message);
        logOtpEvent('email', 'failed', { email, ip, reason: 'provider_error' });
        if (ALLOW_MOCK_OTP) {
            return res.status(503).json({ success: false, message: 'Email service unavailable. Please retry shortly.' });
        }
        return res.status(500).json({ success: false, message: 'Failed to send email OTP', error: error.message });
    }
});

app.post('/api/verify-email-otp', async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const otp = String(req.body?.otp || '').trim();
    if (!EMAIL_REGEX.test(email) || !otp) {
        return res.status(400).json({ success: false, message: 'Email and OTP are required' });
    }
    const ip = getClientIp(req) || 'unknown';
    const verifyEmailRateKey = `verify-email-rate:${ip}:${email}`;
    const verifyEmailRate = hitRateLimit(
        verifyEmailRateKey,
        getConfiguredRateLimitNumber('emailOtpVerifyMax'),
        getConfiguredRateLimitNumber('emailOtpVerifyWindowMs')
    );
    if (verifyEmailRate.blocked) {
        return res.status(429).json({ success: false, message: `Too many verification attempts. Retry in ${verifyEmailRate.retryAfterSec}s.` });
    }
    const verifyEmailLockKey = `verify-email-lock:${ip}:${email}`;
    const verifyEmailLock = getLockState(verifyEmailLockKey);
    if (verifyEmailLock.locked) {
        return res.status(429).json({ success: false, message: `Email OTP temporarily locked. Retry in ${verifyEmailLock.retryAfterSec}s.` });
    }
    try {
        const rows = await db.query(
            `SELECT id FROM email_otps
             WHERE email = ? AND otp_code = ? AND is_used = FALSE AND expires_at > NOW()
             ORDER BY created_at DESC LIMIT 1`,
            [email, otp]
        );
        if (!rows.length) {
            noteAuthFailure(
                verifyEmailLockKey,
                getConfiguredRateLimitNumber('authLockMaxFailures'),
                getConfiguredRateLimitNumber('authLockWindowMs')
            );
            const lock = getLockState(verifyEmailLockKey);
            if (lock.locked) {
                return res.status(429).json({ success: false, message: `Email OTP temporarily locked. Retry in ${lock.retryAfterSec}s.` });
            }
            return res.status(401).json({ success: false, message: 'Invalid or expired email OTP' });
        }
        await db.execute('UPDATE email_otps SET is_used = TRUE WHERE id = ?', [rows[0].id]);
        clearAuthFailures(verifyEmailLockKey);
        return res.json({ success: true, message: 'Email verified successfully' });
    } catch (error) {
        console.error('Email OTP Verify Error:', error.message);
        return res.status(500).json({ success: false, message: 'Email verification failed', error: error.message });
    }
});

app.post('/api/digilocker/eaadhaar', async (req, res) => {
    const requestId = String(req.body?.requestId || '').trim();
    const userId = req.body?.userId ? Number(req.body.userId) : null;
    const mobile = String(req.body?.mobile || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();

    if (!requestId) {
        return res.status(400).json({ success: false, message: 'Digilocker requestId is required' });
    }

    try {
        const payload = await fetchEAadhaarFromSignzy(requestId);
        const parsed = parseEAadhaarResult(payload?.result || {});

        await upsertEAadhaarVerification({
            requestId,
            userId,
            mobile,
            email,
            parsed,
            payload
        });

        return res.json({
            success: true,
            message: 'e-Aadhaar fetched successfully',
            aadhaar: {
                requestId,
                name: parsed.name,
                maskedUid: parsed.maskedUid,
                aadhaarLast4: parsed.aadhaarLast4,
                dob: parsed.dob,
                gender: parsed.gender,
                address: parsed.address,
                district: parsed.district,
                city: parsed.city,
                state: parsed.state,
                pincode: parsed.pincode,
                country: parsed.country,
                photoUrl: parsed.photoUrl,
                aadhaarPdfUrl: parsed.aadhaarPdfUrl,
                aadhaarJpegUrl: parsed.aadhaarJpegUrl,
                x509SubjectName: parsed.x509SubjectName,
                validAadhaarDsc: parsed.validAadhaarDsc
            }
        });
    } catch (error) {
        console.error('Signzy e-Aadhaar Fetch Error:', error.message);
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message || 'Failed to fetch e-Aadhaar',
            error: error.payload || null
        });
    }
});

app.post('/api/digilocker/status', async (req, res) => {
    const requestId = String(req.body?.requestId || '').trim();
    const userId = req.body?.userId ? Number(req.body.userId) : null;
    const mobile = String(req.body?.mobile || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();

    try {
        let sessionRow = null;

        if (requestId) {
            const rows = await db.query(
                `SELECT request_id, user_id, mobile_number, email, name, masked_uid, aadhaar_last4, dob, gender, address, district, city, state, pincode, country,
                        photo_url, aadhaar_pdf_url, aadhaar_jpeg_url, x509_subject_name, valid_aadhaar_dsc, created_at, updated_at
                 FROM e_aadhaar_verifications
                 WHERE request_id = ?
                 LIMIT 1`,
                [requestId]
            );
            sessionRow = rows[0] || null;
        } else {
            sessionRow = await findLatestDigilockerSession({ userId, mobile, email });
        }

        if (!sessionRow?.request_id) {
            return res.status(404).json({ success: false, message: 'No Digilocker session found for this user' });
        }

        if (sessionRow.aadhaar_last4) {
            return res.json({
                success: true,
                authorized: true,
                pending: false,
                aadhaar: mapEAadhaarRowToResponse(sessionRow)
            });
        }

        try {
            const payload = await fetchEAadhaarFromSignzy(sessionRow.request_id);
            const parsed = parseEAadhaarResult(payload?.result || {});

            if (parsed.aadhaarLast4) {
                await upsertEAadhaarVerification({
                    requestId: sessionRow.request_id,
                    userId: Number.isFinite(userId) ? userId : sessionRow.user_id,
                    mobile: mobile || sessionRow.mobile_number || '',
                    email: email || sessionRow.email || '',
                    parsed,
                    payload
                });

                return res.json({
                    success: true,
                    authorized: true,
                    pending: false,
                    aadhaar: {
                        requestId: sessionRow.request_id,
                        ...parsed
                    }
                });
            }
        } catch (error) {
            if (isDigilockerAuthorizationPendingError(error)) {
                return res.json({
                    success: true,
                    authorized: false,
                    pending: true,
                    requestId: sessionRow.request_id,
                    message: 'Awaiting Digilocker authorization on the customer device.'
                });
            }

            return res.status(error.statusCode || 502).json({
                success: false,
                message: error.message || 'Unable to resolve Digilocker authorization status',
                error: error.payload || null
            });
        }

        return res.json({
            success: true,
            authorized: false,
            pending: true,
            requestId: sessionRow.request_id,
            message: 'Digilocker authorization is still pending.'
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: 'Unable to check Digilocker status',
            error: error.message
        });
    }
});

app.post('/api/digilocker/create-url', async (req, res) => {
    const userId = req.body?.userId ? Number(req.body.userId) : null;
    const mobile = String(req.body?.mobile || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const sendSms = String(req.body?.sendSms || 'false').trim().toLowerCase() === 'true';
    const internalId = String(
        req.body?.internalId ||
        [userId || null, mobile || null, email || null].filter(Boolean).join(':')
    ).trim() || undefined;

    try {
        const payload = await createDigilockerUrlViaSignzy({ internalId });
        const result = payload?.result || {};
        const url = String(result.url || '').trim() || null;
        const requestId = String(result.requestId || '').trim() || null;

        if (requestId) {
            await saveDigilockerSession({ requestId, userId, mobile, email, payload });
        }

        let sms = { attempted: false, sent: false, message: '' };
        if (sendSms && mobile && url) {
            sms.attempted = true;
            try {
                const smsConfig = buildSmsProviderConfig();
                const smsResponse = await dispatchSms(smsConfig, mobile, buildDigilockerSmsMessage(url));
                sms.sent = isSmsSuccess(smsResponse);
                sms.message = sms.sent ? 'Digilocker link sent to mobile number' : 'SMS provider did not confirm delivery';
            } catch (error) {
                sms.message = error.message || 'Failed to send Digilocker SMS';
            }
        }

        return res.json({
            success: true,
            message: 'Digilocker URL created successfully',
            digilocker: {
                url,
                requestId
            },
            sms
        });
    } catch (error) {
        console.error('Signzy Digilocker Create URL Error:', error.message);
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message || 'Failed to create Digilocker URL',
            error: error.payload || null
        });
    }
});

app.get('/api/moneyone/account-aggregators', async (_req, res) => {
    try {
        if (isFinduitProviderActive()) {
            return res.json({
                success: true,
                message: 'Account aggregators fetched successfully',
                data: {
                    provider: 'finduit',
                    items: [
                        { id: 'onemoney', name: 'OneMoney' },
                        { id: 'CAMSAA', name: 'CAMSAA' }
                    ]
                }
            });
        }

        const payload = await callMoneyoneApi({
            endpointPath: MONEYONE_ACCOUNT_AGGREGATOR_LIST_PATH,
            method: 'POST'
        });
        return res.json({ success: true, message: 'Account aggregators fetched successfully', data: payload });
    } catch (error) {
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message || 'Failed to fetch account aggregators',
            error: error.payload || null
        });
    }
});

app.get('/api/moneyone/fips', async (_req, res) => {
    try {
        if (isFinduitProviderActive()) {
            const items = String(FINDUIT_FIP_ID || '')
                .split(',')
                .map((item) => item.trim())
                .filter(Boolean);

            return res.json({
                success: true,
                message: 'FIP list fetched successfully',
                data: {
                    provider: 'finduit',
                    items
                }
            });
        }

        const payload = await callMoneyoneApi({
            endpointPath: MONEYONE_FIP_LIST_PATH,
            method: 'GET'
        });
        return res.json({ success: true, message: 'FIP list fetched successfully', data: payload });
    } catch (error) {
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message || 'Failed to fetch FIP list',
            error: error.payload || null
        });
    }
});

app.post('/api/moneyone/check-profile', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    try {
        if (isFinduitProviderActive()) {
            const token = await authenticateFinduit();
            return res.json({
                success: true,
                message: 'Finduit provider is configured successfully',
                data: {
                    provider: 'finduit',
                    authenticated: Boolean(token),
                    fiuID: FINDUIT_FIU_ID || null
                }
            });
        }

        const payload = await callMoneyoneApi({
            endpointPath: MONEYONE_CHECK_PROFILE_PATH,
            method: 'POST',
            body
        });
        return res.json({ success: true, message: 'Profile status fetched successfully', data: payload });
    } catch (error) {
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message || 'Failed to check profile',
            error: error.payload || null
        });
    }
});

app.post('/api/moneyone/consent', async (req, res) => {
    const userId = req.body?.userId ? Number(req.body.userId) : null;
    const loanId = String(req.body?.loanId || '').trim() || null;
    const mobile = String(req.body?.mobile || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const requestPayload = req.body && typeof req.body === 'object' ? { ...req.body } : {};
    const providerPayload = { ...requestPayload };

    delete providerPayload.userId;
    delete providerPayload.loanId;
    delete providerPayload.mobile;
    delete providerPayload.email;

    if (!isFinduitProviderActive() && !String(providerPayload.productID || providerPayload.productId || '').trim()) {
        providerPayload.productID = MONEYONE_PRODUCT_ID;
    }

    if (!isFinduitProviderActive() && !String(providerPayload.productID || '').trim()) {
        return res.status(400).json({
            success: false,
            message: 'Moneyone product ID is not configured'
        });
    }

    console.log('[MONEYONE_CONSENT_CLICK]', {
        userId,
        loanId,
        mobile: maskMobile(mobile),
        email: maskEmail(email),
        consentPath: isFinduitProviderActive() ? FINDUIT_REDIRECT_AA_PATH : MONEYONE_CONSENT_REQUEST_PATH,
        baseUrl: isFinduitProviderActive() ? FINDUIT_BASE_URL : MONEYONE_BASE_URL,
        requestPayload: {
            ...requestPayload,
            mobile: requestPayload.mobile ? maskMobile(requestPayload.mobile) : null,
            email: requestPayload.email ? maskEmail(requestPayload.email) : null
        },
        providerPayload
    });

    try {
        let payload;
        let redirectUrl = null;
        let normalized;

        if (isFinduitProviderActive()) {
            const requestedFetchType = String(
                providerPayload.fetchType ||
                providerPayload.Fetchtype ||
                FINDUIT_CONSENT_DEFAULT_FETCH_TYPE
            ).trim().toUpperCase() || 'PERIODIC';
            const requestedMonths = Math.max(
                1,
                Number(
                    providerPayload.months ||
                    providerPayload.consentMonths ||
                    providerPayload.lookbackMonths ||
                    FINDUIT_CONSENT_DEFAULT_MONTHS
                ) || FINDUIT_CONSENT_DEFAULT_MONTHS
            );
            const defaultConsentWindow = buildDefaultFinduitConsentWindow(requestedMonths);
            const consentStartDate = String(
                providerPayload.consentStartDate ||
                providerPayload.fromDate ||
                defaultConsentWindow.consentStartDate ||
                ''
            ).trim() || null;
            const consentEndDate = String(
                providerPayload.consentEndDate ||
                providerPayload.toDate ||
                defaultConsentWindow.consentEndDate ||
                ''
            ).trim() || null;
            const requestedFrequencyUnit = String(
                providerPayload.frequencyUnit ||
                providerPayload.FrequencyUnit ||
                FINDUIT_CONSENT_DEFAULT_FREQUENCY_UNIT
            ).trim().toUpperCase() || 'MONTH';
            const requestedFrequencyValue = Math.max(
                1,
                Number(
                    providerPayload.frequencyValue ||
                    providerPayload.FrequencyValue ||
                    FINDUIT_CONSENT_DEFAULT_FREQUENCY_VALUE
                ) || FINDUIT_CONSENT_DEFAULT_FREQUENCY_VALUE
            );
            const reusableSession = await findMoneyoneSessionForWebhook({
                consentId: String(providerPayload.consentId || '').trim() || null,
                consentHandle: String(providerPayload.consentHandle || '').trim() || null,
                sessionId: String(providerPayload.sessionId || '').trim() || null,
                mobileNumber: mobile || String(providerPayload.partyIdentifierValue || '').trim() || null
            });

            if (
                shouldReuseFinduitSession(reusableSession) &&
                String(reusableSession.consent_handle || reusableSession.session_id || '').trim()
            ) {
                return res.json({
                    success: true,
                    message: 'Reusing existing salary account consent session',
                    consent: {
                        consentHandle: String(reusableSession.consent_handle || reusableSession.session_id || '').trim() || null,
                        consentId: String(reusableSession.consent_id || '').trim() || null,
                        redirectUrl: String(reusableSession.redirect_url || '').trim() || null,
                        status: String(reusableSession.last_event_status || reusableSession.status || 'PENDING').trim() || 'PENDING'
                    },
                    data: reusableSession.response_payload ? parseJsonObject(reusableSession.response_payload) : null,
                    reused: true
                });
            }

            const aaMobile = String(providerPayload.partyIdentifierValue || mobile || '').trim();
            const aaHandleId = String(providerPayload.vua || '').trim();
            const generatedSessionId = crypto.randomUUID();
            const clientTransactionId = crypto.randomUUID();
            const requestedRedirectUrl = String(providerPayload.redirectUrl || '').trim() || null;
            const callbackRedirectUrl = buildCamsConsentCallbackUrl(req, requestedRedirectUrl);
            const token = await authenticateFinduit();

            const finduitPayload = {
                clienttrnxid: clientTransactionId,
                fiuID: FINDUIT_FIU_ID,
                userId: FINDUIT_USER_ID,
                aaCustomerHandleId: aaHandleId,
                aaCustomerMobile: aaMobile,
                sessionId: generatedSessionId,
                useCaseid: FINDUIT_USE_CASE_ID,
                fetchType: requestedFetchType,
                Fetchtype: requestedFetchType,
                consentStartDate,
                consentEndDate,
                fromDate: consentStartDate,
                toDate: consentEndDate,
                months: requestedMonths,
                frequencyUnit: requestedFrequencyUnit,
                frequencyValue: requestedFrequencyValue,
                Frequency: `${requestedFrequencyValue} times a ${requestedFrequencyUnit}`,
                redirectUrl: callbackRedirectUrl,
                redirectURL: callbackRedirectUrl,
                redirectionUrl: callbackRedirectUrl,
                redirect_url: callbackRedirectUrl,
                callbackUrl: callbackRedirectUrl,
                callbackURL: callbackRedirectUrl,
                fipid: Array.isArray(providerPayload.fipID)
                    ? providerPayload.fipID.join(',')
                    : String(providerPayload.fipid || FINDUIT_FIP_ID || '').trim()
            };

            payload = await callFinduitApi({
                endpointPath: FINDUIT_REDIRECT_AA_PATH,
                method: 'POST',
                token,
                body: finduitPayload
            });

            redirectUrl = extractFinduitRedirectUrl(payload);
            const sessionId = extractFinduitSessionId(payload) || generatedSessionId;
            const consentId = extractFinduitConsentId(payload);
            const eventStatus = extractFinduitStatus(payload) || (consentId ? 'CONSENT_APPROVED' : 'PENDING');

            normalized = {
                timestamp: new Date().toISOString(),
                consentHandle: sessionId,
                eventType: 'CONSENT',
                eventStatus,
                consentId,
                vua: aaHandleId || null,
                eventMessage: extractProviderErrorMessage(payload, eventStatus),
                productId: FINDUIT_USE_CASE_ID || null,
                accountId: String(providerPayload.accountID || '').trim() || null,
                fetchType: requestedFetchType,
                consentExpiry: null,
                dataExpiry: null,
                sessionId
            };
        } else {
            payload = await callMoneyoneApi({
                endpointPath: MONEYONE_CONSENT_REQUEST_PATH,
                method: 'POST',
                body: providerPayload
            });
            normalized = normalizeMoneyoneEventPayload(payload?.data || payload);
            redirectUrl = extractMoneyoneRedirectUrl(payload);
        }

        console.log('[MONEYONE_CONSENT_SUCCESS]', {
            userId,
            mobile: maskMobile(mobile),
            status: payload?.status || null,
            consentHandle: normalized?.consentHandle || null,
            redirectUrl
        });

        await insertMoneyoneConsentLog(req, {
            userId,
            mobileNumber: mobile,
            email,
            consentHandle: normalized.consentHandle,
            consentId: normalized.consentId,
            vua: normalized.vua,
            accountId: normalized.accountId,
            productId: normalized.productId,
            fetchType: normalized.fetchType,
            status: normalized.eventStatus || payload?.status || 'CONSENT_CREATED',
            redirectUrl,
            requestPayload,
            responsePayload: payload
        });
        await upsertMoneyoneSession({
            loanId,
            userId,
            mobileNumber: mobile,
            email,
            consentHandle: normalized.consentHandle,
            consentId: normalized.consentId,
            sessionId: normalized.sessionId || normalized.consentHandle,
            vua: normalized.vua,
            accountId: normalized.accountId,
            productId: normalized.productId,
            fetchType: normalized.fetchType,
            status: normalized.eventStatus || payload?.status || 'CONSENT_CREATED',
            lastEventType: normalized.eventType || 'CONSENT_CREATED',
            lastEventStatus: normalized.eventStatus || payload?.status || 'CONSENT_CREATED',
            redirectUrl,
            source: 'CONSENT',
            requestPayload,
            responsePayload: payload
        });

        return res.json({
            success: true,
            message: 'Salary account consent created successfully',
            consent: {
                consentHandle: normalized.consentHandle,
                consentId: normalized.consentId,
                redirectUrl,
                status: normalized.eventStatus || payload?.status || null
            },
            data: payload
        });
    } catch (error) {
        console.error('[MONEYONE_CONSENT_ERROR]', {
            userId,
            loanId,
            mobile: maskMobile(mobile),
            email: maskEmail(email),
            consentPath: isFinduitProviderActive() ? FINDUIT_REDIRECT_AA_PATH : MONEYONE_CONSENT_REQUEST_PATH,
            baseUrl: isFinduitProviderActive() ? FINDUIT_BASE_URL : MONEYONE_BASE_URL,
            providerPayload,
            statusCode: error.statusCode || 500,
            message: error.message || 'Failed to create salary account consent',
            errorPayload: error.payload || null
        });
        await insertMoneyoneConsentLog(req, {
            userId,
            mobileNumber: mobile,
            email,
            status: 'FAILED',
            requestPayload,
            responsePayload: error.payload || { error: error.message }
        });
        await upsertMoneyoneSession({
            loanId,
            userId,
            mobileNumber: mobile,
            email,
            status: 'FAILED',
            lastEventType: 'CONSENT_FAILED',
            lastEventStatus: 'FAILED',
            source: 'CONSENT',
            requestPayload,
            responsePayload: error.payload || { error: error.message }
        });
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message || 'Failed to create salary account consent',
            error: error.payload || null
        });
    }
});

app.post('/api/moneyone/fi-request', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    try {
        if (isFinduitProviderActive()) {
            const sessionId = String(body.sessionId || body.consentHandle || '').trim() || null;
            const consentId = String(body.consentId || '').trim() || null;
            await upsertMoneyoneSession({
                loanId: body.loanId,
                userId: body.userId,
                mobileNumber: body.mobile,
                email: body.email,
                consentHandle: sessionId,
                consentId,
                sessionId,
                status: 'FI_REQUESTED',
                lastEventType: 'FI_REQUESTED',
                lastEventStatus: 'FI_REQUESTED',
                source: 'FI_REQUEST',
                requestPayload: body,
                responsePayload: { provider: 'finduit', skipped: true }
            });
            return res.json({
                success: true,
                message: 'Finduit fetch is triggered during FI data retrieval',
                data: {
                    provider: 'finduit',
                    sessionId,
                    consentId
                }
            });
        }

        const payload = await callMoneyoneApi({
            endpointPath: MONEYONE_FI_REQUEST_PATH,
            method: 'POST',
            body
        });
        const normalized = normalizeMoneyoneEventPayload(payload?.data || body);
        await upsertMoneyoneSession({
            loanId: body.loanId,
            userId: body.userId,
            mobileNumber: body.mobile,
            email: body.email,
            consentHandle: normalized.consentHandle || body.consentHandle,
            consentId: normalized.consentId || body.consentId,
            sessionId: normalized.sessionId || body.sessionId,
            fiRequestId: String(payload?.data?.fiRequestId || body.fiRequestId || '').trim() || null,
            vua: normalized.vua,
            accountId: normalized.accountId,
            productId: normalized.productId,
            fetchType: normalized.fetchType,
            status: payload?.status || 'FI_REQUESTED',
            lastEventType: normalized.eventType || 'FI_REQUESTED',
            lastEventStatus: normalized.eventStatus || payload?.status || 'FI_REQUESTED',
            source: 'FI_REQUEST',
            requestPayload: body,
            responsePayload: payload
        });
        return res.json({ success: true, message: 'FI request triggered successfully', data: payload });
    } catch (error) {
        await upsertMoneyoneSession({
            loanId: body.loanId,
            userId: body.userId,
            mobileNumber: body.mobile,
            email: body.email,
            consentHandle: body.consentHandle,
            consentId: body.consentId,
            sessionId: body.sessionId,
            fiRequestId: body.fiRequestId,
            status: 'FAILED',
            lastEventType: 'FI_REQUEST_FAILED',
            lastEventStatus: 'FAILED',
            source: 'FI_REQUEST',
            requestPayload: body,
            responsePayload: error.payload || { error: error.message }
        });
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message || 'Failed to trigger FI request',
            error: error.payload || null
        });
    }
});

app.post('/api/moneyone/fi-request-status', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    try {
        if (isFinduitProviderActive()) {
            const lookupClauses = [];
            const lookupParams = [];
            const sessionId = String(body.sessionId || body.consentHandle || '').trim();
            const consentId = String(body.consentId || '').trim();

            if (sessionId) {
                lookupClauses.push('session_id = ?');
                lookupParams.push(sessionId);
            }
            if (consentId) {
                lookupClauses.push('consent_id = ?');
                lookupParams.push(consentId);
            }
            if (!lookupClauses.length) {
                return res.status(400).json({ success: false, message: 'sessionId or consentId is required' });
            }

            const rows = await db.query(
                `SELECT *
                 FROM moneyone_sessions
                 WHERE ${lookupClauses.join(' OR ')}
                 ORDER BY updated_at DESC, id DESC
                 LIMIT 1`,
                lookupParams
            );
            return res.json({
                success: true,
                message: 'Finduit session status fetched successfully',
                data: rows[0] || null
            });
        }

        const payload = await callMoneyoneApi({
            endpointPath: MONEYONE_FI_REQUEST_STATUS_PATH,
            method: 'POST',
            body
        });
        const normalized = normalizeMoneyoneEventPayload(payload?.data || body);
        await upsertMoneyoneSession({
            loanId: body.loanId,
            userId: body.userId,
            mobileNumber: body.mobile,
            email: body.email,
            consentHandle: normalized.consentHandle || body.consentHandle,
            consentId: normalized.consentId || body.consentId,
            sessionId: normalized.sessionId || body.sessionId,
            fiRequestId: String(payload?.data?.fiRequestId || body.fiRequestId || '').trim() || null,
            vua: normalized.vua,
            accountId: normalized.accountId,
            productId: normalized.productId,
            fetchType: normalized.fetchType,
            status: payload?.status || normalized.eventStatus || 'FI_STATUS_POLLED',
            lastEventType: normalized.eventType || 'FI_STATUS_POLLED',
            lastEventStatus: normalized.eventStatus || payload?.status || 'FI_STATUS_POLLED',
            source: 'FI_STATUS',
            requestPayload: body,
            responsePayload: payload
        });
        return res.json({ success: true, message: 'FI request status fetched successfully', data: payload });
    } catch (error) {
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message || 'Failed to fetch FI request status',
            error: error.payload || null
        });
    }
});

app.post('/api/moneyone/fi-data', async (req, res) => {
    const userId = req.body?.userId ? Number(req.body.userId) : null;
    const loanId = String(req.body?.loanId || '').trim() || null;
    const mobile = String(req.body?.mobile || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const panNumber = String(req.body?.panNumber || '').trim().toUpperCase();
    const requestPayload = req.body && typeof req.body === 'object' ? { ...req.body } : {};

    try {
        let payload;
        let analysis;
        let normalized;
        let responseData;

        if (isFinduitProviderActive()) {
            let consentId = String(requestPayload.consentId || '').trim() || null;
            let sessionId = String(requestPayload.sessionId || requestPayload.consentHandle || '').trim() || null;

            if (!consentId || !sessionId) {
                const lookupClauses = [];
                const lookupParams = [];
                if (consentId) {
                    lookupClauses.push('consent_id = ?');
                    lookupParams.push(consentId);
                }
                if (sessionId) {
                    lookupClauses.push('session_id = ?');
                    lookupParams.push(sessionId);
                }
                if (userId) {
                    lookupClauses.push('user_id = ?');
                    lookupParams.push(userId);
                }
                if (mobile) {
                    lookupClauses.push('mobile_number = ?');
                    lookupParams.push(mobile);
                }
                if (lookupClauses.length) {
                    const rows = await db.query(
                        `SELECT consent_id, session_id, consent_handle
                         FROM moneyone_sessions
                         WHERE ${lookupClauses.join(' OR ')}
                         ORDER BY updated_at DESC, id DESC
                         LIMIT 1`,
                        lookupParams
                    );
                    const latestSession = rows[0] || null;
                    consentId = consentId || String(latestSession?.consent_id || '').trim() || null;
                    sessionId = sessionId || String(latestSession?.session_id || latestSession?.consent_handle || '').trim() || null;
                }
            }

            if (!consentId) {
                return res.status(400).json({
                    success: false,
                    message: 'Consent ID is required before fetching Finduit FI data'
                });
            }

            const token = await authenticateFinduit();
            const consentData = await callFinduitApi({
                endpointPath: FINDUIT_GET_CONSENT_DATA_PATH,
                method: 'POST',
                token,
                body: {
                    consentId,
                    fiuID: FINDUIT_FIU_ID
                }
            });

            let periodicData = null;
            if (sessionId) {
                periodicData = await callFinduitApi({
                    endpointPath: FINDUIT_FETCH_PERIODIC_DATA_PATH,
                    method: 'POST',
                    token,
                    body: {
                        sessionId,
                        txnId: crypto.randomUUID(),
                        consentId,
                        fiuID: FINDUIT_FIU_ID
                    }
                });
            }

            const items = [
                ...extractFinduitFiItems(consentData),
                ...extractFinduitFiItems(periodicData)
            ];
            const storedItems = items.length
                ? []
                : await getStoredFinduitFiItems({
                    mobileNumber: mobile,
                    panNumber,
                    consentId,
                    sessionId
                });
            const resolvedItems = items.length ? items : storedItems;

            responseData = {
                data: resolvedItems,
                raw: {
                    consentData,
                    periodicData,
                    source: items.length ? 'finduit-api' : (storedItems.length ? 'webhook-store' : 'finduit-api')
                }
            };
            payload = {
                provider: 'finduit',
                status: resolvedItems.length ? 'SUCCESS' : extractFinduitStatus(periodicData || consentData) || 'SUCCESS',
                data: responseData
            };
            analysis = analyzeMoneyoneFiData(responseData);
            normalized = {
                consentHandle: sessionId,
                consentId,
                sessionId,
                eventType: 'FI_DATA',
                eventStatus: payload.status
            };
        } else {
            payload = await callMoneyoneApi({
                endpointPath: MONEYONE_FI_DATA_PATH,
                method: 'POST',
                body: requestPayload
            });
            analysis = analyzeMoneyoneFiData(payload);
            normalized = normalizeMoneyoneEventPayload(payload?.data || requestPayload);
            responseData = payload;
        }

        await insertMoneyoneFiDataLog(req, {
            userId,
            mobileNumber: mobile,
            email,
            consentHandle: normalized.consentHandle || requestPayload.consentHandle || null,
            consentId: normalized.consentId || requestPayload.consentId || null,
            sessionId: normalized.sessionId || requestPayload.sessionId || null,
            fiRequestId: String(payload?.data?.fiRequestId || requestPayload.fiRequestId || '').trim() || null,
            status: payload?.status || 'SUCCESS',
            requestPayload,
            responsePayload: payload,
            analysisPayload: analysis
        });
        await upsertMoneyoneSession({
            loanId,
            userId,
            mobileNumber: mobile,
            email,
            consentHandle: normalized.consentHandle || requestPayload.consentHandle || null,
            consentId: normalized.consentId || requestPayload.consentId || null,
            sessionId: normalized.sessionId || requestPayload.sessionId || null,
            fiRequestId: String(payload?.data?.fiRequestId || requestPayload.fiRequestId || '').trim() || null,
            status: payload?.status || 'FI_DATA_READY',
            lastEventType: normalized.eventType || 'FI_DATA_READY',
            lastEventStatus: normalized.eventStatus || payload?.status || 'FI_DATA_READY',
            source: 'FI_DATA',
            requestPayload,
            responsePayload: payload,
            analysisPayload: analysis
        });

        return res.json({
            success: true,
            message: 'Financial data fetched successfully',
            analysis,
            data: responseData
        });
    } catch (error) {
        await insertMoneyoneFiDataLog(req, {
            userId,
            mobileNumber: mobile,
            email,
            consentHandle: String(requestPayload.consentHandle || '').trim() || null,
            consentId: String(requestPayload.consentId || '').trim() || null,
            sessionId: String(requestPayload.sessionId || '').trim() || null,
            fiRequestId: String(requestPayload.fiRequestId || '').trim() || null,
            status: 'FAILED',
            requestPayload,
            responsePayload: error.payload || { error: error.message }
        });
        await upsertMoneyoneSession({
            loanId,
            userId,
            mobileNumber: mobile,
            email,
            consentHandle: String(requestPayload.consentHandle || '').trim() || null,
            consentId: String(requestPayload.consentId || '').trim() || null,
            sessionId: String(requestPayload.sessionId || '').trim() || null,
            fiRequestId: String(requestPayload.fiRequestId || '').trim() || null,
            status: 'FAILED',
            lastEventType: 'FI_DATA_FAILED',
            lastEventStatus: 'FAILED',
            source: 'FI_DATA',
            requestPayload,
            responsePayload: error.payload || { error: error.message }
        });
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message || 'Failed to fetch financial data',
            error: error.payload || null
        });
    }
});

app.delete('/api/moneyone/fi-data', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    try {
        const payload = await callMoneyoneApi({
            endpointPath: MONEYONE_FI_DATA_PATH,
            method: 'DELETE',
            body
        });
        return res.json({ success: true, message: 'Financial data deleted successfully', data: payload });
    } catch (error) {
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message || 'Failed to delete financial data',
            error: error.payload || null
        });
    }
});

const handleMoneyoneWebhook = async (req, res) => {
    const signature = String(req.headers['x-webhook-signature'] || '').trim();
    const rawBody = typeof req.rawBody === 'string' && req.rawBody.trim()
        ? req.rawBody
        : JSON.stringify(req.body || {});
    const verification = getMoneyoneWebhookVerification(rawBody, signature);
    const normalized = normalizeMoneyoneEventPayload(req.body || {});

    logWebhookAttempt(req, {
        provider: 'moneyone',
        endpoint: req.originalUrl || req.url,
        outcome: 'RECEIVED',
        verified: verification.verified,
        reason: verification.reason,
        identifiers: {
            consentHandle: normalized.consentHandle || null,
            consentId: normalized.consentId || null,
            sessionId: normalized.sessionId || null,
            eventType: normalized.eventType || null,
            eventStatus: normalized.eventStatus || null
        }
    });

    if (!verification.verified) {
        await insertMoneyoneWebhookLog(req, {
            ...normalized,
            signature,
            verified: false,
            payload: req.body || {}
        });
        return res.status(401).json({
            success: false,
            message: verification.reason === 'missing_signature' ? 'Missing webhook signature' : 'Invalid webhook signature'
        });
    }

    const responsePayload = {
        success: true,
        message: 'Webhook received successfully',
        verified: true,
        eventStatus: normalized.eventStatus || null,
        signatureRequired: verification.signatureRequired
    };

    res.json(responsePayload);

    // Finish persistence after acknowledging the webhook to reduce timeout risk.
    Promise.resolve()
        .then(async () => {
            const existingSession = await findMoneyoneSessionForWebhook({
                consentId: normalized.consentId,
                consentHandle: normalized.consentHandle,
                sessionId: normalized.sessionId,
                clienttxnid: normalized.clientTxnId,
                mobileNumber: normalized.vua && String(normalized.vua).includes('@')
                    ? String(normalized.vua).split('@')[0].trim()
                    : null
            });

            await insertMoneyoneWebhookLog(req, {
                ...normalized,
                signature,
                verified: verification.verified,
                payload: req.body || {}
            });

            if (normalized.consentHandle || normalized.consentId) {
                await insertMoneyoneConsentLog(req, {
                    consentHandle: normalized.consentHandle,
                    consentId: normalized.consentId,
                    vua: normalized.vua,
                    accountId: normalized.accountId,
                    productId: normalized.productId,
                    fetchType: normalized.fetchType,
                    status: normalized.eventStatus || normalized.eventType || 'WEBHOOK_RECEIVED',
                    requestPayload: req.body || {},
                    responsePayload: { acknowledged: true }
                });
            }

            const sessionPayload = {
                consentHandle: normalized.consentHandle,
                consentId: normalized.consentId,
                sessionId: normalized.sessionId,
                vua: normalized.vua,
                accountId: normalized.accountId,
                productId: normalized.productId,
                fetchType: normalized.fetchType,
                status: normalized.eventStatus || normalized.eventType || 'WEBHOOK_RECEIVED',
                lastEventType: normalized.eventType || 'WEBHOOK_RECEIVED',
                lastEventStatus: normalized.eventStatus || normalized.eventType || 'WEBHOOK_RECEIVED',
                source: 'WEBHOOK',
                requestPayload: req.body || {},
                responsePayload: { acknowledged: true, verified: verification.verified }
            };

            if (existingSession?.id) {
                await updateMoneyoneSessionById(existingSession.id, sessionPayload);
            } else {
                await upsertMoneyoneSession(sessionPayload);
            }
        })
        .catch((error) => {
            console.error('Moneyone Webhook Persistence Error:', error.message);
        });
};

app.post('/api/moneyone/account-aggregators', handleMoneyoneWebhook);
app.post('/api/moneyone/webhook', handleMoneyoneWebhook);

app.post('/api/webhooks/general-ingest', async (req, res) => {
    try {
        const receivedSecret = String(req.headers['x-webhook-secret'] || '').trim();
        const payload = req.body && typeof req.body === 'object' ? { ...req.body } : {};
        const headersJson = Object.fromEntries(
            Object.entries(req.headers || {}).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : String(value || '')])
        );
        const signature = String(
            req.headers['x-webhook-signature'] ||
            req.headers['x-signature'] ||
            req.headers['x-hook-signature'] ||
            ''
        ).trim();
        const rawBody = typeof req.rawBody === 'string' && req.rawBody.trim()
            ? req.rawBody
            : JSON.stringify(req.body || {});
        const normalizedCams = normalizeCamsWebhookPayload(payload);
        const source = String(payload?.source || req.headers['x-webhook-source'] || req.headers['x-source'] || 'unknown').trim() || 'unknown';
        const eventType = String(payload?.eventType || payload?.event_type || req.headers['x-event-type'] || 'GENERIC').trim() || 'GENERIC';
        const referenceId = String(payload?.referenceId || payload?.reference_id || payload?.id || payload?.eventId || '').trim() || null;
        const camsAllowlistedIp = isRequestFromAllowedIp(req, parseIpAllowlist(CAMS_GENERAL_INGEST_IP_ALLOWLIST));
        const camsPayloadDetected = isLikelyCamsWebhookPayload(payload, req.headers || {});
        const camsSignatureVerification = getCamsWebhookVerification(rawBody, signature);
        const generalVerification = getGeneralWebhookVerification(rawBody, signature);
        const isTrustedCamsIngest = camsAllowlistedIp && (camsPayloadDetected || !payload || !Object.keys(payload).length);
        const verification = isTrustedCamsIngest
            ? {
                signatureRequired: false,
                verified: true,
                reason: camsSignatureVerification.verified ? 'cams_signature_verified' : 'cams_ip_allowlisted'
            }
            : generalVerification;

        logWebhookAttempt(req, {
            provider: 'general-ingest',
            endpoint: req.originalUrl || req.url,
            outcome: 'RECEIVED',
            verified: null,
            identifiers: {
                source,
                referenceId,
                camsPayloadDetected,
                camsAllowlistedIp
            }
        });
        if (WEBHOOK_SECRET && (!receivedSecret || receivedSecret !== WEBHOOK_SECRET)) {
            if (!isTrustedCamsIngest) {
            logWebhookAttempt(req, {
                provider: 'general-ingest',
                endpoint: req.originalUrl || req.url,
                outcome: 'REJECTED',
                verified: false,
                reason: 'invalid_webhook_secret',
                identifiers: {
                    source,
                    camsPayloadDetected,
                    camsAllowlistedIp
                }
            });
            return res.status(401).json({
                success: false,
                message: 'Unauthorized webhook'
            });
            }
        }
        const status = verification.verified ? 'RECEIVED' : 'REJECTED';

        console.log('[GENERAL_WEBHOOK_INGEST_RECEIVED]', {
            path: req.originalUrl || req.url,
            ip: req.ip || null,
            source,
            eventType,
            referenceId,
            webhookSecretPresent: Boolean(receivedSecret),
            webhookSecretRequired: Boolean(WEBHOOK_SECRET) && !isTrustedCamsIngest,
            signaturePresent: Boolean(signature),
            signatureRequired: verification.signatureRequired,
            camsPayloadDetected,
            camsAllowlistedIp,
            purpose: normalizedCams.purpose || null,
            consentHandle: normalizedCams.consentHandle || null,
            consentId: normalizedCams.consentId || null,
            customerId: normalizedCams.customerId || null,
            mobileNumber: normalizedCams.mobileNumber || null,
            pan: String(payload?.pan || '').trim().toUpperCase() || null
        });

        const generalWebhookLogId = await insertGeneralWebhookLog(req, {
            source,
            eventType,
            referenceId,
            signature,
            verified: verification.verified,
            payload,
            headersJson,
            status
        });

        console.log('[GENERAL_WEBHOOK_INGEST_VERIFICATION]', {
            generalWebhookLogId,
            verified: verification.verified,
            reason: verification.reason,
            signatureRequired: verification.signatureRequired,
            source,
            eventType,
            referenceId
        });

        if (!verification.verified) {
            logWebhookAttempt(req, {
                provider: 'general-ingest',
                endpoint: req.originalUrl || req.url,
                outcome: 'REJECTED',
                verified: false,
                reason: verification.reason,
                identifiers: {
                    source,
                    eventType,
                    referenceId,
                    camsPayloadDetected,
                    camsAllowlistedIp
                }
            });
            return res.status(401).json({
                success: false,
                message: verification.reason === 'missing_signature' ? 'Missing webhook signature' : 'Invalid webhook signature',
                signatureRequired: verification.signatureRequired
            });
        }

        logWebhookAttempt(req, {
            provider: 'general-ingest',
            endpoint: req.originalUrl || req.url,
            outcome: 'ACCEPTED',
            verified: true,
            identifiers: {
                source,
                eventType,
                referenceId,
                camsPayloadDetected,
                camsAllowlistedIp,
                verificationReason: verification.reason
            }
        });

        console.log('Webhook received:', req.body);

        if (normalizedCams.purpose || normalizedCams.consentId || normalizedCams.consentHandle || normalizedCams.mobileNumber) {
            const camsWebhookEventId = await insertCamsWebhookEventLog(req, {
                source: 'general-ingest',
                ...normalizedCams,
                signature,
                verified: verification.verified,
                query: req.query || {},
                body: payload,
                headersJson
            });

            await syncMoneyoneSessionFromCamsWebhook(normalizedCams, payload, headersJson);
            await ingestCamsPushData(payload, normalizedCams, {
                generalWebhookLogId,
                camsWebhookEventId,
                source: 'general-ingest'
            });
            const batchId = await ingestCamsProcessedData(payload, normalizedCams, {
                generalWebhookLogId,
                camsWebhookEventId,
                source: 'general-ingest'
            });
            if (!batchId && normalizedCams.purpose === 'Processed_Data') {
                console.error('CAMS general-ingest processing failed after raw log insert', {
                    generalWebhookLogId,
                    camsWebhookEventId,
                    source,
                    referenceId,
                    customerId: normalizedCams.customerId || null,
                    consentId: normalizedCams.consentId || null,
                    consentHandle: normalizedCams.consentHandle || null,
                    mobileNumber: normalizedCams.mobileNumber || null
                });
            }
        }

        return res.status(200).json({
            success: true,
            message: 'General webhook received successfully',
            signatureRequired: verification.signatureRequired,
            source,
            eventType,
            referenceId
        });
    } catch (error) {
        console.error('general-ingest webhook error:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
});

app.post('/api/webhooks/general-ingest/reprocess/:logId', async (req, res) => {
    try {
        const logId = Number(req.params?.logId || 0);
        const force = String(req.query?.force || req.body?.force || '').trim().toLowerCase() === 'true';
        const result = await reprocessGeneralWebhookLogIntoCamsProcessedData(logId, { force });

        if (!result.success) {
            return res.status(400).json(result);
        }

        return res.json(result);
    } catch (error) {
        console.error('General Webhook Reprocess Error:', error.message);
        return res.status(500).json({
            success: false,
            message: 'Failed to reprocess webhook log',
            error: error.message
        });
    }
});

app.post('/api/webhooks/general-ingest/reprocess-all', async (req, res) => {
    try {
        const force = String(req.query?.force || req.body?.force || '').trim().toLowerCase() === 'true';
        const limit = Number(req.query?.limit || req.body?.limit || 100) || 100;
        const fromId = Number(req.query?.fromId || req.body?.fromId || 0) || null;
        const toId = Number(req.query?.toId || req.body?.toId || 0) || null;

        const result = await reprocessAllGeneralWebhookLogsIntoCamsProcessedData({
            force,
            limit,
            fromId,
            toId
        });

        return res.json(result);
    } catch (error) {
        console.error('General Webhook Bulk Reprocess Error:', error.message);
        return res.status(500).json({
            success: false,
            message: 'Failed to bulk reprocess webhook logs',
            error: error.message
        });
    }
});

app.post('/api/webhooks/cams', async (req, res) => {
    const signature = String(
        req.headers['x-webhook-signature'] ||
        req.headers['x-signature'] ||
        req.headers['x-hook-signature'] ||
        ''
    ).trim();
    const rawBody = typeof req.rawBody === 'string' && req.rawBody.trim()
        ? req.rawBody
        : JSON.stringify(req.body || {});
    const verification = getCamsWebhookVerification(rawBody, signature);
    const payload = req.body && typeof req.body === 'object' ? { ...req.body } : {};
    const headersJson = Object.fromEntries(
        Object.entries(req.headers || {}).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : String(value || '')])
    );
    const normalized = normalizeCamsWebhookPayload(payload);

    logWebhookAttempt(req, {
        provider: 'cams',
        endpoint: req.originalUrl || req.url,
        outcome: 'RECEIVED',
        verified: verification.verified,
        reason: verification.reason,
        identifiers: {
            consentHandle: normalized.consentHandle || null,
            consentId: normalized.consentId || null,
            customerId: normalized.customerId || null,
            purpose: normalized.purpose || null
        }
    });

    console.log('[CAMS_WEBHOOK_RECEIVED]', {
        path: req.originalUrl || req.url,
        ip: req.ip || null,
        signaturePresent: Boolean(signature),
        signatureRequired: verification.signatureRequired,
        purpose: normalized.purpose || null,
        consentHandle: normalized.consentHandle || null,
        consentId: normalized.consentId || null,
        customerId: normalized.customerId || null,
        mobileNumber: normalized.mobileNumber || null,
        pan: String(payload?.pan || '').trim().toUpperCase() || null
    });

    const camsWebhookEventId = await insertCamsWebhookEventLog(req, {
        source: 'cams-webhook',
        ...normalized,
        signature,
        verified: verification.verified,
        query: req.query || {},
        body: payload,
        headersJson
    });

    console.log('[CAMS_WEBHOOK_VERIFICATION]', {
        camsWebhookEventId,
        verified: verification.verified,
        reason: verification.reason,
        signatureRequired: verification.signatureRequired,
        purpose: normalized.purpose || null,
        consentHandle: normalized.consentHandle || null,
        consentId: normalized.consentId || null,
        customerId: normalized.customerId || null
    });

    if (!verification.verified) {
        logWebhookAttempt(req, {
            provider: 'cams',
            endpoint: req.originalUrl || req.url,
            outcome: 'REJECTED',
            verified: false,
            reason: verification.reason,
            identifiers: {
                consentHandle: normalized.consentHandle || null,
                consentId: normalized.consentId || null,
                customerId: normalized.customerId || null,
                purpose: normalized.purpose || null
            }
        });
        return res.status(401).json({
            clienttxnid: normalized.clienttxnid || null,
            timestamp: new Date().toISOString(),
            result: 'false',
            message: verification.reason === 'missing_signature' ? 'Missing webhook signature' : 'Invalid webhook signature'
        });
    }

    logWebhookAttempt(req, {
        provider: 'cams',
        endpoint: req.originalUrl || req.url,
        outcome: 'ACCEPTED',
        verified: true,
        identifiers: {
            consentHandle: normalized.consentHandle || null,
            consentId: normalized.consentId || null,
            customerId: normalized.customerId || null,
            purpose: normalized.purpose || null
        }
    });

    await upsertMoneyoneSession({
        consentHandle: normalized.consentHandle,
        consentId: normalized.consentId,
        sessionId: normalized.consentHandle,
        mobileNumber: normalized.mobileNumber,
        status: normalized.status,
        lastEventType: normalized.purpose || 'CAMS_WEBHOOK',
        lastEventStatus: normalized.status,
        source: 'CAMS_WEBHOOK',
        requestPayload: payload,
        responsePayload: { acknowledged: true, purpose: normalized.purpose }
    });

    await ingestCamsPushData(payload, normalized, {
        generalWebhookLogId: null,
        camsWebhookEventId,
        source: 'cams-webhook'
    });
    const batchId = await ingestCamsProcessedData(payload, normalized, {
        generalWebhookLogId: null,
        camsWebhookEventId,
        source: 'cams-webhook'
    });
    if (!batchId && normalized.purpose === 'Processed_Data') {
        console.error('CAMS direct webhook processing failed after event log insert', {
            camsWebhookEventId,
            customerId: normalized.customerId || null,
            consentId: normalized.consentId || null,
            consentHandle: normalized.consentHandle || null,
            mobileNumber: normalized.mobileNumber || null
        });
    }

    return res.json({
        clienttxnid: normalized.clienttxnid || null,
        timestamp: new Date().toISOString(),
        result: 'true',
        message: 'success'
    });
});

app.all('/api/webhooks/cams-consent-callback', async (req, res) => {
    const query = req.query && typeof req.query === 'object' ? { ...req.query } : {};
    const body = req.body && typeof req.body === 'object' ? { ...req.body } : {};
    const headersJson = Object.fromEntries(
        Object.entries(req.headers || {}).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : String(value || '')])
    );

    const consentHandle = String(
        body.consentHandle ||
        body.consent_handle ||
        body.requestId ||
        body.request_id ||
        query.consentHandle ||
        query.consent_handle ||
        query.requestId ||
        query.request_id ||
        ''
    ).trim() || null;
    const consentId = String(
        body.consentId ||
        body.consent_id ||
        query.consentId ||
        query.consent_id ||
        ''
    ).trim() || null;
    const sessionId = String(
        body.sessionId ||
        body.session_id ||
        query.sessionId ||
        query.session_id ||
        ''
    ).trim() || null;
    logWebhookAttempt(req, {
        provider: 'cams-consent-callback',
        endpoint: req.originalUrl || req.url,
        outcome: 'RECEIVED',
        verified: true,
        identifiers: {
            consentHandle,
            consentId,
            sessionId
        }
    });
    const status = String(
        body.status ||
        body.eventStatus ||
        body.consentStatus ||
        query.status ||
        query.eventStatus ||
        query.consentStatus ||
        ''
    ).trim() || null;
    const redirectTarget = String(body.redirectTarget || query.redirectTarget || query.redirect || '').trim() || null;
    const userId = body.userId ? Number(body.userId) : (query.userId ? Number(query.userId) : null);
    const mobileNumber = String(body.mobile || body.mobileNumber || query.mobile || query.mobileNumber || '').trim() || null;

    await insertCamsWebhookEventLog(req, {
        source: 'frontend-return',
        purpose: 'FrontendReturn',
        version: null,
        timestampUtc: new Date().toISOString(),
        txnid: null,
        clienttxnid: null,
        customerId: null,
        notifierType: null,
        notifierId: null,
        fipId: null,
        consentHandle,
        consentId,
        consentStatus: status,
        maskedAccountNumber: null,
        accRefNumber: null,
        dataRequested: null,
        encryptionEnabled: null,
        signature: null,
        verified: true,
        status,
        redirectTarget,
        query,
        body,
        headersJson
    });

    if (consentHandle || consentId || sessionId || Number.isFinite(userId) || mobileNumber) {
        await upsertMoneyoneSession({
            consentHandle: consentHandle || sessionId,
            consentId,
            sessionId: sessionId || consentHandle,
            userId: Number.isFinite(userId) ? userId : null,
            mobileNumber,
            status: status || (consentId ? 'CONSENT_APPROVED' : 'CONSENT_CALLBACK_RECEIVED'),
            lastEventType: 'CAMS_CALLBACK',
            lastEventStatus: status || (consentId ? 'CONSENT_APPROVED' : 'CONSENT_CALLBACK_RECEIVED'),
            source: 'CAMS_CALLBACK',
            requestPayload: body,
            responsePayload: { query, headers: headersJson }
        });
    }

    if (req.method === 'GET' && redirectTarget) {
        const redirectUrl = new URL(redirectTarget);
        Object.entries(query).forEach(([key, value]) => {
            if (key === 'redirect' || key === 'redirectTarget') return;
            if (Array.isArray(value)) {
                value.forEach((entry) => redirectUrl.searchParams.append(key, String(entry)));
            } else if (typeof value !== 'undefined') {
                redirectUrl.searchParams.set(key, String(value));
            }
        });
        return res.redirect(302, redirectUrl.toString());
    }

    return res.json({
        success: true,
        message: 'CAMS callback stored successfully',
        consentHandle,
        consentId,
        sessionId,
        status
    });
});

app.get('/api/moneyone/session-status', async (req, res) => {
    const loanId = String(req.query?.loanId || '').trim();
    const consentHandle = String(req.query?.consentHandle || '').trim();
    const consentId = String(req.query?.consentId || '').trim();
    const sessionId = String(req.query?.sessionId || '').trim();
    const fiRequestId = String(req.query?.fiRequestId || '').trim();
    const mobile = String(req.query?.mobile || '').trim();
    const userId = req.query?.userId ? Number(req.query.userId) : null;

    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    res.set('Surrogate-Control', 'no-store');

    const conditions = [];
    const params = [];
    if (loanId) {
        conditions.push('loan_id = ?');
        params.push(loanId);
    }
    if (consentHandle) {
        conditions.push('consent_handle = ?');
        params.push(consentHandle);
    }
    if (consentId) {
        conditions.push('consent_id = ?');
        params.push(consentId);
    }
    if (sessionId) {
        conditions.push('session_id = ?');
        params.push(sessionId);
    }
    if (fiRequestId) {
        conditions.push('fi_request_id = ?');
        params.push(fiRequestId);
    }
    if (Number.isFinite(userId)) {
        conditions.push('user_id = ?');
        params.push(userId);
    }
    if (mobile) {
        conditions.push('mobile_number = ?');
        params.push(mobile);
    }

    if (!conditions.length) {
        return res.status(400).json({ success: false, message: 'At least one lookup parameter is required' });
    }

    try {
        const rows = await db.query(
            `SELECT *
             FROM moneyone_sessions
             WHERE ${conditions.join(' OR ')}
             ORDER BY updated_at DESC, id DESC
             LIMIT 1`,
            params
        );
        if (!rows.length) {
            return res.status(404).json({ success: false, message: 'Consent session not found' });
        }
        return res.json({ success: true, session: rows[0] });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Failed to fetch consent session status', error: error.message });
    }
});

app.post('/api/loan-journey/initiate', async (req, res) => {
    const userId = req.body?.userId ? Number(req.body.userId) : null;
    const mobile = String(req.body?.mobile || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const panNumber = normalizePan(req.body?.panNumber || '');
    const aadhaarRequestId = String(req.body?.aadhaarRequestId || '').trim();
    const requestedAmount = Number(req.body?.requestedAmount || 0);
    const tenureDays = Math.max(1, Number(req.body?.tenureDays || DEFAULT_TENURE_DAYS));
    const bankName = String(req.body?.bankName || 'Pawansut Holding Limited').trim();
    const ifscCode = String(req.body?.ifscCode || '').trim().toUpperCase();
    const accountNumber = String(req.body?.accountNumber || '').replace(/\D/g, '');
    const customerName = String(req.body?.customerName || 'Customer').trim();
    const customerAddress = String(req.body?.customerAddress || '').trim();
    const dateOfBirth = String(req.body?.dateOfBirth || '').trim();

    if (!EMAIL_REGEX.test(email)) {
        return res.status(400).json({ success: false, message: 'Valid email is required' });
    }
    if (!requestedAmount || requestedAmount <= 0) {
        return res.status(400).json({ success: false, message: 'Valid requested amount is required' });
    }
    if (!aadhaarRequestId) {
        return res.status(400).json({ success: false, message: 'Verified Digilocker requestId is required' });
    }

    const loanId = createLoanReferenceId();
    const accountLast4 = accountNumber.length >= 4 ? accountNumber.slice(-4) : '';

    try {
        let eAadhaarRow = (await db.query(
            `SELECT request_id, name, masked_uid, aadhaar_last4, dob, gender, address, district, city, state, pincode, country,
                    photo_url, aadhaar_pdf_url, aadhaar_jpeg_url, x509_subject_name, valid_aadhaar_dsc, response_payload
             FROM e_aadhaar_verifications
             WHERE request_id = ?
             LIMIT 1`,
            [aadhaarRequestId]
        ))[0];

        if (!eAadhaarRow) {
            const payload = await fetchEAadhaarFromSignzy(aadhaarRequestId);
            const parsed = parseEAadhaarResult(payload?.result || {});
            await upsertEAadhaarVerification({
                requestId: aadhaarRequestId,
                userId,
                mobile,
                email,
                parsed,
                payload
            });
            eAadhaarRow = {
                request_id: aadhaarRequestId,
                name: parsed.name,
                masked_uid: parsed.maskedUid,
                aadhaar_last4: parsed.aadhaarLast4,
                dob: parsed.dob,
                gender: parsed.gender,
                address: parsed.address,
                district: parsed.district,
                city: parsed.city,
                state: parsed.state,
                pincode: parsed.pincode,
                country: parsed.country,
                photo_url: parsed.photoUrl,
                aadhaar_pdf_url: parsed.aadhaarPdfUrl,
                aadhaar_jpeg_url: parsed.aadhaarJpegUrl,
                x509_subject_name: parsed.x509SubjectName,
                valid_aadhaar_dsc: parsed.validAadhaarDsc
            };
        }

        if (!eAadhaarRow?.aadhaar_last4) {
            return res.status(400).json({ success: false, message: 'Could not resolve Aadhaar details from Digilocker requestId' });
        }

        const resolvedCustomerName = String(eAadhaarRow.name || customerName || 'Customer').trim();
        const resolvedCustomerAddress = String(eAadhaarRow.address || customerAddress || '').trim();
        const resolvedDateOfBirth = String(eAadhaarRow.dob || dateOfBirth || '').trim();
        const aadhaarLast4 = String(eAadhaarRow.aadhaar_last4 || '').trim();
        const { sanctionedAmount, processingFee, gstAmount, finalDisbursement } = buildLoanFinancials(requestedAmount);
        const sanctionLetter = buildSanctionLetterContent({
            loanId,
            customerName: resolvedCustomerName,
            customerAddress: resolvedCustomerAddress,
            dateOfBirth: resolvedDateOfBirth,
            mobile,
            email,
            panNumber,
            aadhaarLast4,
            bankName,
            ifscCode,
            accountLast4,
            sanctionedAmount,
            processingFee,
            gstAmount,
            finalDisbursement,
            tenureDays
        });

        await db.execute(
            `INSERT INTO loan_journeys
             (loan_id, user_id, mobile_number, email, customer_name, customer_address, date_of_birth, pan_number, aadhaar_request_id, aadhaar_last4, stage, sanctioned_amount, processing_fee, gst_amount, final_disbursement, tenure_days, total_interest_charge, total_repayment_amount, repayment_date, bank_name, account_last4, ifsc_code, sanction_letter_html)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'EMAIL_AADHAAR_VERIFIED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                loanId,
                Number.isFinite(userId) ? userId : null,
                mobile || null,
                email,
                resolvedCustomerName || null,
                resolvedCustomerAddress || null,
                resolvedDateOfBirth || null,
                panNumber || null,
                aadhaarRequestId || null,
                aadhaarLast4 || null,
                sanctionedAmount,
                processingFee,
                gstAmount,
                finalDisbursement,
                sanctionLetter.tenureDays,
                sanctionLetter.totalInterestCharge,
                sanctionLetter.totalRepaymentAmount,
                sanctionLetter.repaymentDate,
                bankName || null,
                accountLast4 || null,
                ifscCode || null,
                sanctionLetter.html
            ]
        );

        return res.json({
            success: true,
            message: 'Loan ID created',
            loan: {
                loanId,
                stage: 'EMAIL_AADHAAR_VERIFIED',
                customerName: resolvedCustomerName,
                customerAddress: resolvedCustomerAddress,
                dateOfBirth: resolvedDateOfBirth,
                email,
                mobile,
                panNumber,
                aadhaarRequestId,
                aadhaarLast4,
                bankName,
                ifscCode,
                accountLast4,
                aadhaarName: eAadhaarRow.name || null,
                aadhaarMaskedUid: eAadhaarRow.masked_uid || null,
                aadhaarGender: eAadhaarRow.gender || null,
                aadhaarPhotoUrl: eAadhaarRow.photo_url || null,
                aadhaarPdfUrl: eAadhaarRow.aadhaar_pdf_url || null,
                aadhaarJpegUrl: eAadhaarRow.aadhaar_jpeg_url || null,
                sanctionedAmount,
                processingFee,
                gstAmount,
                finalDisbursement,
                sanctionDate: sanctionLetter.today,
                repaymentDate: sanctionLetter.repaymentDate,
                tenureDays: sanctionLetter.tenureDays,
                totalInterestCharge: sanctionLetter.totalInterestCharge,
                totalRepaymentAmount: sanctionLetter.totalRepaymentAmount,
                sanctionLetterHtml: sanctionLetter.html
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Failed to create loan journey', error: error.message });
    }
});

app.post('/api/verify-bank-account', async (req, res) => {
    const beneficiaryAccount = String(req.body?.beneficiaryAccount || '').replace(/\D/g, '');
    const beneficiaryIFSC = String(req.body?.beneficiaryIFSC || '').trim().toUpperCase();
    const beneficiaryMobile = String(req.body?.beneficiaryMobile || '').trim();
    const beneficiaryName = String(req.body?.beneficiaryName || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const panNumber = String(req.body?.panNumber || '').trim().toUpperCase();
    const ip = getClientIp(req) || 'unknown';
    const requestPayload = {
        beneficiaryAccount,
        beneficiaryIFSC,
        beneficiaryMobile,
        beneficiaryName,
        email,
        nameFuzzy: 'true',
        nameMatchScore: '0.9'
    };

    logBankVerificationEvent('triggered', {
        mobile: beneficiaryMobile,
        accountNumber: beneficiaryAccount,
        ifscCode: beneficiaryIFSC,
        ip
    });
    logBankVerificationDetails('hybrid_verification_request', {
        endpoint: SIGNZY_BANK_VERIFICATION_URL,
        ip,
        beneficiaryAccount,
        beneficiaryIFSC,
        beneficiaryMobile,
        beneficiaryName,
        email,
        requestPayload
    });

    if (beneficiaryAccount.length < 10) {
        logBankVerificationEvent('rejected', {
            mobile: beneficiaryMobile,
            accountNumber: beneficiaryAccount,
            ifscCode: beneficiaryIFSC,
            ip,
            reason: 'invalid_account'
        });
        await insertBankVerificationLog(req, {
            mobileNumber: beneficiaryMobile,
            beneficiaryName,
            accountLast4: beneficiaryAccount.slice(-4) || null,
            ifscCode: beneficiaryIFSC || null,
            requestPayload,
            responsePayload: {},
            verificationStatus: 'REJECTED',
            reason: 'invalid_account'
        });
        return res.status(400).json({ success: false, message: 'Valid beneficiary account number is required' });
    }
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(beneficiaryIFSC)) {
        logBankVerificationEvent('rejected', {
            mobile: beneficiaryMobile,
            accountNumber: beneficiaryAccount,
            ifscCode: beneficiaryIFSC,
            ip,
            reason: 'invalid_ifsc'
        });
        await insertBankVerificationLog(req, {
            mobileNumber: beneficiaryMobile,
            beneficiaryName,
            accountLast4: beneficiaryAccount.slice(-4) || null,
            ifscCode: beneficiaryIFSC || null,
            requestPayload,
            responsePayload: {},
            verificationStatus: 'REJECTED',
            reason: 'invalid_ifsc'
        });
        return res.status(400).json({ success: false, message: 'Valid 11-character IFSC code is required' });
    }

    const camsAccountValidation = await validateAccountAgainstCamsProfile({
        accountNumber: beneficiaryAccount,
        ifscCode: beneficiaryIFSC,
        mobileNumber: beneficiaryMobile,
        panNumber
    });
    if (!camsAccountValidation.valid) {
        logBankVerificationEvent('rejected', {
            mobile: beneficiaryMobile,
            accountNumber: beneficiaryAccount,
            ifscCode: beneficiaryIFSC,
            ip,
            reason: 'cams_account_last4_mismatch'
        });
        await insertBankVerificationLog(req, {
            mobileNumber: beneficiaryMobile,
            beneficiaryName,
            accountLast4: beneficiaryAccount.slice(-4) || null,
            ifscCode: beneficiaryIFSC || null,
            requestPayload,
            responsePayload: {
                expectedAccountLast4: camsAccountValidation.profile?.account_last4 || null,
                camsProfileId: camsAccountValidation.profile?.id || null
            },
            verificationStatus: 'REJECTED',
            reason: 'cams_account_last4_mismatch'
        });
        return res.status(400).json({
            success: false,
            code: 'ACCOUNT_MISMATCH',
            message: camsAccountValidation.reason
        });
    }

    if (!SIGNZY_BANK_VERIFICATION_AUTH_TOKEN) {
        logBankVerificationEvent('failed', {
            mobile: beneficiaryMobile,
            accountNumber: beneficiaryAccount,
            ifscCode: beneficiaryIFSC,
            ip,
            reason: 'missing_signzy_token'
        });
        await insertBankVerificationLog(req, {
            mobileNumber: beneficiaryMobile,
            beneficiaryName,
            accountLast4: beneficiaryAccount.slice(-4) || null,
            ifscCode: beneficiaryIFSC || null,
            requestPayload,
            responsePayload: {},
            verificationStatus: 'FAILED',
            reason: 'missing_signzy_token'
        });
        return res.status(500).json({ success: false, message: 'Signzy bank verification token is not configured' });
    }

    try {
        const payload = {
            beneficiaryAccount,
            beneficiaryIFSC,
            nameFuzzy: 'true',
            nameMatchScore: '0.9'
        };

        if (beneficiaryMobile) payload.beneficiaryMobile = beneficiaryMobile;
        if (beneficiaryName) payload.beneficiaryName = beneficiaryName;

        const response = await fetch(SIGNZY_BANK_VERIFICATION_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: SIGNZY_BANK_VERIFICATION_AUTH_TOKEN
            },
            body: JSON.stringify(payload)
        });

        const raw = await response.text();
        let data = {};
        try {
            data = raw ? JSON.parse(raw) : {};
        } catch (_error) {
            data = { raw };
        }

        if (!response.ok) {
            const message = data?.message || data?.error || data?.result?.reason || `Bank verification failed with HTTP ${response.status}`;
            logBankVerificationEvent('failed', {
                mobile: beneficiaryMobile,
                accountNumber: beneficiaryAccount,
                ifscCode: beneficiaryIFSC,
                ip,
                httpStatus: response.status,
                reason: message
            });
            logBankVerificationDetails('hybrid_verification_failure', {
                endpoint: SIGNZY_BANK_VERIFICATION_URL,
                statusCode: response.status,
                requestPayload,
                responsePayload: data
            });
            await insertBankVerificationLog(req, {
                mobileNumber: beneficiaryMobile,
                beneficiaryName,
                accountLast4: beneficiaryAccount.slice(-4) || null,
                ifscCode: beneficiaryIFSC || null,
                requestPayload,
                responsePayload: data,
                verificationStatus: 'FAILED',
                reason: message,
                providerReferenceId: data?.result?.signzyReferenceId || null
            });
            return res.status(response.status).json({ success: false, message, details: data });
        }

        const result = data?.result || {};
        const isActive = String(result.active || '').toLowerCase() === 'yes';
        const reason = result.reason || 'Verification completed';
        const accountHolderName = String(result?.bankTransfer?.beneName || '').trim();
        logBankVerificationDetails('hybrid_verification_response', {
            endpoint: SIGNZY_BANK_VERIFICATION_URL,
            statusCode: response.status,
            requestPayload,
            responseSummary: {
                active: result.active,
                reason,
                signzyReferenceId: result.signzyReferenceId,
                nameMatch: result.nameMatch,
                nameMatchScore: result.nameMatchScore,
                accountHolderName,
                bankRRN: result?.bankTransfer?.bankRRN || result?.auditTrail?.value || null,
                beneIFSC: result?.bankTransfer?.beneIFSC || null
            },
            responsePayload: data
        });

        if (!isActive) {
            const inactiveMessage = 'The account no is not active.';
            logBankVerificationEvent('failed', {
                mobile: beneficiaryMobile,
                accountNumber: beneficiaryAccount,
                ifscCode: beneficiaryIFSC,
                ip,
                httpStatus: response.status,
                reason: inactiveMessage
            });
            await insertBankVerificationLog(req, {
                mobileNumber: beneficiaryMobile,
                beneficiaryName,
                accountLast4: beneficiaryAccount.slice(-4) || null,
                ifscCode: beneficiaryIFSC || null,
                requestPayload,
                responsePayload: data,
                verificationStatus: 'FAILED',
                reason: inactiveMessage,
                providerReferenceId: result.signzyReferenceId || null
            });
            return res.status(400).json({
                success: false,
                message: inactiveMessage,
                verification: result
            });
        }

        if (!isPanNameMatchingAccountHolder(beneficiaryName, accountHolderName)) {
            const mismatchMessage = "PAN holder's name is not matching with the account holder name.";
            logBankVerificationDetails('pan_name_match_failure', {
                panHolderName: beneficiaryName,
                accountHolderName,
                matchRule: 'first_name_or_last_name'
            });
            logBankVerificationEvent('failed', {
                mobile: beneficiaryMobile,
                accountNumber: beneficiaryAccount,
                ifscCode: beneficiaryIFSC,
                ip,
                httpStatus: response.status,
                reason: mismatchMessage
            });
            await insertBankVerificationLog(req, {
                mobileNumber: beneficiaryMobile,
                beneficiaryName,
                accountLast4: beneficiaryAccount.slice(-4) || null,
                ifscCode: beneficiaryIFSC || null,
                requestPayload,
                responsePayload: data,
                verificationStatus: 'FAILED',
                reason: mismatchMessage,
                providerReferenceId: result.signzyReferenceId || null
            });
            return res.status(400).json({
                success: false,
                message: mismatchMessage,
                verification: result
            });
        }

        const finalMessage = 'Bank account verified successfully.';

        logBankVerificationEvent('verified', {
            mobile: beneficiaryMobile,
            accountNumber: beneficiaryAccount,
            ifscCode: beneficiaryIFSC,
            ip,
            httpStatus: response.status,
            reason: finalMessage
        });
        await insertBankVerificationLog(req, {
            mobileNumber: beneficiaryMobile,
            beneficiaryName,
            accountLast4: beneficiaryAccount.slice(-4) || null,
            ifscCode: beneficiaryIFSC || null,
            requestPayload,
            responsePayload: data,
            verificationStatus: 'SUCCESS',
            reason: finalMessage,
            providerReferenceId: result.signzyReferenceId || null
        });

        return res.json({
            success: true,
            message: finalMessage,
            verification: result
        });
    } catch (error) {
        logBankVerificationEvent('failed', {
            mobile: beneficiaryMobile,
            accountNumber: beneficiaryAccount,
            ifscCode: beneficiaryIFSC,
            ip,
            reason: error.message
        });
        await insertBankVerificationLog(req, {
            mobileNumber: beneficiaryMobile,
            beneficiaryName,
            accountLast4: beneficiaryAccount.slice(-4) || null,
            ifscCode: beneficiaryIFSC || null,
            requestPayload,
            responsePayload: { error: error.message },
            verificationStatus: 'FAILED',
            reason: error.message
        });
        return res.status(500).json({ success: false, message: 'Bank verification request failed', error: error.message });
    }
});

app.post('/api/penny-drop', async (req, res) => {
    const beneficiaryAccount = String(req.body?.beneficiaryAccount || '').replace(/\D/g, '');
    const beneficiaryIFSC = String(req.body?.beneficiaryIFSC || '').trim().toUpperCase();
    const beneficiaryMobile = String(req.body?.beneficiaryMobile || '').trim();
    const beneficiaryName = String(req.body?.beneficiaryName || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const ip = getClientIp(req) || 'unknown';
    const linkedUser = await getUserByMobile(beneficiaryMobile);
    const panNumber = String(linkedUser?.pan_number || '').trim().toUpperCase() || null;
    const userId = linkedUser?.id || null;
    const userValidationStatus = linkedUser ? 'VALID_USER' : 'INVALID_USER';
    const requestPayload = {
        beneficiaryAccount,
        beneficiaryIFSC,
        beneficiaryMobile,
        beneficiaryName,
        email,
        nameFuzzy: true
    };

    logBankVerificationEvent('penny_drop_triggered', {
        mobile: beneficiaryMobile,
        accountNumber: beneficiaryAccount,
        ifscCode: beneficiaryIFSC,
        ip
    });
    logBankVerificationDetails('penny_drop_request', {
        endpoint: SIGNZY_PENNY_DROP_URL,
        ip,
        beneficiaryAccount,
        beneficiaryIFSC,
        beneficiaryMobile,
        beneficiaryName,
        email,
        requestPayload
    });

    if (!beneficiaryAccount || !beneficiaryIFSC) {
        await insertPennyDropLog(req, {
            userId,
            mobileNumber: beneficiaryMobile,
            panNumber,
            accountNumber: beneficiaryAccount || null,
            ifscCode: beneficiaryIFSC || null,
            beneficiaryName,
            email,
            userValidationStatus,
            pennyDropStatus: 'INVALID',
            failureStage: 'INPUT_VALIDATION',
            reason: 'Account number and IFSC are required for penny drop',
            requestPayload,
            responsePayload: {}
        });
        return res.status(400).json({ success: false, message: 'Account number and IFSC are required for penny drop' });
    }

    const camsAccountValidation = await validateAccountAgainstCamsProfile({
        accountNumber: beneficiaryAccount,
        ifscCode: beneficiaryIFSC,
        mobileNumber: beneficiaryMobile,
        panNumber
    });
    if (!camsAccountValidation.valid) {
        await insertPennyDropLog(req, {
            userId,
            mobileNumber: beneficiaryMobile,
            panNumber,
            accountNumber: beneficiaryAccount || null,
            ifscCode: beneficiaryIFSC || null,
            beneficiaryName,
            email,
            userValidationStatus,
            pennyDropStatus: 'INVALID',
            failureStage: 'ACCOUNT_MATCH',
            reason: camsAccountValidation.reason,
            requestPayload,
            responsePayload: {
                expectedAccountLast4: camsAccountValidation.profile?.account_last4 || null,
                camsProfileId: camsAccountValidation.profile?.id || null
            }
        });
        return res.status(400).json({
            success: false,
            code: 'ACCOUNT_MISMATCH',
            message: camsAccountValidation.reason
        });
    }

    if (!SIGNZY_BANK_VERIFICATION_AUTH_TOKEN) {
        await insertPennyDropLog(req, {
            userId,
            mobileNumber: beneficiaryMobile,
            panNumber,
            accountNumber: beneficiaryAccount || null,
            ifscCode: beneficiaryIFSC || null,
            beneficiaryName,
            email,
            userValidationStatus,
            pennyDropStatus: 'INVALID',
            failureStage: 'CONFIGURATION',
            reason: 'Signzy bank verification token is not configured',
            requestPayload,
            responsePayload: {}
        });
        return res.status(500).json({ success: false, message: 'Signzy bank verification token is not configured' });
    }

    try {
        const pennyDropPayload = {
            beneficiaryAccount,
            beneficiaryIFSC,
            beneficiaryName,
            nameFuzzy: true
        };

        if (beneficiaryMobile) pennyDropPayload.beneficiaryMobile = beneficiaryMobile;
        if (email) pennyDropPayload.email = email;

        const pennyDropResponse = await fetch(SIGNZY_PENNY_DROP_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: SIGNZY_BANK_VERIFICATION_AUTH_TOKEN
            },
            body: JSON.stringify(pennyDropPayload)
        });
        const pennyDropRaw = await pennyDropResponse.text();
        let pennyDropData = {};
        try {
            pennyDropData = pennyDropRaw ? JSON.parse(pennyDropRaw) : {};
        } catch (_error) {
            pennyDropData = { raw: pennyDropRaw };
        }

        if (!pennyDropResponse.ok) {
            const pennyDropMessage = pennyDropData?.message || pennyDropData?.error || pennyDropData?.result?.reason || `Penny drop failed with HTTP ${pennyDropResponse.status}`;
            logBankVerificationEvent('penny_drop_failed', {
                mobile: beneficiaryMobile,
                accountNumber: beneficiaryAccount,
                ifscCode: beneficiaryIFSC,
                ip,
                httpStatus: pennyDropResponse.status,
                reason: pennyDropMessage
            });
            logBankVerificationDetails('penny_drop_failure', {
                endpoint: SIGNZY_PENNY_DROP_URL,
                statusCode: pennyDropResponse.status,
                requestPayload,
                responsePayload: pennyDropData
            });
            await insertBankVerificationLog(req, {
                mobileNumber: beneficiaryMobile,
                beneficiaryName,
                accountLast4: beneficiaryAccount.slice(-4) || null,
                ifscCode: beneficiaryIFSC || null,
                requestPayload,
                responsePayload: { pennyDrop: pennyDropData },
                verificationStatus: 'FAILED',
                reason: pennyDropMessage,
                providerReferenceId: pennyDropData?.result?.signzyReferenceId || null
            });
            await insertPennyDropLog(req, {
                userId,
                mobileNumber: beneficiaryMobile,
                panNumber,
                accountNumber: beneficiaryAccount,
                ifscCode: beneficiaryIFSC,
                beneficiaryName,
                email,
                userValidationStatus,
                pennyDropStatus: 'INVALID',
                failureStage: 'PROVIDER_HTTP',
                reason: pennyDropMessage,
                providerReferenceId: pennyDropData?.result?.signzyReferenceId || null,
                requestPayload,
                responsePayload: pennyDropData
            });
            return res.status(pennyDropResponse.status).json({ success: false, message: pennyDropMessage, pennyDrop: pennyDropData?.result || null });
        }

        const pennyDropResult = pennyDropData?.result || {};
        const pennyDropActive = String(pennyDropResult.active || '').toLowerCase() === 'yes';
        const finalMessage = pennyDropActive ? 'Penny drop completed successfully.' : (pennyDropResult.reason || 'Penny drop failed');
        logBankVerificationDetails('penny_drop_response', {
            endpoint: SIGNZY_PENNY_DROP_URL,
            statusCode: pennyDropResponse.status,
            requestPayload,
            responseSummary: {
                active: pennyDropResult.active,
                reason: pennyDropResult.reason,
                signzyReferenceId: pennyDropResult.signzyReferenceId,
                bankRRN: pennyDropResult?.bankTransfer?.bankRRN || pennyDropResult?.auditTrail?.value || null,
                beneficiaryName: pennyDropResult?.bankTransfer?.beneName || null,
                beneficiaryIFSC: pennyDropResult?.bankTransfer?.beneIFSC || null,
                bankResponse: pennyDropResult?.bankTransfer?.response || null
            },
            responsePayload: pennyDropData
        });

        logBankVerificationEvent(pennyDropActive ? 'penny_drop_verified' : 'penny_drop_failed', {
            mobile: beneficiaryMobile,
            accountNumber: beneficiaryAccount,
            ifscCode: beneficiaryIFSC,
            ip,
            httpStatus: pennyDropResponse.status,
            reason: finalMessage
        });
        await insertBankVerificationLog(req, {
            mobileNumber: beneficiaryMobile,
            beneficiaryName,
            accountLast4: beneficiaryAccount.slice(-4) || null,
            ifscCode: beneficiaryIFSC || null,
            requestPayload,
            responsePayload: { pennyDrop: pennyDropData },
            verificationStatus: pennyDropActive ? 'SUCCESS' : 'FAILED',
            reason: finalMessage,
            providerReferenceId: pennyDropResult.signzyReferenceId || null
        });
        await insertPennyDropLog(req, {
            userId,
            mobileNumber: beneficiaryMobile,
            panNumber,
            accountNumber: beneficiaryAccount,
            ifscCode: beneficiaryIFSC,
            beneficiaryName,
            email,
            userValidationStatus,
            pennyDropStatus: pennyDropActive ? 'VALID' : 'INVALID',
            failureStage: pennyDropActive ? null : 'PROVIDER_RESPONSE',
            reason: finalMessage,
            providerReferenceId: pennyDropResult.signzyReferenceId || null,
            requestPayload,
            responsePayload: pennyDropData
        });

        if (!pennyDropActive) {
            return res.status(400).json({ success: false, message: finalMessage, pennyDrop: pennyDropResult });
        }

        return res.json({ success: true, message: finalMessage, pennyDrop: pennyDropResult });
    } catch (error) {
        logBankVerificationEvent('penny_drop_failed', {
            mobile: beneficiaryMobile,
            accountNumber: beneficiaryAccount,
            ifscCode: beneficiaryIFSC,
            ip,
            reason: error.message
        });
        await insertBankVerificationLog(req, {
            mobileNumber: beneficiaryMobile,
            beneficiaryName,
            accountLast4: beneficiaryAccount.slice(-4) || null,
            ifscCode: beneficiaryIFSC || null,
            requestPayload,
            responsePayload: { error: error.message },
            verificationStatus: 'FAILED',
            reason: error.message
        });
        await insertPennyDropLog(req, {
            userId,
            mobileNumber: beneficiaryMobile,
            panNumber,
            accountNumber: beneficiaryAccount || null,
            ifscCode: beneficiaryIFSC || null,
            beneficiaryName,
            email,
            userValidationStatus,
            pennyDropStatus: 'INVALID',
            failureStage: 'SERVER_EXCEPTION',
            reason: error.message,
            requestPayload,
            responsePayload: { error: error.message }
        });
        return res.status(500).json({ success: false, message: 'Penny drop request failed', error: error.message });
    }
});

app.post('/api/esign/certificate', async (req, res) => {
    try {
        const result = await createSignzyDocSignCertificate(req.body || {});
        await insertEsignLog(req, {
            endpoint: '/api/esign/certificate',
            flowType: 'API',
            signerName: String(req.body?.signerName || '').trim() || null,
            signerDesignation: String(req.body?.signerDesignation || '').trim() || null,
            certificateId: result.certificateId || null,
            providerReferenceId: String(result.raw?.signzyReferenceId || result.raw?.referenceId || '').trim() || null,
            requestPayload: req.body || {},
            responsePayload: result.raw || { certificateId: result.certificateId },
            status: 'SUCCESS',
            reason: 'Certificate generated successfully'
        });
        res.status(201).json({
            success: true,
            certificateId: result.certificateId
        });
    } catch (error) {
        console.error('[ESIGN_CERTIFICATE_ERROR]', error.message, error.details || null);
        await insertEsignLog(req, {
            endpoint: '/api/esign/certificate',
            flowType: 'API',
            signerName: String(req.body?.signerName || '').trim() || null,
            signerDesignation: String(req.body?.signerDesignation || '').trim() || null,
            certificateId: String(req.body?.certificateId || '').trim() || null,
            requestPayload: req.body || {},
            responsePayload: {
                message: error.message,
                details: error.details || null
            },
            status: 'FAILED',
            reason: error.message
        });
        res.status(error.statusCode || 500).json({
            success: false,
            message: error.message,
            details: error.details || null
        });
    }
});

app.post('/api/esign', async (req, res) => {
    try {
        const result = await signPdfViaSignzy(req.body || {});
        await insertEsignLog(req, {
            endpoint: '/api/esign',
            flowType: 'API',
            mobileNumber: String(req.body?.mobileNumber || '').trim() || null,
            email: String(req.body?.email || '').trim() || null,
            customerName: String(req.body?.customerName || req.body?.applicantName || '').trim() || null,
            signerName: String(req.body?.signerName || SIGNZY_DOC_SIGNER_SIGNER_NAME || '').trim() || null,
            signerDesignation: String(req.body?.signerDesignation || SIGNZY_DOC_SIGNER_SIGNER_DESIGNATION || '').trim() || null,
            certificateId: result.certificateId || String(req.body?.certificateId || '').trim() || null,
            providerReferenceId: String(result.raw?.signzyReferenceId || result.raw?.referenceId || '').trim() || null,
            requestPayload: req.body || {},
            responsePayload: result.raw || { signedPdf: result.signedPdf },
            status: 'SUCCESS',
            reason: 'Document signed successfully'
        });
        res.status(200).json({
            success: true,
            pdf: result.pdf,
            signatureOptions: result.signatureOptions,
            signedPdf: result.signedPdf
        });
    } catch (error) {
        console.error('[ESIGN_ERROR]', error.message, error.details || null);
        await insertEsignLog(req, {
            endpoint: '/api/esign',
            flowType: 'API',
            mobileNumber: String(req.body?.mobileNumber || '').trim() || null,
            email: String(req.body?.email || '').trim() || null,
            customerName: String(req.body?.customerName || req.body?.applicantName || '').trim() || null,
            signerName: String(req.body?.signerName || SIGNZY_DOC_SIGNER_SIGNER_NAME || '').trim() || null,
            signerDesignation: String(req.body?.signerDesignation || SIGNZY_DOC_SIGNER_SIGNER_DESIGNATION || '').trim() || null,
            certificateId: String(req.body?.certificateId || '').trim() || null,
            requestPayload: req.body || {},
            responsePayload: {
                message: error.message,
                details: error.details || null
            },
            status: 'FAILED',
            reason: error.message
        });
        res.status(error.statusCode || 500).json({
            success: false,
            message: error.message,
            details: error.details || null
        });
    }
});

app.get('/api/vouchers/hubble/products', async (req, res) => {
    try {
        const { payload, requestId } = await fetchHubbleProducts({
            q: req.query?.q,
            category: req.query?.category,
            pageNo: req.query?.pageNo,
            limit: req.query?.limit
        });
        return res.json({
            success: true,
            requestId,
            data: Array.isArray(payload?.data) ? payload.data : [],
            nextCursor: payload?.nextCursor || null
        });
    } catch (error) {
        return res.status(error.statusCode || 500).json({
            success: false,
            message: 'Failed to fetch Hubble products',
            error: error.message,
            requestId: error.requestId || null,
            details: error.payload || null
        });
    }
});

app.get('/api/vouchers/hubble/products/:productId', async (req, res) => {
    const productId = String(req.params?.productId || '').trim();
    if (!productId) {
        return res.status(400).json({ success: false, message: 'productId is required' });
    }

    try {
        const { payload, requestId } = await fetchHubbleProductById(productId);
        return res.json({ success: true, requestId, product: payload });
    } catch (error) {
        return res.status(error.statusCode || 500).json({
            success: false,
            message: 'Failed to fetch Hubble product',
            error: error.message,
            requestId: error.requestId || null,
            details: error.payload || null
        });
    }
});

app.post('/api/vouchers/hubble/wallet-balance', async (_req, res) => {
    try {
        const { payload, requestId } = await fetchHubbleWalletBalance();
        return res.json({ success: true, requestId, balance: Number(payload?.balance || 0) });
    } catch (error) {
        return res.status(error.statusCode || 500).json({
            success: false,
            message: 'Failed to fetch Hubble wallet balance',
            error: error.message,
            requestId: error.requestId || null,
            details: error.payload || null
        });
    }
});

app.post('/api/loan-journey/send-sanction-email', async (req, res) => {
    const loanId = String(req.body?.loanId || '').trim();
    if (!loanId) {
        return res.status(400).json({ success: false, message: 'loanId is required' });
    }

    try {
        console.log('[SANCTION_EMAIL] Send requested', { loanId });
        const row = await attemptSanctionEmailForLoan(loanId);

        console.log('[SANCTION_EMAIL] Sent successfully', { loanId, email: row.email });
        return res.json({ success: true, message: 'Sanction letter sent to client email' });
    } catch (error) {
        const existing = await db.query(
            `SELECT attempt_count
             FROM sanction_email_retry_jobs
             WHERE loan_id = ?
             LIMIT 1`,
            [loanId]
        );
        const schedule = await scheduleSanctionEmailRetry(
            loanId,
            error.message,
            Number(existing[0]?.attempt_count || 0)
        );
        console.error('[SANCTION_EMAIL] Send failed', {
            loanId,
            error: error.message,
            retryStatus: schedule.status,
            retryInMins: schedule.delayMins,
            retryAttempt: schedule.nextAttemptCount
        });
        return res.status(202).json({
            success: false,
            message: schedule.status === 'FAILED'
                ? 'Sanction letter failed and retry limit reached'
                : 'Sanction letter failed; auto-retry has been scheduled',
            error: error.message,
            retryScheduled: schedule.status === 'PENDING',
            retryStatus: schedule.status,
            nextRetryInMinutes: schedule.delayMins,
            retryAttempt: schedule.nextAttemptCount
        });
    }
});

app.post('/api/loan-journey/send-voucher', async (req, res) => {
    const loanId = String(req.body?.loanId || '').trim();
    const productId = String(req.body?.productId || '').trim();
    const amount = Number(req.body?.amount || 0);
    const denominationDetails = Array.isArray(req.body?.denominationDetails) ? req.body.denominationDetails : [];
    const referenceId = String(req.body?.referenceId || '').trim() || null;
    const markAsDisbursed = req.body?.markAsDisbursed === true;
    const customerDetailsInput = req.body?.customerDetails && typeof req.body.customerDetails === 'object'
        ? req.body.customerDetails
        : null;
    const recipientDetailsInput = req.body?.recipientDetails && typeof req.body.recipientDetails === 'object'
        ? req.body.recipientDetails
        : null;

    if (!loanId || !productId) {
        return res.status(400).json({ success: false, message: 'loanId and productId are required' });
    }
    if (!amount || amount <= 0) {
        return res.status(400).json({ success: false, message: 'Valid amount is required' });
    }
    if (!denominationDetails.length) {
        return res.status(400).json({ success: false, message: 'At least one denomination detail is required' });
    }

    try {
        const existingVoucherOrder = await getVoucherOrderByLoanId(loanId);
        if (existingVoucherOrder && ['PENDING', 'PROCESSING', 'SUCCESS'].includes(normalizeVoucherOrderStatus(existingVoucherOrder.status))) {
            return res.status(409).json({
                success: false,
                message: 'Voucher order already exists for this loan',
                voucherOrder: existingVoucherOrder
            });
        }

        const loanRows = await db.query(
            `SELECT loan_id, user_id, mobile_number, email, customer_name, stage
             FROM loan_journeys
             WHERE loan_id = ?
             LIMIT 1`,
            [loanId]
        );
        if (!loanRows.length) {
            return res.status(404).json({ success: false, message: 'Loan not found' });
        }

        const loan = loanRows[0];
        if (!EMAIL_REGEX.test(String(loan.email || '').trim().toLowerCase())) {
            return res.status(400).json({ success: false, message: 'Loan email is missing or invalid' });
        }

        const customerDetails = {
            name: String(customerDetailsInput?.name || loan.customer_name || 'Customer').trim(),
            phoneNumber: String(customerDetailsInput?.phoneNumber || loan.mobile_number || '').trim(),
            email: String(customerDetailsInput?.email || loan.email || '').trim().toLowerCase()
        };
        let productTitle = null;
        try {
            const productResponse = await fetchHubbleProductById(productId);
            productTitle = String(productResponse?.payload?.title || '').trim() || null;
        } catch (productError) {
            console.warn('[HUBBLE_VOUCHER] Product lookup failed, continuing with productId only', {
                productId,
                error: productError.message
            });
        }
        const recipientDetails = recipientDetailsInput ? {
            name: String(recipientDetailsInput.name || customerDetails.name || '').trim(),
            phoneNumber: String(recipientDetailsInput.phoneNumber || customerDetails.phoneNumber || '').trim()
        } : null;

        const voucherOrder = await placeHubbleVoucherOrder({
            loan,
            productId,
            productTitle,
            amount,
            denominationDetails,
            recipientDetails,
            customerDetails,
            referenceId
        });

        if (markAsDisbursed) {
            await db.execute(
                `UPDATE loan_journeys
                 SET stage = 'DISBURSED'
                 WHERE loan_id = ?`,
                [loanId]
            );
        }

        return res.json({
            success: true,
            message: normalizeVoucherOrderStatus(voucherOrder?.status) === 'SUCCESS'
                ? 'Voucher generated and emailed successfully'
                : 'Voucher order placed successfully',
            voucherOrder
        });
    } catch (error) {
        return res.status(error.statusCode || 500).json({
            success: false,
            message: 'Failed to place Hubble voucher order',
            error: error.message,
            requestId: error.requestId || null,
            details: error.payload || null
        });
    }
});

app.get('/api/loan-journey/voucher-order/:loanId', async (req, res) => {
    const loanId = String(req.params?.loanId || '').trim();
    if (!loanId) {
        return res.status(400).json({ success: false, message: 'loanId is required' });
    }

    try {
        const voucherOrder = await getVoucherOrderByLoanId(loanId);
        if (!voucherOrder) {
            return res.status(404).json({ success: false, message: 'Voucher order not found' });
        }
        return res.json({ success: true, voucherOrder });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Failed to fetch voucher order', error: error.message });
    }
});

app.post('/api/webhooks/hubble/order-status', async (req, res) => {
    const orderId = String(req.body?.id || '').trim();
    const status = normalizeVoucherOrderStatus(req.body?.status);
    if (!orderId) {
        return res.status(400).json({ success: false, message: 'order id is required' });
    }

    try {
        const voucherOrder = await getVoucherOrderByHubbleOrderId(orderId);
        const verification = await verifyAndLogHubbleWebhook(req, {
            eventType: 'ORDER_REACHED_TERMINAL_STATE',
            hubbleOrderId: orderId,
            referenceId: voucherOrder?.reference_id || null,
            status
        });
        if (!verification.ok) {
            return res.status(verification.httpStatus).json({ success: false, message: verification.message });
        }
        if (!voucherOrder) {
            return res.status(404).json({ success: false, message: 'Voucher order not found' });
        }

        if (status === 'SUCCESS') {
            const { payload, requestId } = await fetchHubbleOrderByReference(voucherOrder.reference_id);
            await syncVoucherOrderFromHubble({
                voucherOrder,
                payload,
                requestId,
                productTitle: voucherOrder.product_title
            });
        } else {
            await updateVoucherOrderState(voucherOrder.reference_id, {
                hubbleOrderId: orderId,
                requestId: createRequestTrackingId('hubble_webhook'),
                productTitle: voucherOrder.product_title,
                status,
                vouchers: [],
                responsePayload: req.body || {},
                nextPollAt: null,
                lastPolledAt: new Date(),
                pollAttemptCount: Number(voucherOrder.poll_attempt_count || 0)
            });
        }

        return res.json({ success: true, message: 'Webhook processed' });
    } catch (error) {
        return res.status(error.statusCode || 500).json({
            success: false,
            message: 'Failed to process Hubble webhook',
            error: error.message
        });
    }
});

app.post('/api/webhooks/hubble/brand-updated', async (req, res) => {
    const productId = String(req.body?.id || '').trim();
    const status = String(req.body?.status || '').trim() || 'RECEIVED';
    if (!productId) {
        return res.status(400).json({ success: false, message: 'product id is required' });
    }

    try {
        const verification = await verifyAndLogHubbleWebhook(req, {
            eventType: 'BRAND_UPDATED',
            referenceId: productId,
            status
        });
        if (!verification.ok) {
            return res.status(verification.httpStatus).json({ success: false, message: verification.message });
        }

        await upsertHubbleBrandUpdate(req.body || {});
        return res.json({ success: true, message: 'Brand update webhook processed' });
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: 'Failed to process Hubble brand update webhook',
            error: error.message
        });
    }
});

app.post('/api/webhooks/hubble/wallet-low-balance', async (req, res) => {
    const balance = req.body?.balance;
    const threshold = req.body?.threshold;

    try {
        const verification = await verifyAndLogHubbleWebhook(req, {
            eventType: 'WALLET_LOW_BALANCE',
            status: 'RECEIVED'
        });
        if (!verification.ok) {
            return res.status(verification.httpStatus).json({ success: false, message: verification.message });
        }

        await insertHubbleWalletAlert(req.body || {});
        return res.json({
            success: true,
            message: 'Wallet low balance webhook processed',
            balance: balance == null ? null : Number(balance),
            threshold: threshold == null ? null : Number(threshold)
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: 'Failed to process Hubble wallet low balance webhook',
            error: error.message
        });
    }
});

// 3. Login Route (OTP Verification)
app.post('/api/login', async (req, res) => {
    const { mobile, otp } = req.body;
    if (!mobile || !otp) return res.status(400).json({ message: 'Mobile and OTP are required' });
    const normalizedLoginMobile = normalizeMobileForComparison(mobile);
    const ip = getClientIp(req) || 'unknown';
    const loginRateKey = `login-rate:${ip}:${mobile}`;
    const loginRate = hitRateLimit(
        loginRateKey,
        getConfiguredRateLimitNumber('loginAttemptMax'),
        getConfiguredRateLimitNumber('loginAttemptWindowMs')
    );
    if (loginRate.blocked) {
        return res.status(429).json({ success: false, message: `Too many login attempts. Retry in ${loginRate.retryAfterSec}s.` });
    }
    const loginLockKey = `login-lock:${ip}:${mobile}`;
    const loginLock = getLockState(loginLockKey);
    if (loginLock.locked) {
        return res.status(429).json({ success: false, message: `OTP login temporarily locked. Retry in ${loginLock.retryAfterSec}s.` });
    }

    try {
        const sqlSearch = `SELECT * FROM otps WHERE mobile_number = ? AND otp_code = ? AND is_used = FALSE AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1`;
        const results = await db.query(sqlSearch, [mobile, otp]);

        if (results.length === 0) {
            noteAuthFailure(
                loginLockKey,
                getConfiguredRateLimitNumber('authLockMaxFailures'),
                getConfiguredRateLimitNumber('authLockWindowMs')
            );
            const lock = getLockState(loginLockKey);
            if (lock.locked) {
                return res.status(429).json({ success: false, message: `OTP login temporarily locked. Retry in ${lock.retryAfterSec}s.` });
            }
            return res.status(401).json({ success: false, message: 'Invalid or expired OTP' });
        }

        // Mark OTP as used
        await db.execute('UPDATE otps SET is_used = TRUE WHERE id = ?', [results[0].id]);
        clearAuthFailures(loginLockKey);

        const panNumber = req.body.pan ? normalizePan(req.body.pan) : null;
        const location = req.body.location || null;
        let panVerification = null;
        let panUser = null;
        let mobileUser = null;

        if (panNumber) {
            const panUserRows = await db.query(`SELECT * FROM users WHERE pan_number = ? ORDER BY id ASC LIMIT 1`, [panNumber]);
            panUser = panUserRows[0] || null;
        }

        const mobileUserRows = await db.query(`SELECT * FROM users WHERE mobile_number = ? ORDER BY id ASC LIMIT 1`, [mobile]);
        mobileUser = mobileUserRows[0] || null;

        if (panNumber) {
            if (!PAN_REGEX.test(panNumber)) {
                return res.status(400).json({ success: false, message: 'Invalid PAN format' });
            }

            if (panUser && normalizeMobileForComparison(panUser.mobile_number) !== normalizedLoginMobile) {
                return res.status(400).json({
                    success: false,
                    message: PAN_MOBILE_MISMATCH_MESSAGE
                });
            }

            if (mobileUser && mobileUser.pan_number && normalizePan(mobileUser.pan_number) !== panNumber) {
                return res.status(400).json({
                    success: false,
                    message: 'This mobile number is already linked with another PAN. Please provide the same contact number from which this PAN number is linked.'
                });
            }

            if (panUser && mobileUser && panUser.id !== mobileUser.id) {
                return res.status(400).json({
                    success: false,
                    message: PAN_MOBILE_MISMATCH_MESSAGE
                });
            }

            panVerification = await getSavedPanVerification(
                panNumber,
                panUser?.id || mobileUser?.id || null,
                mobile
            );
            if (!panVerification) {
                const cachedPanVerification = await getSavedPanVerification(panNumber);
                const cachedPanMobile = extractPanLinkedMobile(cachedPanVerification);
                if (!cachedPanMobile || cachedPanMobile === normalizedLoginMobile) {
                    panVerification = cachedPanVerification;
                }
            }
            if (!panVerification) {
                panVerification = await verifyPanWithDigitap(panNumber, mobile);
            }
            if (!panVerification.isValid) {
                return res.status(400).json({
                    success: false,
                    message: 'PAN verification failed. Please enter a valid PAN.',
                    panCheck: panVerification.responseJson || null
                });
            }

            const panLinkedMobile = extractPanLinkedMobile(panVerification);
            if (panLinkedMobile && panLinkedMobile !== normalizedLoginMobile) {
                return res.status(400).json({
                    success: false,
                    message: PAN_MOBILE_MISMATCH_MESSAGE
                });
            }
        }

        const verifiedName = buildVerifiedFullName(panVerification?.responseJson?.result);
        const targetUser = panUser || mobileUser || null;

        if (targetUser) {
            // Existing User: Update PAN and Location if provided
            const updateFields = [];
            const updateValues = [];
            if (panNumber) { updateFields.push('pan_number = ?'); updateValues.push(panNumber); }
            if (location) { updateFields.push('registration_location = ?'); updateValues.push(location); }
            if (verifiedName) { updateFields.push('full_name = ?'); updateValues.push(verifiedName); }

            if (updateFields.length > 0) {
                const fieldMap = {};
                updateFields.forEach((field, index) => {
                    const normalizedField = String(field || '').split('=')[0].trim();
                    fieldMap[normalizedField] = updateValues[index];
                });
                await updateUserRecordSafely(targetUser.id, fieldMap, {
                    req,
                    reason: 'OTP login existing-user update',
                    requestPayload: {
                        mobile,
                        hasPanNumber: Boolean(panNumber),
                        location,
                        verifiedName
                    }
                });
            }

            if (panVerification && !panVerification.fromCache) {
                const panResult = panVerification.responseJson.result || {};
                await db.execute(
                    `INSERT INTO pan_details 
                    (user_id, mobile_number, pan, pan_type, fullname, first_name, middle_name, last_name, gender, aadhaar_number, aadhaar_linked, dob, mobile, email, address_json, api_result_code, request_id, client_ref_num, response_payload)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        targetUser.id,
                        mobile,
                        panNumber,
                        panResult.pan_type || null,
                        panResult.fullname || null,
                        panResult.first_name || null,
                        panResult.middle_name || null,
                        panResult.last_name || null,
                        panResult.gender || null,
                        panResult.aadhaar_number || null,
                        typeof panResult.aadhaar_linked === 'boolean' ? panResult.aadhaar_linked : null,
                        panResult.dob || null,
                        panResult.mobile || null,
                        panResult.email || null,
                        JSON.stringify(panResult.address || {}),
                        panVerification.responseJson.result_code || null,
                        panVerification.responseJson.request_id || null,
                        panVerification.responseJson.client_ref_num || panVerification.clientRefNum,
                        JSON.stringify(panVerification.responseJson)
                    ]
                );
            }

            let creditReport = null;
            if (panVerification && panNumber) {
                try {
                    creditReport = await fetchAndStoreCrifCreditReport({
                        userId: targetUser.id,
                        mobile,
                        panNumber,
                        panData: panVerification.responseJson.result || {}
                    });
                } catch (creditError) {
                    console.error('CRIF bureau fetch failed for existing user:', creditError.message);
                }
            }
            if (creditReport?.bureauMobiles?.length && !creditReport.bureauMobiles.includes(normalizedLoginMobile)) {
                return res.status(400).json({
                    success: false,
                    message: PAN_MOBILE_MISMATCH_MESSAGE
                });
            }
            const breConfig = await getBreRuleConfigFromDb();
            const breInput = {
                ...(creditReport || {}),
                dateOfBirth: panVerification?.dob || panVerification?.responseJson?.result?.dob || null
            };
            const offerDecision = evaluateOfferFromCreditReport(breInput, breConfig);
            if (offerDecision.ruleCode === 'AGE_ABOVE_LIMIT') {
                return res.status(400).json({
                    success: false,
                    message: 'Your age is above the limit',
                    offerRule: offerDecision
                });
            }
            const offeredAmount = Number(offerDecision.amount || PRE_APPROVED_LOAN_AMOUNT);

            const updatedUser = {
                ...targetUser,
                full_name: verifiedName || targetUser.full_name,
                pan_number: panNumber || targetUser.pan_number,
                loan_target: offeredAmount,
                cibil_score: creditReport?.creditScore ?? null,
                credit_report: creditReport || null
            };

            res.json({
                success: true,
                message: `Congratulations ${updatedUser.full_name}, you are eligible for up to ₹${offeredAmount.toLocaleString('en-IN')} pre-approved loan`,
                user: updatedUser,
                offeredAmount,
                offerRule: offerDecision,
                isNewUser: false
            });
        } else {
            let creditReport = null;
            if (panVerification && panNumber) {
                try {
                    creditReport = await fetchAndStoreCrifCreditReport({
                        userId: null,
                        mobile,
                        panNumber,
                        panData: panVerification.responseJson.result || {}
                    });
                } catch (creditError) {
                    console.error('CRIF bureau fetch failed for new user:', creditError.message);
                }
            }
            if (creditReport?.bureauMobiles?.length && !creditReport.bureauMobiles.includes(normalizedLoginMobile)) {
                return res.status(400).json({
                    success: false,
                    message: PAN_MOBILE_MISMATCH_MESSAGE
                });
            }

            // New User: Create them only after PAN/mobile checks pass
            const leadResults = await db.query(`SELECT * FROM leads WHERE mobile_number = ?`, [mobile]);
            const fullName = verifiedName || ((leadResults.length > 0 && leadResults[0].full_name) ? leadResults[0].full_name : 'New User');

            const resolvedKioskId = await resolveKioskId(process.env.REACT_APP_KIOSK_ID || req.body.kioskId || null);
            const insertSql = `INSERT INTO users (full_name, mobile_number, pan_number, registered_at_kiosk_id, registration_location) VALUES (?, ?, ?, ?, ?)`;
            const insertResult = await db.execute(insertSql, [fullName, mobile, panNumber, resolvedKioskId, location]);

            if (panVerification && !panVerification.fromCache) {
                const panResult = panVerification.responseJson.result || {};
                await db.execute(
                    `INSERT INTO pan_details 
                    (user_id, mobile_number, pan, pan_type, fullname, first_name, middle_name, last_name, gender, aadhaar_number, aadhaar_linked, dob, mobile, email, address_json, api_result_code, request_id, client_ref_num, response_payload)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        insertResult.insertId,
                        mobile,
                        panNumber,
                        panResult.pan_type || null,
                        panResult.fullname || null,
                        panResult.first_name || null,
                        panResult.middle_name || null,
                        panResult.last_name || null,
                        panResult.gender || null,
                        panResult.aadhaar_number || null,
                        typeof panResult.aadhaar_linked === 'boolean' ? panResult.aadhaar_linked : null,
                        panResult.dob || null,
                        panResult.mobile || null,
                        panResult.email || null,
                        JSON.stringify(panResult.address || {}),
                        panVerification.responseJson.result_code || null,
                        panVerification.responseJson.request_id || null,
                        panVerification.responseJson.client_ref_num || panVerification.clientRefNum,
                        JSON.stringify(panVerification.responseJson)
                    ]
                );
            }
            const breConfig = await getBreRuleConfigFromDb();
            const breInput = {
                ...(creditReport || {}),
                dateOfBirth: panVerification?.dob || panVerification?.responseJson?.result?.dob || null
            };
            const offerDecision = evaluateOfferFromCreditReport(breInput, breConfig);
            if (offerDecision.ruleCode === 'AGE_ABOVE_LIMIT') {
                return res.status(400).json({
                    success: false,
                    message: 'Your age is above the limit',
                    offerRule: offerDecision
                });
            }
            const offeredAmount = Number(offerDecision.amount || PRE_APPROVED_LOAN_AMOUNT);

            const newUser = {
                id: insertResult.insertId,
                full_name: fullName,
                mobile_number: mobile,
                profile_pic_url: null,
                pan_number: panNumber,
                loan_target: offeredAmount,
                cibil_score: creditReport?.creditScore ?? null,
                credit_report: creditReport || null
            };

            res.json({
                success: true,
                message: `Congratulations ${fullName}, you are eligible for up to ₹${offeredAmount.toLocaleString('en-IN')} pre-approved loan`,
                user: newUser,
                offeredAmount,
                offerRule: offerDecision,
                isNewUser: true
            });
        }

    } catch (error) {
        res.status(500).json({ success: false, error: 'Database error', details: error.message });
    }
});

// 4. Check Eligibility Route
app.post('/api/check-eligibility', async (req, res) => {
    const { userId, aadhaar, pan, mobile } = req.body;
    try {
        const panNumber = normalizePan(pan || '');
        if (!panNumber) {
            return res.status(400).json({ success: false, message: 'PAN is required' });
        }

        const panRows = await db.query(
            `SELECT *
             FROM pan_details
             WHERE user_id = ? OR pan = ?
             ORDER BY verified_at DESC, id DESC
             LIMIT 1`,
            [userId || null, panNumber]
        );
        let panData = panRows[0] || {};
        if (!panRows.length) {
            const panVerification = await verifyPanWithDigitap(panNumber, mobile);
            if (!panVerification.isValid) {
                return res.status(400).json({
                    success: false,
                    message: 'PAN verification failed before CRIF check',
                    panCheck: panVerification.responseJson || null
                });
            }
            panData = panVerification.responseJson.result || {};
        }
        const creditReport = await fetchAndStoreCrifCreditReport({
            userId: userId || null,
            mobile: String(mobile || panData.mobile_number || panData.mobile || '').trim(),
            panNumber,
            panData,
            aadhaar
        });
        const breConfig = await getBreRuleConfigFromDb();
        const breInput = {
            ...(creditReport || {}),
            dateOfBirth: panData?.dob || null
        };
        const offerDecision = evaluateOfferFromCreditReport(breInput, breConfig);
        if (offerDecision.ruleCode === 'AGE_ABOVE_LIMIT') {
            return res.status(400).json({
                success: false,
                message: 'Your age is above the limit',
                offerRule: offerDecision
            });
        }
        const cibilScore = creditReport?.creditScore ?? null;
        const isEligible = Number.isFinite(cibilScore) ? cibilScore > 700 : false;
        const offeredAmount = Number(offerDecision.amount || PRE_APPROVED_LOAN_AMOUNT);

        res.json({
            success: true,
            message: creditReport?.fromCache ? 'Eligibility loaded from recent bureau report' : 'Eligibility checked via CRIF',
            cibil: cibilScore,
            isEligible,
            offeredAmount,
            offerRule: offerDecision,
            inquiryRefNo: creditReport?.inquiryRefNo || null,
            bureauStatus: creditReport?.bureauStatus || null,
            applicantName: creditReport?.applicantName || null,
            creditReport
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// 5. Apply Loan Route
app.post('/api/apply-loan', async (req, res) => {
    const { userId, kioskId, amount, interest, tenure, bankName } = req.body;
    try {
        const normalizedUserId = Number(userId);
        if (!Number.isFinite(normalizedUserId)) {
            return res.status(400).json({ success: false, message: 'Valid userId is required' });
        }

        const activeLoans = await db.query(
            `SELECT lj.loan_id, lj.repayment_date,
                    COALESCE(lj.total_repayment_amount, lj.sanctioned_amount, 0) AS total_repayment_amount,
                    COALESCE(payments.total_paid, 0) AS total_paid
             FROM loan_journeys lj
             LEFT JOIN (
                 SELECT loan_id, SUM(CASE WHEN status = 'SUCCESS' THEN amount ELSE 0 END) AS total_paid
                 FROM payment_transactions
                 GROUP BY loan_id
             ) payments ON payments.loan_id = lj.loan_id
             WHERE lj.user_id = ?
               AND lj.stage IN ('SUMMARY_CONFIRMED', 'DISBURSEMENT_READY', 'DISBURSED')
               AND COALESCE(lj.total_repayment_amount, lj.sanctioned_amount, 0) > COALESCE(payments.total_paid, 0)
             ORDER BY lj.created_at DESC, lj.id DESC
             LIMIT 1`,
            [normalizedUserId]
        );

        if (activeLoans.length) {
            const activeLoan = activeLoans[0];
            return res.status(409).json({
                success: false,
                message: 'You already have a running loan. Please clear your current loan first before applying for a new one.',
                activeLoan: {
                    loanId: activeLoan.loan_id,
                    repaymentDate: activeLoan.repayment_date || null,
                    pendingAmount: Math.max(
                        0,
                        Number(activeLoan.total_repayment_amount || 0) - Number(activeLoan.total_paid || 0)
                    )
                }
            });
        }

        const resolvedKioskId = await resolveKioskId(kioskId);
        const sql = `INSERT INTO loan_applications (user_id, initiated_at_kiosk_id, loan_amount, interest_rate, tenure_months, bank_name) VALUES (?, ?, ?, ?, ?, ?)`;
        const result = await db.execute(sql, [normalizedUserId, resolvedKioskId, amount, interest, tenure, bankName]);
        res.status(201).json({ success: true, message: 'Loan application submitted', applicationId: result.insertId });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// 6. Proxy S3 Images (Fixes 403 Forbidden on direct S3 links)
app.get('/api/view-image', async (req, res) => {
    if (!s3Enabled || !s3) {
        return res.status(503).send('S3 is not configured');
    }
    const { key } = req.query;
    if (!key) return res.status(400).send('Key is required');

    try {
        const { GetObjectCommand } = require('@aws-sdk/client-s3');
        const command = new GetObjectCommand({
            Bucket: process.env.AWS_S3_BUCKET,
            Key: key
        });
        const response = await s3.send(command);
        res.setHeader('Content-Type', response.ContentType || 'image/png');
        response.Body.pipe(res);
    } catch (err) {
        console.error('S3 Proxy Error:', err.message);
        res.status(404).send('Image not found');
    }
});

// Local upload file proxy (works with /api rewrite on Vercel).
app.get(/^\/api\/uploads\/(.+)$/, (req, res) => {
    const requestedPath = decodeURIComponent(req.params[0] || '').replace(/^\/+/, '');
    if (!requestedPath) return res.status(400).send('Filename is required');
    const fullPath = path.resolve(uploadDir, requestedPath);
    const safeRoot = path.resolve(uploadDir);
    if (!fullPath.startsWith(safeRoot)) {
        return res.status(400).send('Invalid file path');
    }
    res.sendFile(fullPath, (err) => {
        if (err) {
            console.error('Local Upload Read Error:', err.message);
            if (!res.headersSent) res.status(404).send('File not found');
        }
    });
});

app.post('/api/face-match/selfie-vs-aadhaar', async (req, res) => {
    const userId = req.body?.userId ? Number(req.body.userId) : null;
    const mobile = String(req.body?.mobile || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const aadhaarRequestId = String(req.body?.aadhaarRequestId || '').trim();
    const selfieUrl = String(req.body?.selfieUrl || '').trim();

    if (!FACE_MATCH_ENABLED) {
        return res.status(503).json({ success: false, matched: false, message: 'Face match is disabled' });
    }
    if (!selfieUrl) {
        return res.status(400).json({ success: false, matched: false, message: 'Selfie image URL is required' });
    }

    const requestPayload = {
        userId: Number.isFinite(userId) ? userId : null,
        mobile: mobile || null,
        email: email || null,
        aadhaarRequestId: aadhaarRequestId || null,
        selfieUrl
    };

    try {
        const eAadhaarRow = await findLatestEAadhaarVerification({ requestId: aadhaarRequestId, userId, mobile, email });
        if (!eAadhaarRow) {
            await insertFaceMatchLog({
                userId,
                mobile,
                email,
                aadhaarRequestId,
                selfieImageUrl: selfieUrl,
                matchStatus: 'AADHAAR_NOT_FOUND',
                reason: 'Aadhaar verification record not found',
                requestPayload
            });
            return res.status(404).json({ success: false, matched: false, message: 'Aadhaar image not found. Please complete Aadhaar verification again.' });
        }

        const aadhaarImageUrl = String(eAadhaarRow.aadhaar_jpeg_url || eAadhaarRow.photo_url || '').trim();
        if (!aadhaarImageUrl) {
            await insertFaceMatchLog({
                userId,
                mobile,
                email,
                aadhaarRequestId: eAadhaarRow.request_id || aadhaarRequestId,
                selfieImageUrl: selfieUrl,
                matchStatus: 'AADHAAR_IMAGE_MISSING',
                reason: 'Aadhaar image URL is missing',
                requestPayload
            });
            return res.status(404).json({ success: false, matched: false, message: 'Aadhaar image is not available for face match.' });
        }

        const [selfieBytes, aadhaarBytes] = await Promise.all([
            loadImageBufferFromStoredUrl(selfieUrl),
            loadImageBufferFromStoredUrl(aadhaarImageUrl)
        ]);
        const responsePayload = await callAwsRekognitionCompareFaces({
            sourceBytes: selfieBytes,
            targetBytes: aadhaarBytes,
            similarityThreshold: FACE_MATCH_SIMILARITY_THRESHOLD
        });
        const bestMatch = Array.isArray(responsePayload?.FaceMatches) && responsePayload.FaceMatches.length
            ? responsePayload.FaceMatches[0]
            : null;
        const similarity = bestMatch?.Similarity != null ? Number(bestMatch.Similarity) : 0;
        const matched = similarity >= FACE_MATCH_SIMILARITY_THRESHOLD;
        const message = matched
            ? 'Face match successful'
            : 'Selfie does not match the Aadhaar photo. Please capture a clear selfie of the same person.';

        const promotionResult = matched
            ? await promoteSelfieToPermanentStorage({
                selfieUrl,
                mobile: mobile || eAadhaarRow.mobile_number || '',
                userId
            })
            : { finalUrl: selfieUrl, promoted: false };

        const insertResult = await insertFaceMatchLog({
            userId,
            mobile,
            email,
            aadhaarRequestId: eAadhaarRow.request_id || aadhaarRequestId,
            aadhaarImageUrl,
            selfieImageUrl: promotionResult.finalUrl || selfieUrl,
            similarityScore: similarity,
            thresholdScore: FACE_MATCH_SIMILARITY_THRESHOLD,
            matchStatus: matched ? 'MATCHED' : 'MISMATCH',
            reason: matched ? 'Face matched successfully' : 'Similarity below threshold',
            requestPayload,
            responsePayload
        });

        return res.status(matched ? 200 : 422).json({
            success: matched,
            matched,
            similarity,
            threshold: FACE_MATCH_SIMILARITY_THRESHOLD,
            faceMatchLogId: insertResult?.insertId || null,
            aadhaarRequestId: eAadhaarRow.request_id || aadhaarRequestId || null,
            aadhaarImageUrl,
            selfieUrl: promotionResult.finalUrl || selfieUrl,
            promotedSelfieUrl: promotionResult.promoted ? promotionResult.finalUrl : null,
            message
        });
    } catch (error) {
        console.error('Face Match Error:', error.message, error.payload || null);
        try {
            await insertFaceMatchLog({
                userId,
                mobile,
                email,
                aadhaarRequestId,
                selfieImageUrl: selfieUrl,
                matchStatus: 'ERROR',
                reason: error.message,
                requestPayload,
                responsePayload: error.payload || { message: error.message }
            });
        } catch (logError) {
            console.error('Face Match Log Error:', logError.message);
        }
        const statusCode = Number(error.statusCode || 500);
        const clientStatus = statusCode >= 400 && statusCode < 500 ? 422 : 500;
        return res.status(clientStatus).json({
            success: false,
            matched: false,
            message: `Face match failed: ${error.message}`,
            error: error.payload || null
        });
    }
});

// 7. Upload Document Route (Salary Slips, Photos)
app.post('/api/upload-temp-selfie', localUpload.single('document'), async (req, res) => {
    const userId = req.body?.userId ? Number(req.body.userId) : null;
    try {
        if (!req.file) throw new Error('No file uploaded');
        const baseUrl = process.env.VERCEL ? '' : `http://localhost:${port}`;
        const filePath = buildStoredFileUrl(req.file, baseUrl);

        res.status(201).json({
            success: true,
            message: 'Selfie stored in temporary local storage',
            url: filePath,
            storage: 'local-temp',
            userId: Number.isFinite(userId) ? userId : null
        });
    } catch (error) {
        console.error('Temporary Selfie Upload Error:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/upload-document', upload.single('document'), async (req, res) => {
    const { applicationId, documentType, userId } = req.body;
    try {
        if (!req.file) throw new Error('No file uploaded');

        // Use the proxy URL instead of a direct S3 link to avoid 403 Forbidden
        const baseUrl = process.env.VERCEL ? '' : `http://localhost:${port}`;
        const filePath = buildStoredFileUrl(req.file, baseUrl);

        // 1. Record in documents table
        let documentId = null;
        if (applicationId && applicationId !== 'null') {
            const sql = `INSERT INTO documents (application_id, document_type, file_path) VALUES (?, ?, ?)`;
            const result = await db.execute(sql, [applicationId, documentType, filePath]);
            documentId = result.insertId;
        }

        // 2. If LIVE_PHOTO, update profile pic only if user has no existing profile photo.
        let profilePicUpdated = false;
        if (documentType === 'LIVE_PHOTO' && userId) {
            const existingUser = await db.query('SELECT profile_pic_url FROM users WHERE id = ? LIMIT 1', [userId]);
            const hasProfilePic = Boolean(existingUser?.[0]?.profile_pic_url);
            if (!hasProfilePic) {
                await db.execute('UPDATE users SET profile_pic_url = ? WHERE id = ?', [filePath, userId]);
                profilePicUpdated = true;
            }
        }

        res.status(201).json({
            success: true,
            message: documentType === 'LIVE_PHOTO'
                ? (profilePicUpdated ? 'Profile picture updated' : 'Selfie uploaded')
                : (s3Enabled ? 'Document uploaded to cloud' : 'Document uploaded to local storage'),
            documentId,
            url: filePath,
            profilePicUpdated
        });
    } catch (error) {
        console.error('Upload Error:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});


// Global Error Handler
app.use((err, req, res, next) => {
    console.error('SERVER FATAL ERROR:', err.stack);
    res.status(500).json({
        success: false,
        message: 'A critical server error occurred',
        error: err.message
    });
});

if (!process.env.VERCEL) {
app.listen(port, () => {
        console.log(`Server running on port ${port}`);
        console.log(`[SYSTEM] daily file logging enabled at ${getLogFilePathForToday()}`);
        console.log('[OTP] event logging enabled');
});
}

module.exports = app;
