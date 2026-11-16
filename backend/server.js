const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const helmet = require('helmet');
const db = require('./db');
const multer = require('multer');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const nodemailer = require('nodemailer');
const { loadEnv } = require('./loadEnv');
const { DEFAULT_OFFER_RULE_CONFIG, evaluateOfferFromCreditReport } = require('./businessRules/offerRuleEngine');
const { ENGINE_VERSIONS, DEFAULT_ACTIVE_ENGINE_VERSION, DEFAULT_SHADOW_ENGINE_VERSION, buildFinncubeUnderwritingSnapshot, FINNCUBE_RULE_SCHEMA_V3, buildSalaryRejectionMessage, evaluateEligibilityDecision, getFriendlyDecisionReason, normalizeEngineVersion } = require('./businessRules/eligibilityRuleEngine');
const { extractRawTradelines } = require('./services/paydaySignals');
const { extractCrifScoreStatus } = require('./services/crifScoreStatus');
const { capManualPassAmount } = require('./services/brePassCap');
const { analyzeAaSalaryDetailed, MIN_SALARY_CREDIT_AMOUNT, MAX_SALARY_LOOKBACK_MONTHS, SALARY_RECENCY_DAYS } = require('./businessRules/salaryRuleEngine');
const { getRecentCamsSalarySignal, deriveCrifUnderwritingSignals } = require('./services/underwritingSignals');
const { getCustomerLoanHistorySignals } = require('./services/loanHistorySignals');
const { createFaceMatchService } = require('./services/faceMatchService');
const { fetchAndStoreCrifCreditReport: fetchAndStoreCrifCreditReportService } = require('./services/crifService');
const { createAdminAccessTokenService } = require('./services/adminAccessTokenService');
const { createUserAccessTokenService } = require('./services/userAccessTokenService');
const { createRateLimitService } = require('./services/rateLimitService');
const { createWebhookSecurityService } = require('./services/webhookSecurityService');
const { createProviderClientService } = require('./services/providerClientService');
const { createSmsService } = require('./services/smsService');
const { createEmailService } = require('./services/emailService');
const { createEsignService } = require('./services/esignService');
const { createLoanLedgerService } = require('./services/loanLedgerService');
const { registerEligibilityRoutes } = require('./routes/eligibilityRoutes');
const { registerLoanRoutes } = require('./routes/loanRoutes');
const { registerBankVerificationRoutes } = require('./routes/bankVerificationRoutes');
const { registerDigilockerRoutes } = require('./routes/digilockerRoutes');
const { registerEsignRoutes } = require('./routes/esignRoutes');
const { registerMoneyoneRoutes } = require('./routes/moneyoneRoutes');
const { registerAuthRoutes } = require('./routes/authRoutes');
const { registerAdminRoutes } = require('./routes/adminRoutes');
const { registerSupportRoutes, buildAaSalaryNotFoundDecision } = require('./routes/supportRoutes');
const { registerMediaRoutes } = require('./routes/mediaRoutes');
const { registerVoucherRoutes } = require('./routes/voucherRoutes');
const { registerWebhookRoutes } = require('./routes/webhookRoutes');
const { registerPanBlacklistRoutes } = require('./routes/panBlacklistRoutes');

// finncube_v3 by default (see businessRules/eligibilityRuleEngine.js); BRE_ENGINE_VERSION=finncube_v2
// or legacy_v1 selects an older engine.
const ACTIVE_BRE_ENGINE_VERSION = normalizeEngineVersion(process.env.BRE_ENGINE_VERSION || DEFAULT_ACTIVE_ENGINE_VERSION);
console.info(`[BRE] active engine ${ACTIVE_BRE_ENGINE_VERSION}, shadow ${process.env.BRE_SHADOW_ENGINE_VERSION || DEFAULT_SHADOW_ENGINE_VERSION || 'none'}`);
const {
    logBankVerificationEvent,
    logBankVerificationDetails,
    insertBankVerificationLog: insertBankVerificationLogService,
    insertPennyDropLog: insertPennyDropLogService,
    getUserByMobile: getUserByMobileService
} = require('./services/bankVerificationService');
const {
    isWithinLast24Hours,
    getSimpleAaStatus,
    getLatestCamsSalaryProfile,
    getLatestCamsPushDataRecord,
    getStoredFinduitFiItems,
    validateAccountAgainstCamsProfile
} = require('./services/camsProfileService');
const { ensurePanBlacklistTable } = require('./services/panBlacklistService');
const { namesMatch: identityNamesMatch } = require('./services/identityNameMatch');

// Load env for local development. Vercel injects env vars at runtime.
loadEnv();

const insertBankVerificationLog = (req, details = {}) => insertBankVerificationLogService(req, details, { db, getClientIp });
const insertPennyDropLog = (req, details = {}) => insertPennyDropLogService(req, details, { db, getClientIp });
const getUserByMobile = (mobile) => getUserByMobileService(mobile, { db });

const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const PRE_APPROVED_LOAN_AMOUNT = 100000;
const GLOBAL_MAX_LOAN_AMOUNT = 100000;
const PROCESSING_FEE_RATE = 0.10;
const GST_ON_FEE_RATE = 0.18;
const requestContextStorage = new AsyncLocalStorage();
const logPersistenceStorage = new AsyncLocalStorage();
const USER_ACCESS_TOKEN_SECRET = String(process.env.USER_ACCESS_TOKEN_SECRET || process.env.JWT_SECRET || '').trim();
const USER_ACCESS_TOKEN_TTL_SECONDS = Math.max(60, Number(process.env.USER_ACCESS_TOKEN_TTL_SECONDS || 12 * 60 * 60));
const USER_SESSION_INACTIVITY_MS = Math.max(60 * 1000, Number(process.env.USER_SESSION_INACTIVITY_MINUTES || 10) * 60 * 1000);
const userAccessTokenService = createUserAccessTokenService({
    secret: USER_ACCESS_TOKEN_SECRET,
    expiresInSeconds: USER_ACCESS_TOKEN_TTL_SECONDS,
    inactivityLimitMs: USER_SESSION_INACTIVITY_MS
});
const ADMIN_ACCESS_TOKEN_SECRET = String(process.env.ADMIN_ACCESS_TOKEN_SECRET || process.env.USER_ACCESS_TOKEN_SECRET || process.env.JWT_SECRET || '').trim();
const ADMIN_ACCESS_TOKEN_TTL_SECONDS = Math.max(60, Number(process.env.ADMIN_ACCESS_TOKEN_TTL_SECONDS || 8 * 60 * 60));
const adminAccessTokenService = createAdminAccessTokenService({
    secret: ADMIN_ACCESS_TOKEN_SECRET,
    expiresInSeconds: ADMIN_ACCESS_TOKEN_TTL_SECONDS
});

function toProviderBoolean(value) {
    return Boolean(value);
}

function toProviderBooleanString(value) {
    return value ? 'true' : 'false';
}

function formatPayuAmount(amount) {
    const numeric = Number(amount || 0);
    return Number.isFinite(numeric) ? numeric.toFixed(2) : '0.00';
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

const SANCTION_LETTER_SMS_TEMPLATE = 'Dear Customer Please click the link below to download the sanction Letter. {#var#} Thanks Team Finncube';

function buildSanctionLetterSmsMessage(url) {
    const sanitizedUrl = String(url || '').trim();
    if (!sanitizedUrl) return SANCTION_LETTER_SMS_TEMPLATE;
    return SANCTION_LETTER_SMS_TEMPLATE.replace('{#var#}', sanitizedUrl);
}

function readSanctionLetterAssetDataUri(relativeFilePath, mimeType) {
    try {
        const absolutePath = path.join(__dirname, relativeFilePath);
        if (!fs.existsSync(absolutePath)) return '';
        const fileBuffer = fs.readFileSync(absolutePath);
        if (!fileBuffer || !fileBuffer.length) return '';
        return `data:${mimeType};base64,${fileBuffer.toString('base64')}`;
    } catch (error) {
        console.warn('[SANCTION_LETTER_ASSET] Failed to load asset', {
            relativeFilePath,
            error: error.message
        });
        return '';
    }
}

const SANCTION_LETTER_HEADER_LOGO_DATA_URI = readSanctionLetterAssetDataUri(
    'assets/sanction-letter/header-finncube-logo.jpeg',
    'image/jpeg'
);
const SANCTION_LETTER_FOOTER_BANNER_DATA_URI = readSanctionLetterAssetDataUri(
    'assets/sanction-letter/footer-banner.png',
    'image/png'
);
const SANCTION_LETTER_SIGNATURE_DATA_URI = readSanctionLetterAssetDataUri(
    'assets/sanction-letter/signature-mark.png',
    'image/png'
);

function buildSanctionLetterDocHtml({
    borrowerNameHtml,
    borrowerAddressHtml,
    borrowerMobileHtml,
    borrowerPanHtml,
    borrowerSignatureDataUri = null,
    borrowerSignatureSignedAtText = null,
    lenderNameHtml,
    brandNameHtml,
    supportEmailHtml,
    grievanceEmailHtml,
    grievanceOfficerNameHtml,
    grievanceOfficerAddressHtml,
    grievanceOfficerPhoneHtml,
    signatoryNameHtml,
    signatoryRoleHtml,
    loanIdHtml,
    sanctionDateText,
    amountWordsHtml,
    principalAmountText,
    processingFeeAmountText,
    gstAmountText,
    totalFeesText,
    netDisbursedAmountText,
    totalRepaymentAmountText,
    totalInterestChargeText,
    repaymentDateText,
    requestedTenureDays,
    aprText,
    docKfsRows,
    legalDefinitions,
    borrowerRepresentations,
    repaymentClauses,
    eventOfDefaultClauses,
    lenderRightsClauses,
    miscellaneousClauses,
    acceptedAt,
    headerLogoSrc = SANCTION_LETTER_HEADER_LOGO_DATA_URI,
    footerBannerSrc = SANCTION_LETTER_FOOTER_BANNER_DATA_URI,
    signatorySignatureSrc = SANCTION_LETTER_SIGNATURE_DATA_URI
}) {
    const parseAmountLike = (value) => {
        const normalized = String(value == null ? '' : value).replace(/[^0-9.]/g, '');
        const parsed = Number(normalized);
        return Number.isFinite(parsed) ? parsed : 0;
    };
    const principalAmountNumeric = parseAmountLike(principalAmountText);
    const processingFeeNumeric = parseAmountLike(processingFeeAmountText);
    const fallbackProcessingFeeNumeric = principalAmountNumeric > 0 ? Math.round(principalAmountNumeric * PROCESSING_FEE_RATE) : 0;
    const effectiveProcessingFeeNumeric = processingFeeNumeric > 0 ? processingFeeNumeric : fallbackProcessingFeeNumeric;
    const effectiveProcessingFeeAmountText = Number(effectiveProcessingFeeNumeric || 0).toLocaleString('en-IN', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
    });

    const resolvedHeaderLogoSrc = String(headerLogoSrc || '').trim();
    const resolvedFooterBannerSrc = String(footerBannerSrc || '').trim();
    const resolvedSignatorySignatureSrc = String(signatorySignatureSrc || '').trim();
    const hasHeaderLogo = Boolean(resolvedHeaderLogoSrc);
    const hasFooterBanner = Boolean(resolvedFooterBannerSrc);
    const hasSignature = Boolean(resolvedSignatorySignatureSrc);
    const safeBorrowerSignatureDataUri = escapeHtml(String(borrowerSignatureDataUri || '').trim());
    const hasBorrowerSignature = Boolean(String(borrowerSignatureDataUri || '').trim());
    const renderList = (items) => `
        <ul style="margin:0;padding-left:18px;font-size:11pt;line-height:1.45;color:#111;">
            ${items.map((item) => `<li style="margin:0 0 6px;">${escapeHtml(item)}</li>`).join('')}
        </ul>
    `;
    const renderTableRows = (rows) => rows.map(([id, label, detail]) => `
        <tr>
            <td style="padding:7px 8px;border:1px solid #808080;vertical-align:top;width:7%;">${escapeHtml(id)}</td>
            <td style="padding:7px 8px;border:1px solid #808080;vertical-align:top;width:38%;">${escapeHtml(label)}</td>
            <td style="padding:7px 8px;border:1px solid #808080;vertical-align:top;width:55%;">${detail}</td>
        </tr>
    `).join('');
    const pageShell = (contentHtml, pageBreakAfter = true, showFooterBanner = false) => `
        <div style="page-break-after:${pageBreakAfter ? 'always' : 'auto'};width:210mm;margin:0 auto;background:#ffffff;box-sizing:border-box;padding:14mm 15mm 12mm;font-family:'Times New Roman', Times, serif;color:#111;">
            <div style="text-align:center;margin-bottom:12px;">
                ${hasHeaderLogo ? `<img src="${escapeHtml(resolvedHeaderLogoSrc)}" alt="Finncube" style="max-width:170mm;max-height:30mm;object-fit:contain;display:inline-block;" />` : ''}
            </div>
            <div style="font-size:11pt;line-height:1.45;">
                ${contentHtml}
            </div>
            <div style="margin-top:16px;text-align:center;border-top:1px solid #d1d5db;padding-top:12px;">
                <div style="display:flex;flex-wrap:wrap;gap:12px;justify-content:space-between;align-items:flex-end;margin:8px 0 10px;">
                    <div style="min-width:240px;font-size:11pt;line-height:1.35;text-align:left;">
                        ${hasBorrowerSignature ? `<div style="margin:0 0 10px;"><img src="${safeBorrowerSignatureDataUri}" alt="Borrower signature" style="max-width:220px;max-height:90px;width:auto;height:auto;object-fit:contain;display:block;" /></div>` : ''}
                        <div><strong>Borrower Acceptance:</strong> ${borrowerNameHtml}</div>
                        <div>I accept the sanction letter and commercial terms.</div>
                        <div><strong>Accepted on:</strong> ${escapeHtml(borrowerSignatureSignedAtText || acceptedAt)}</div>
                    </div>
                    <div style="min-width:220px;font-size:11pt;line-height:1.35;text-align:right;margin-left:auto;">
                        <div style="margin-bottom:6px;">Kind Regards</div>
                        ${hasSignature ? `<div style="margin:2px 0 4px;"><img src="${escapeHtml(resolvedSignatorySignatureSrc)}" alt="Signatory signature" style="width:92px;height:auto;object-fit:contain;display:inline-block;" /></div>` : ''}
                        <div><strong>Digitally Signed by:</strong> ${signatoryNameHtml}</div>
                        <div><strong>Role:</strong> ${signatoryRoleHtml}</div>
                        <div>Finncube on behalf of ${lenderNameHtml}</div>
                    </div>
                </div>
            </div>
            <div style="margin-top:10px;${showFooterBanner ? '' : 'display:none;'}">
                ${hasFooterBanner ? `<img src="${escapeHtml(resolvedFooterBannerSrc)}" alt="Pawansut Holdings Limited" style="width:100%;height:auto;display:block;object-fit:cover;" />` : ''}
            </div>
        </div>
    `;

    const pageOne = `
        <div style="line-height:1.55;">
            <div style="text-align:center;font-size:20pt;font-weight:700;letter-spacing:0.04em;margin:2px 0 16px;">SANCTION LETTER</div>
            <p style="margin:0 0 10px;">Dear ${borrowerNameHtml},</p>
            <p style="margin:0 0 10px;">Address: ${borrowerAddressHtml}<br />Mobile: ${borrowerMobileHtml}<br />PAN No: ${borrowerPanHtml}</p>
            <p style="margin:0 0 10px;"><strong>Sub:</strong> Short Term Personal Loan from ${lenderNameHtml}.</p>
            <p style="margin:0 0 12px;">With reference to your disbursal date ${sanctionDateText} for a Short Term Personal Loan, we have the pleasure of sanctioning you an amount of Rs. ${principalAmountText} (${amountWordsHtml}) subject to the following terms and conditions:</p>
            <div style="margin:0 0 12px;">
                <div>Loan Amount: Rs. ${principalAmountText}</div>
                <div>Interest Rate: 1% per day</div>
            </div>
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;margin:0 0 12px;font-size:11pt;">
                <tr>
                    <td style="padding:7px 8px;border:1px solid #808080;background:#f5f5f5;font-weight:700;">Component</td>
                    <td style="padding:7px 8px;border:1px solid #808080;background:#f5f5f5;font-weight:700;">Details</td>
                </tr>
                <tr>
                    <td style="padding:7px 8px;border:1px solid #808080;">Interest on the Loan</td>
                    <td style="padding:7px 8px;border:1px solid #808080;">1% per day from the date of disbursal until the date of repayment. In the event of failure to make payment on due date, a 2% per day shall be applicable from the due date until the date of payment.</td>
                </tr>
                <tr>
                    <td style="padding:7px 8px;border:1px solid #808080;">Processing Fee</td>
                    <td style="padding:7px 8px;border:1px solid #808080;">The lender will charge a processing fee of INR ${effectiveProcessingFeeAmountText} ( 10 % exclusive of GST ).</td>
                </tr>
                <tr>
                    <td style="padding:7px 8px;border:1px solid #808080;">Late Fee</td>
                    <td style="padding:7px 8px;border:1px solid #808080;">In case of delay in payment of amount due, late fee charges shall be 2% per day on the overdue amount.</td>
                </tr>
                <tr>
                    <td style="padding:7px 8px;border:1px solid #808080;">Maximum interest rate</td>
                    <td style="padding:7px 8px;border:1px solid #808080;">The Interest rate on the loan shall not exceed 30.00% per month.</td>
                </tr>
            </table>
            <p style="margin:0 0 10px;">The Lender, may at its sole discretion, waive or reduce the charges as mentioned above, on a case to case basis. For any queries, you may write to us at ${supportEmailHtml}, ${grievanceEmailHtml}</p>
        </div>
    `;

    const pageTwo = `
        <div style="line-height:1.55;">
            <div style="font-size:16pt;font-weight:700;margin:0 0 10px;">Details of the Loan</div>
            <div style="font-size:13pt;font-weight:700;margin:0 0 10px;">Key Fact Statement (KFS)</div>
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;font-size:10.5pt;margin:0 0 14px;">
                <tr>
                    <td style="padding:7px 8px;border:1px solid #808080;background:#f5f5f5;font-weight:700;width:6%;">S.No.</td>
                    <td style="padding:7px 8px;border:1px solid #808080;background:#f5f5f5;font-weight:700;width:44%;">Parameters</td>
                    <td style="padding:7px 8px;border:1px solid #808080;background:#f5f5f5;font-weight:700;width:50%;">Details</td>
                </tr>
                ${renderTableRows(docKfsRows)}
            </table>
            <p style="margin:0 0 10px;">*A cooling off period allows you / Borrower / end-user to cancel or withdraw from the loan until the Cooling-off Period. Upon expiry of the Cooling-off Period, the loan terms shall be deemed to be accepted by you. The Cooling-off Period on the loan commences / starts from the date of signing / accepting the loan terms / agreement and ends on the third (3) day from such acceptance. The Lender shall not levy any penalty or pre-payment charges for cancellation during the Cooling-off Period.</p>
            <p style="margin:0 0 12px;">To apply for cancellation of loan during the Cooling-off Period, a request must be submitted by the Borrower at ${supportEmailHtml}, ${grievanceEmailHtml}. After submission of such request, the Borrower must submit a copy of the bank account statement in which the said loan amount was disbursed along with an undertaking that such loan amount was not utilized by the Borrower during the Cooling-off Period. The cancellation request will only be accepted, if (a) the loan has not been utilized; and (b) the Borrower repays the principal amount along with the Rate of Interest.</p>
            <div style="font-size:16pt;font-weight:700;margin:0 0 10px;">Grievance Redressal Mechanism</div>
            <div style="border:1px solid #808080;padding:12px 14px;margin:0 0 12px;">
                <div style="margin:0 0 8px;"><strong>Level 1</strong><br />Grievance Redressal Officer (GRO)</div>
                <div style="margin:0 0 8px;">Borrowers can refer to Grievance Redressal Policy at https://www.finncube.com/</div>
                <div style="margin:0 0 8px;">Grievance Redressal Officer (GRO)<br />${grievanceOfficerNameHtml}<br />Address: ${grievanceOfficerAddressHtml}</div>
                <div style="margin:0 0 8px;">Contact No: ${grievanceOfficerPhoneHtml}<br />Email: ${supportEmailHtml}<br />LSP</div>
                <div style="margin:0 0 8px;">The GRO may be reached at the number provided above anytime between 9:00 AM to 6:00 PM from Monday to Friday except public holidays or write to the GRO. The GRO shall endeavor to resolve the grievance within a period of (14) fourteen days from the date of receipt of a grievance.</div>
                <div style="margin:0;">If the Borrower does not receive a response from the GRO within 14 (fourteen) days of making a representation, or if the Borrower is not satisfied with the response received from the GRO, the Borrower may approach the Nodal Officer anytime between 9:00 AM to 6:00 PM from Monday to Friday except public holidays or write to the Nodal Officer.</div>
            </div>
            <div style="font-size:16pt;font-weight:700;margin:0 0 10px;">TERMS &amp; CONDITIONS OF RECOVERY MECHANISM</div>
            <p style="margin:0 0 8px;">The Lender undertakes the recovery practices considering the following terms.</p>
            ${renderList([
                'In-house/Outsource Recovery',
                'Telephone Recovery {Human / IVR / Robo Calls}',
                'Digital Recovery',
                'Reminder Communication',
                'Legal Notice',
                'Arbitration & Conciliation',
                'The Borrower authorizes us to inform Borrower’s employer of any default in repayment and agrees to do things necessary to fulfill Borrower’s obligations.',
                'In case of default in repayment of the Loan amount, Borrower authorizes us and our collection assistance specialist engaged, to contact Borrower over phone, office or visit Borrower’s residence or such other place where Borrower is located.',
                'For the purpose of undertaking collection and recovery the Lender may, either on its own or through the service provider (including its agents etc.), undertake collection or recovery from the Borrower.'
            ])}
            <div style="font-size:16pt;font-weight:700;margin:14px 0 10px;">REPAYMENT SCHEDULE</div>
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;font-size:10.5pt;margin:0 0 12px;">
                <tr>
                    <td style="padding:7px 8px;border:1px solid #808080;background:#f5f5f5;font-weight:700;">S.No.</td>
                    <td style="padding:7px 8px;border:1px solid #808080;background:#f5f5f5;font-weight:700;">Principal (INR)</td>
                    <td style="padding:7px 8px;border:1px solid #808080;background:#f5f5f5;font-weight:700;">Interest (INR)</td>
                    <td style="padding:7px 8px;border:1px solid #808080;background:#f5f5f5;font-weight:700;">Fees (INR)</td>
                    <td style="padding:7px 8px;border:1px solid #808080;background:#f5f5f5;font-weight:700;">Due Date</td>
                    <td style="padding:7px 8px;border:1px solid #808080;background:#f5f5f5;font-weight:700;">Repayable (INR)</td>
                </tr>
                <tr>
                    <td style="padding:7px 8px;border:1px solid #808080;">1</td>
                    <td style="padding:7px 8px;border:1px solid #808080;">Rs. ${principalAmountText}</td>
                    <td style="padding:7px 8px;border:1px solid #808080;">Rs. ${totalInterestChargeText}</td>
                    <td style="padding:7px 8px;border:1px solid #808080;">Rs. ${totalFeesText}</td>
                    <td style="padding:7px 8px;border:1px solid #808080;">${repaymentDateText}</td>
                    <td style="padding:7px 8px;border:1px solid #808080;">Rs. ${totalRepaymentAmountText}</td>
                </tr>
            </table>
            <p style="margin:0 0 8px;">For any queries, you may write to us at ${supportEmailHtml}, ${grievanceEmailHtml}</p>
            <p style="margin:0 0 4px;">Look forward to serving you.</p>
            <p style="margin:0 0 4px;">${signatoryNameHtml}</p>
            <p style="margin:0 0 4px;">Authorized Signatory</p>
            <p style="margin:0 0 6px;">Finncube on behalf of ${lenderNameHtml}</p>
        </div>
    `;

    const pageThree = `
        <div style="line-height:1.55;">
            <div style="font-size:18pt;font-weight:700;margin:0 0 10px;">LOAN CUM COMMERCIAL TERMS</div>
            <p style="margin:0 0 10px;">By clicking the "I AGREE" button, you acknowledge that you have read, understood, and accepted the terms and conditions set forth herein ("Terms"). You further agree to be bound by these Terms and will be fully responsible for complying with them. If you do not agree with any provision of these Terms, do not click the "I AGREE" button.</p>
            <p style="margin:0 0 10px;">Upon your acceptance of these Terms and the Key Fact Statement ("KFS"), you, the borrower ("Borrower")—which term shall include individual, legal heir(s), successor(s), and permitted assignee(s), unless repugnant to the context—confirm having requested a credit facility from ${lenderNameHtml} having its registered office at 3rd Floor, L-5, Sant Nagar, East of Kailash, New Delhi-110065 ("Lender"), under the conditions specified herein.</p>
            <p style="margin:0 0 10px;">The Borrower hereby understands and acknowledges that these Terms are for two loan products, namely (a) Bullet Repayment; (b) EMI / Installment and that based on the nature / type of Loan availed by me / us through the Application Form and thereafter accepted in the KFS, only the respective Loan product Terms shall apply.</p>
            <div style="font-weight:700;margin:0 0 8px;">Definition:</div>
            <p style="margin:0 0 8px;">In these Terms, the capitalized words shall have the following meanings. All terms capitalized but not defined below shall have such meaning as ascribed to them in the Commercial Terms:</p>
            ${renderList(legalDefinitions)}
            <div style="font-weight:700;margin:10px 0 8px;">Borrower's Representations, Warranties and Undertakings:</div>
            <p style="margin:0 0 8px;">The Borrower hereby represents and warrants as follows:</p>
            ${renderList(borrowerRepresentations)}
            <div style="font-weight:700;margin:10px 0 8px;">Loan Disbursement:</div>
            <p style="margin:0 0 8px;">The Lender shall disburse the Loan into an account specified in Commercial Terms, below and/or such other account as indicated in the Loan disbursal request form ("DRF").</p>
            <div style="font-weight:700;margin:10px 0 8px;">Repayment:</div>
            <p style="margin:0 0 8px;">The Borrower hereby agrees and undertakes:</p>
            ${renderList(repaymentClauses)}
            <div style="font-weight:700;margin:10px 0 8px;">Interest &amp; Costs:</div>
            <p style="margin:0 0 8px;">The borrower shall pay interest, processing fee, taxes, statutory levies and such other charges as specified in the sanction letter and KFS.</p>
            <div style="font-weight:700;margin:10px 0 8px;">Prepayment:</div>
            <p style="margin:0 0 8px;">In the event the Borrower wishes to prepay the Loan, the same shall be subject to Prepayment Fees...</p>
            <div style="font-weight:700;margin:10px 0 8px;">Default/ Penal Interest:</div>
            <p style="margin:0 0 8px;">In the event of default, the lender may levy default / penal interest on the outstanding amount until full and final settlement.</p>
            <div style="font-weight:700;margin:10px 0 8px;">Events of Default and Remedies:</div>
            ${renderList(eventOfDefaultClauses)}
            <div style="font-weight:700;margin:10px 0 8px;">Lender's Rights on Event of Default:</div>
            ${renderList(lenderRightsClauses)}
            <div style="font-weight:700;margin:10px 0 8px;">Unconditional Cancellability:</div>
            <p style="margin:0 0 8px;">The Borrower may cancel the Loan subject to the cooling-off conditions and other terms reflected in the KFS and this Agreement.</p>
            <div style="font-weight:700;margin:10px 0 8px;">Disclaimer:</div>
            <p style="margin:0 0 8px;">The Borrower acknowledges that the Loan is being offered on the basis of information and declarations provided by the Borrower and that the Lender is entitled to rely on the same.</p>
            <div style="font-weight:700;margin:10px 0 8px;">Disclosure:</div>
            <p style="margin:0 0 8px;">The Borrower authorizes the Lender to disclose information in accordance with applicable law, regulatory requirements, and recovery-related obligations.</p>
            <div style="font-weight:700;margin:10px 0 8px;">Indemnity:</div>
            <p style="margin:0 0 8px;">The Borrower shall indemnify the Lender against losses arising from breach, misrepresentation, or failure to meet obligations under these Terms.</p>
            <div style="font-weight:700;margin:10px 0 8px;">Evidence to Debt/ Electronic Evidence:</div>
            <p style="margin:0 0 8px;">Electronic records, digital logs, and data maintained by the Lender shall be admissible evidence to prove indebtedness and related obligations.</p>
            <div style="font-weight:700;margin:10px 0 8px;">Assignment:</div>
            <p style="margin:0 0 8px;">The Lender may assign or transfer its rights and obligations under these Terms to any person as permitted by law.</p>
            <div style="font-weight:700;margin:10px 0 8px;">Dispute Resolution:</div>
            <p style="margin:0 0 8px;">Any dispute shall be resolved in accordance with the dispute resolution mechanism and arbitration provisions agreed by the parties.</p>
            <div style="font-weight:700;margin:10px 0 8px;">Governing Law:</div>
            <p style="margin:0 0 8px;">These Terms shall be governed by the laws of India and subject to the jurisdiction specified in the Agreement.</p>
            <div style="font-weight:700;margin:10px 0 8px;">Notices:</div>
            <p style="margin:0 0 8px;">All notices and communications may be served through the registered contact details provided by the Borrower.</p>
            <div style="font-weight:700;margin:10px 0 8px;">Joint and Several Liability:</div>
            <p style="margin:0 0 8px;">Where applicable, the Borrower and any co-borrowers shall be jointly and severally liable for the Loan obligations.</p>
            <div style="font-weight:700;margin:10px 0 8px;">NACH Mandate:</div>
            <p style="margin:0 0 8px;">The Borrower authorizes the Lender to present and enforce repayment instruments and mandates in accordance with the chosen repayment mode.</p>
            <div style="font-weight:700;margin:10px 0 8px;">In Witness Whereof:</div>
            <p style="margin:0 0 8px;">The Borrower hereby accepts the terms and conditions this Agreement.</p>
            <div style="font-weight:700;margin:10px 0 8px;">Appropriation:</div>
            <p style="margin:0 0 8px;">The Lender may appropriate any amounts received toward outstanding dues in the order determined by the Lender and permitted by law.</p>
            <div style="font-weight:700;margin:10px 0 8px;">Set-off:</div>
            <p style="margin:0 0 8px;">The Lender may exercise a right of set-off against amounts payable by or due to the Borrower in accordance with the Agreement and applicable law.</p>
            <div style="font-weight:700;margin:10px 0 8px;">Contact Information</div>
            <p style="margin:0 0 8px;">For any queries, you may write to us at ${supportEmailHtml}, ${grievanceEmailHtml}</p>
        </div>
    `;

    const pageFour = `
        <div style="line-height:1.55;">
            <div style="font-weight:700;margin:10px 0 8px;">LOAN AGREEMENT</div>
            <p style="margin:0 0 8px;">THIS LOAN AGREEMENT is made at the date and place set out in Schedule A hereto BY AND BETWEEN:</p>
            <p style="margin:0 0 8px;">The entity listed in Schedule A hereto, together with its successors and permitted assigns, as the Lender;</p>
            <p style="margin:0 0 8px;">AND</p>
            <p style="margin:0 0 10px;">The Person(s) listed in Schedule A hereto, together with their heirs, legal representatives, successors and permitted assigns, as the Borrower.</p>
            <div style="font-weight:700;margin:0 0 8px;">Agreement Particulars</div>
            <div style="font-weight:700;margin:0 0 8px;">Schedule A</div>
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;font-size:10.5pt;">
                <tr>
                    <td style="padding:7px 8px;border:1px solid #808080;background:#f5f5f5;font-weight:700;width:6%;">S.No.</td>
                    <td style="padding:7px 8px;border:1px solid #808080;background:#f5f5f5;font-weight:700;width:40%;">Particular</td>
                    <td style="padding:7px 8px;border:1px solid #808080;background:#f5f5f5;font-weight:700;width:54%;">Details</td>
                </tr>
                ${renderTableRows(docKfsRows)}
            </table>
            <p style="margin:12px 0 0;">The above particulars shall be read together with the KFS, the Sanction Letter and the Loan Cum Commercial Terms.</p>
        </div>
    `;

    return `
        <div style="margin:0;background:#ffffff;color:#111;">
            ${pageShell(pageOne, true, false)}
            ${pageShell(pageTwo, true, false)}
            ${pageShell(pageThree, true, false)}
            ${pageShell(pageFour, false, true)}
        </div>
    `;
}

function getSanctionLetterLinkSecret() {
    return SANCTION_LETTER_LINK_SECRET;
}

function buildSanctionLetterDownloadToken(loanId, expiresAt = Date.now() + (24 * 60 * 60 * 1000)) {
    const secret = getSanctionLetterLinkSecret();
    if (!secret) return null;
    const normalizedLoanId = String(loanId || '').trim();
    const expiry = Number(expiresAt || 0);
    if (!normalizedLoanId || !Number.isFinite(expiry)) return null;
    const payload = JSON.stringify({ loanId: normalizedLoanId, exp: expiry });
    const encodedPayload = Buffer.from(payload, 'utf8').toString('base64url');
    const signature = crypto.createHmac('sha256', secret).update(encodedPayload).digest('base64url');
    return `${encodedPayload}.${signature}`;
}

function verifySanctionLetterDownloadToken(token, loanId) {
    const secret = getSanctionLetterLinkSecret();
    if (!secret) return false;
    const normalizedLoanId = String(loanId || '').trim();
    const normalizedToken = String(token || '').trim();
    if (!normalizedLoanId || !normalizedToken) return false;

    const [encodedPayload, providedSignature] = normalizedToken.split('.');
    if (!encodedPayload || !providedSignature) return false;

    const expectedSignature = crypto.createHmac('sha256', secret).update(encodedPayload).digest('base64url');
    const providedBuffer = Buffer.from(providedSignature);
    const expectedBuffer = Buffer.from(expectedSignature);
    if (providedBuffer.length !== expectedBuffer.length) {
        return false;
    }
    if (!crypto.timingSafeEqual(providedBuffer, expectedBuffer)) {
        return false;
    }

    try {
        const parsed = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
        const payloadLoanId = String(parsed.loanId || '').trim();
        const exp = Number(parsed.exp || 0);
        if (payloadLoanId !== normalizedLoanId) return false;
        if (!Number.isFinite(exp) || Date.now() > exp) return false;
        return true;
    } catch (_error) {
        return false;
    }
}

function buildSanctionLetterDownloadUrl(loanId) {
    const baseUrl = getConfiguredPublicBaseUrl();
    const token = buildSanctionLetterDownloadToken(loanId);
    if (!baseUrl || !token) return null;
    const safeLoanId = encodeURIComponent(String(loanId || '').trim());
    const safeToken = encodeURIComponent(token);
    return `${baseUrl}/api/loan-journey/sanction-letter/${safeLoanId}/download?token=${safeToken}`;
}

function buildSanctionLetterViewUrl(loanId) {
    const baseUrl = getConfiguredPublicBaseUrl();
    const token = buildSanctionLetterDownloadToken(loanId);
    if (!baseUrl || !token) return null;
    const safeLoanId = encodeURIComponent(String(loanId || '').trim());
    const safeToken = encodeURIComponent(token);
    return `${baseUrl}/api/loan-journey/sanction-letter/${safeLoanId}/view?token=${safeToken}`;
}

function getConfiguredSanctionLetterShortBaseUrl() {
    return String(
        process.env.SANCTION_LETTER_SHORT_BASE_URL
        || process.env.PUBLIC_BASE_URL
        || process.env.APP_BASE_URL
        || getConfiguredPublicBaseUrl()
        || ''
    ).trim().replace(/\/+$/, '');
}

function getConfiguredSanctionLetterShortPrefix() {
    return String(process.env.SANCTION_LETTER_SHORT_PATH_PREFIX || 'api/loan-journey/sanction-letter-short')
        .trim()
        .replace(/^\/+|\/+$/g, '');
}

function generateSanctionLetterShortCode(length = 6) {
    const alphabet = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const safeLength = Math.max(4, Math.min(12, Number(length) || 6));
    let code = '';
    while (code.length < safeLength) {
        const bytes = crypto.randomBytes(safeLength);
        for (const byte of bytes) {
            code += alphabet[byte % alphabet.length];
            if (code.length >= safeLength) break;
        }
    }
    return code.slice(0, safeLength);
}

async function upsertSanctionLetterLinks({
    loanId,
    userId = null,
    generatedSource = 'JOURNEY_HTML'
} = {}) {
    const normalizedLoanId = String(loanId || '').trim();
    const normalizedUserId = normalizeUserIdForForeignKey(userId);
    if (!normalizedLoanId) return null;

    const viewUrl = buildSanctionLetterViewUrl(normalizedLoanId);
    const downloadUrl = buildSanctionLetterDownloadUrl(normalizedLoanId);
    if (!viewUrl || !downloadUrl) return null;
    const shortCode = generateSanctionLetterShortCode(6);
    const shortBaseUrl = getConfiguredSanctionLetterShortBaseUrl();
    const shortPrefix = getConfiguredSanctionLetterShortPrefix();
    const shortViewUrl = shortBaseUrl
        ? `${shortBaseUrl}/${encodeURIComponent(shortPrefix)}/${encodeURIComponent(shortCode)}`
        : null;
    const shortDownloadUrl = shortBaseUrl
        ? `${shortBaseUrl}/${encodeURIComponent(shortPrefix)}/${encodeURIComponent(shortCode)}/download`
        : null;

    const tokenExpiresAt = new Date(Date.now() + (24 * 60 * 60 * 1000));
    await db.execute(
        `INSERT INTO sanction_letter_links
         (loan_id, user_id, short_code, view_url, download_url, short_view_url, short_download_url, token_expires_at, generated_source, generated_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())
         ON DUPLICATE KEY UPDATE
           user_id = VALUES(user_id),
           short_code = VALUES(short_code),
           view_url = VALUES(view_url),
           download_url = VALUES(download_url),
           short_view_url = VALUES(short_view_url),
           short_download_url = VALUES(short_download_url),
           token_expires_at = VALUES(token_expires_at),
           generated_source = VALUES(generated_source),
           generated_at = NOW(),
           updated_at = NOW()`,
        [
            normalizedLoanId,
            normalizedUserId,
            shortCode,
            viewUrl,
            downloadUrl,
            shortViewUrl,
            shortDownloadUrl,
            tokenExpiresAt,
            String(generatedSource || 'JOURNEY_HTML').trim() || 'JOURNEY_HTML'
        ]
    );

    return {
        loanId: normalizedLoanId,
        userId: normalizedUserId,
        shortCode,
        viewUrl,
        downloadUrl,
        shortViewUrl,
        shortDownloadUrl,
        tokenExpiresAt: tokenExpiresAt.toISOString(),
        generatedSource: String(generatedSource || 'JOURNEY_HTML').trim() || 'JOURNEY_HTML'
    };
}

function isDigilockerAuthorizationPendingError(error) {
    const statusCode = Number(error?.statusCode || error?.status || 0);
    if (statusCode === 409) {
        return true;
    }

    const message = String(error?.message || '').trim().toLowerCase();
    if (!message) return false;

    const pendingMarkers = [
        'pending',
        'authorize',
        'authorise',
        'consent',
        'not completed',
        'not complete',
        'try again later'
    ];

    return pendingMarkers.some((marker) => message.includes(marker));
}
const DIGITAP_PAN_URL = String(process.env.DIGITAP_PAN_URL || '').trim();
const DIGITAP_PAN_AUTHORIZATION = String(process.env.DIGITAP_PAN_AUTHORIZATION || '').trim();
const SIGNZY_PAN_EXTENSIVE_URL = String(
    process.env.SIGNZY_PAN_EXTENSIVE_URL
    || process.env.SIGNZY_PAN_FETCH_V3_URL
    || 'https://api.signzy.app/api/v3/panextensive'
).trim();
const SIGNZY_PAN_EXTENSIVE_AUTH_TOKEN = String(
    process.env.SIGNZY_PAN_EXTENSIVE_AUTH_TOKEN
    || process.env.SIGNZY_PAN_FETCH_V3_AUTH_TOKEN
    || process.env.SIGNZY_DIGILOCKER_AUTH_TOKEN
    || ''
).trim();
const SIGNZY_PAN_EXTENSIVE_GET_STATUS_INFO = String(
    process.env.SIGNZY_PAN_EXTENSIVE_GET_STATUS_INFO
    || process.env.SIGNZY_PAN_FETCH_V3_RETURN_INDIVIDUAL_TAX_COMPLIANCE_INFO
    || 'true'
).trim().toLowerCase() !== 'false';
const SIGNZY_BANK_VERIFICATION_URL = String(process.env.SIGNZY_BANK_VERIFICATION_URL || '').trim();
const SIGNZY_PENNY_DROP_URL = String(
    process.env.SIGNZY_PENNY_DROP_URL
    || 'https://api.signzy.app/api/v3/bankaccountverification/pennydrop-v1'
).trim();
const SIGNZY_UPLOAD_DOC_SIGN_CONFIG_URL = String(process.env.SIGNZY_UPLOAD_DOC_SIGN_CONFIG_URL || '').trim();
const SIGNZY_BANK_VERIFICATION_AUTH_TOKEN = String(process.env.SIGNZY_BANK_VERIFICATION_AUTH_TOKEN || '').trim();
const SIGNZY_PENNY_DROP_AUTH_TOKEN = String(
    process.env.SIGNZY_PENNY_DROP_AUTH_TOKEN
    || process.env.SIGNZY_BANK_VERIFICATION_AUTH_TOKEN
    || ''
).trim();
const SIGNZY_DOC_SIGNER_URL = String(process.env.SIGNZY_DOC_SIGNER_URL || '').trim();
const SIGNZY_DOC_SIGNER_AUTH_TOKEN = String(process.env.SIGNZY_DOC_SIGNER_AUTH_TOKEN || '').trim();
const SIGNZY_DIGILOCKER_GET_EAADHAAR_URL = String(process.env.SIGNZY_DIGILOCKER_GET_EAADHAAR_URL || '').trim();
const SIGNZY_DIGILOCKER_CREATE_URL = String(process.env.SIGNZY_DIGILOCKER_CREATE_URL || '').trim();
const SIGNZY_DIGILOCKER_AUTH_TOKEN = String(process.env.SIGNZY_DIGILOCKER_AUTH_TOKEN || '').trim();
const SIGNZY_ONBOARDINGS_EXECUTE_URL = String(process.env.SIGNZY_ONBOARDINGS_EXECUTE_URL || 'https://api.signzy.app/api/onboardings/execute').trim();
const SIGNZY_ONBOARDING_AUTH_TOKEN = String(process.env.SIGNZY_ONBOARDING_AUTH_TOKEN || process.env.SIGNZY_DIGILOCKER_AUTH_TOKEN || '').trim();
const SIGNZY_ONBOARDING_MERCHANT_ID = String(process.env.SIGNZY_ONBOARDING_MERCHANT_ID || '').trim();
const SIGNZY_ONBOARDING_CALLBACK_SECRET = String(process.env.SIGNZY_ONBOARDING_CALLBACK_SECRET || process.env.SIGNZY_CALLBACK_SECRET || '').trim();
const SIGNZY_DIGILOCKER_SIGNUP = String(process.env.SIGNZY_DIGILOCKER_SIGNUP || 'false').trim().toLowerCase() !== 'false';
const SIGNZY_DIGILOCKER_CALLBACK_URL = String(process.env.SIGNZY_DIGILOCKER_CALLBACK_URL || '').trim();
const SIGNZY_DIGILOCKER_SUCCESS_REDIRECT_URL = String(process.env.SIGNZY_DIGILOCKER_SUCCESS_REDIRECT_URL || '').trim();
const SIGNZY_DIGILOCKER_SUCCESS_REDIRECT_TIME = Number(process.env.SIGNZY_DIGILOCKER_SUCCESS_REDIRECT_TIME || 5);
const GENERAL_WEBHOOK_DB_NAME = String(process.env.GENERAL_WEBHOOK_DB_NAME || 'general_webhook').trim();
const HUBBLE_WEBHOOK_DB_NAME = String(process.env.HUBBLE_WEBHOOK_DB_NAME || 'hubble_webhook').trim();
const GENERAL_WEBHOOK_SECRET = String(process.env.GENERAL_WEBHOOK_SECRET || '').trim();
const WEBHOOK_SECRET = String(process.env.WEBHOOK_SECRET || process.env.GENERAL_WEBHOOK_SECRET || '').trim();
const PAYU_WEBHOOK_PII_HASH_SECRET = String(
    process.env.PAYU_WEBHOOK_PII_HASH_SECRET
    || WEBHOOK_SECRET
    || GENERAL_WEBHOOK_SECRET
    || USER_ACCESS_TOKEN_SECRET
    || ''
).trim();
const parsePayuWebhookRetentionDays = (value) => {
    const parsed = Number.parseInt(String(value || '').trim(), 10);
    if (!Number.isFinite(parsed) || parsed < 7) {
        return 90;
    }
    return parsed;
};
const PAYU_WEBHOOK_RETENTION_DAYS = parsePayuWebhookRetentionDays(process.env.PAYU_WEBHOOK_RETENTION_DAYS);
const SANCTION_LETTER_LINK_SECRET = String(
    process.env.SANCTION_LETTER_LINK_SECRET
    || process.env.USER_ACCESS_TOKEN_SECRET
    || process.env.WEBHOOK_SECRET
    || process.env.GENERAL_WEBHOOK_SECRET
    || ''
).trim();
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
// Default lowered from 80 to 50 (ops decision, Oct 2026): genuine selfies against the low-resolution
// Aadhaar photo were scoring below 80 and sending real customers to KYC review. 50 is also the floor.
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

const FINDUIT_USE_CASE_ID = String(process.env.FINDUIT_USE_CASE_ID || '').trim();
const FINDUIT_FIP_ID = String(process.env.FINDUIT_FIP_ID || '').trim();
const FINDUIT_BEARER_TOKEN = String(process.env.FINDUIT_BEARER_TOKEN || '').trim();
const FINDUIT_AUTH_PATH = String(process.env.FINDUIT_AUTH_PATH || '/api/FIU/Authentication').trim();
const FINDUIT_REDIRECT_AA_PATH = String(process.env.FINDUIT_REDIRECT_AA_PATH || '/api/FIU/RedirectAA').trim();
const FINDUIT_GET_CONSENT_DATA_PATH = String(process.env.FINDUIT_GET_CONSENT_DATA_PATH || '/api/fidata/GetConsentData').trim();
const FINDUIT_FETCH_PERIODIC_DATA_PATH = String(process.env.FINDUIT_FETCH_PERIODIC_DATA_PATH || '/api/FIData/v2/FetchPeriodicData').trim();
const CAMS_WEBHOOK_SECRET = String(process.env.CAMS_WEBHOOK_SECRET || process.env.GENERAL_WEBHOOK_SECRET || '').trim();
// Twelve months of statement for every customer: salary stability is judged on the last six, and
// the rest covers bounce / lender history. Env can only raise this, never lower it.
const FINDUIT_CONSENT_DEFAULT_MONTHS = Math.max(12, Number(process.env.FINDUIT_CONSENT_DEFAULT_MONTHS || 12) || 12);
const FINDUIT_CONSENT_DEFAULT_FETCH_TYPE = String(process.env.FINDUIT_CONSENT_DEFAULT_FETCH_TYPE || 'PERIODIC').trim().toUpperCase();
const FINDUIT_CONSENT_DEFAULT_FREQUENCY_UNIT = String(process.env.FINDUIT_CONSENT_DEFAULT_FREQUENCY_UNIT || 'MONTH').trim().toUpperCase();
const FINDUIT_CONSENT_DEFAULT_FREQUENCY_VALUE = Math.max(1, Number(process.env.FINDUIT_CONSENT_DEFAULT_FREQUENCY_VALUE || 1));
const PAYU_KEY = String(process.env.PAYU_KEY || '').trim();
const PAYU_SALT = String(process.env.PAYU_SALT || '').trim();
const PAYU_PAYMENT_URL = String(process.env.PAYU_PAYMENT_URL || 'https://test.payu.in/_payment').trim();
const PAYU_CALLBACK_BASE_URL = String(process.env.PAYU_CALLBACK_BASE_URL || 'http://localhost:5001').trim().replace(/\/+$/, '');
const ELECTRON_PDF_RENDERER_URL = String(process.env.ELECTRON_PDF_RENDERER_URL || 'http://127.0.0.1:43111/api/render-pdf').trim();
const PAYU_SUCCESS_REDIRECT_URL = String(process.env.PAYU_SUCCESS_REDIRECT_URL || 'http://localhost:3000/payment-success').trim();
const PAYU_FAILURE_REDIRECT_URL = String(process.env.PAYU_FAILURE_REDIRECT_URL || 'http://localhost:3000/payment-failure').trim();
const providerClientService = createProviderClientService({
    fetchImpl: fetch,
    crypto,
    env: process.env
});
const {
    extractProviderErrorMessage,
    findNestedFirstValue,
    parseJsonOrText,
    createRequestTrackingId,
    callMoneyoneApi,
    callFinduitApi,
    callHubbleApi,
    extractFinduitRedirectUrl,
    extractFinduitSessionId,
    extractFinduitConsentId,
    extractFinduitStatus,
    extractFinduitFiItems,
    authenticateFinduit,
    isFinduitProviderActive,
    extractMoneyoneRedirectUrl,
    buildDefaultFinduitConsentWindow
} = providerClientService;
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
const FIFTEEN_DAY_CACHE_HOURS = 15 * 24;
const DIGITAP_PAN_CACHE_HOURS = Number(process.env.DIGITAP_PAN_CACHE_HOURS || FIFTEEN_DAY_CACHE_HOURS);
const CRIF_CACHE_HOURS = Number(process.env.CRIF_CACHE_HOURS || FIFTEEN_DAY_CACHE_HOURS);
const CRIF_ALLOW_ADDRESS_FALLBACK = String(process.env.CRIF_ALLOW_ADDRESS_FALLBACK || 'true').trim().toLowerCase() !== 'false';
const CRIF_FALLBACK_ADDRESS_TEXT = String(process.env.CRIF_FALLBACK_ADDRESS_TEXT || 'GURGAON').trim();
const CRIF_FALLBACK_CITY = String(process.env.CRIF_FALLBACK_CITY || 'GURGAON').trim();
const CRIF_FALLBACK_STATE = String(process.env.CRIF_FALLBACK_STATE || 'HR').trim();
const CRIF_FALLBACK_PIN = String(process.env.CRIF_FALLBACK_PIN || '122001').trim();
const CRIF_FALLBACK_COUNTRY = String(process.env.CRIF_FALLBACK_COUNTRY || 'INDIA').trim();
const SANCTION_EMAIL_RETRY_MAX_ATTEMPTS = Math.max(1, Number(process.env.SANCTION_EMAIL_RETRY_MAX_ATTEMPTS || 5));
const SANCTION_EMAIL_RETRY_BASE_MINUTES = Math.max(1, Number(process.env.SANCTION_EMAIL_RETRY_BASE_MINUTES || 5));
const SANCTION_EMAIL_RETRY_POLL_MS = Math.max(30000, Number(process.env.SANCTION_EMAIL_RETRY_POLL_MS || 120000));
const SMS_TIMEOUT_MS = Number(process.env.SMS_TIMEOUT_MS || 25000);
const HUBBLE_BASE_URL = String(process.env.HUBBLE_BASE_URL || 'https://api.dev.myhubble.money').trim();
const HUBBLE_CLIENT_ID = String(process.env.HUBBLE_CLIENT_ID || '').trim();
const HUBBLE_CLIENT_SECRET = String(process.env.HUBBLE_CLIENT_SECRET || '').trim();
const HUBBLE_WEBHOOK_SECRET = String(process.env.HUBBLE_WEBHOOK_SECRET || '').trim();
const HUBBLE_WEBHOOK_IP_ALLOWLIST = String(process.env.HUBBLE_WEBHOOK_IP_ALLOWLIST || '').trim();
const CAMS_GENERAL_INGEST_IP_ALLOWLIST = String(process.env.CAMS_GENERAL_INGEST_IP_ALLOWLIST || '3.109.145.80').trim();
const HUBBLE_VOUCHER_ENABLED = String(process.env.HUBBLE_VOUCHER_ENABLED || 'false').trim().toLowerCase() === 'true';
const HUBBLE_ORDER_STATUS_POLL_MS = Math.max(30 * 1000, Number(process.env.HUBBLE_ORDER_STATUS_POLL_MS || 60 * 1000));
const HUBBLE_ORDER_MAX_POLL_ATTEMPTS = Math.max(1, Math.min(10, Number(process.env.HUBBLE_ORDER_MAX_POLL_ATTEMPTS || 5)));
const HUBBLE_ORDER_MAX_AGE_MINUTES = Math.max(5, Number(process.env.HUBBLE_ORDER_MAX_AGE_MINUTES || 15));
const HUBBLE_EMAIL_FROM_NAME = String(process.env.HUBBLE_EMAIL_FROM_NAME || process.env.SENDCLEAN_FROM_NAME || 'Finncube').trim();
const webhookSecurityService = createWebhookSecurityService({
    crypto,
    getClientIp: (req) => getClientIp(req),
    hubbleWebhookIpAllowlist: HUBBLE_WEBHOOK_IP_ALLOWLIST,
    moneyoneWebhookSecret: MONEYONE_WEBHOOK_SECRET,
    generalWebhookSecret: GENERAL_WEBHOOK_SECRET,
    camsWebhookSecret: CAMS_WEBHOOK_SECRET
});
const {
    getHubbleWebhookAllowlist,
    parseIpAllowlist,
    isRequestFromAllowedIp,
    normalizeMoneyoneEventPayload,
    analyzeMoneyoneFiData,
    getMoneyoneWebhookVerification,
    getGeneralWebhookVerification,
    getCamsWebhookVerification
} = webhookSecurityService;
const logDir = process.env.VERCEL ? '/tmp/backend-logs' : path.join(__dirname, 'logs');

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
let backendConsoleLogsTableReady = false;
let backendConsoleLogsDbCircuitOpenUntil = 0;
const BACKEND_CONSOLE_LOG_DB_ENABLED = String(process.env.BACKEND_CONSOLE_LOG_DB_ENABLED || 'true').trim().toLowerCase() !== 'false';
const BACKEND_CONSOLE_LOG_DB_COOLDOWN_MS = Number.parseInt(process.env.BACKEND_CONSOLE_LOG_DB_COOLDOWN_MS || '60000', 10) || 60000;
const FILE_LOGGING_ENABLED = String(process.env.FILE_LOGGING_ENABLED || 'false').trim().toLowerCase() === 'true';
const LOG_SUPPRESSION_WINDOW_MS = Math.max(1000, Number.parseInt(process.env.LOG_SUPPRESSION_WINDOW_MS || '30000', 10) || 30000);
const NOISY_LOG_SIGNATURE_TTL_MS = Math.max(1000, Number.parseInt(process.env.NOISY_LOG_SIGNATURE_TTL_MS || '120000', 10) || 120000);
const MAX_LOG_MESSAGE_CHARS = Math.max(512, Number.parseInt(process.env.MAX_LOG_MESSAGE_CHARS || '4000', 10) || 4000);
const noisyLogSignatures = new Map();

function isWriteEpipeValue(value) {
    if (!value) return false;
    if (value instanceof Error) {
        const message = String(value.message || '');
        const stack = String(value.stack || '');
        return (
            /write\s+epipe/i.test(message) ||
            /write\s+epipe/i.test(stack) ||
            /stream_base_commons/i.test(stack) ||
            /socket\._writegeneric/i.test(stack) ||
            /err_stream_destroyed/i.test(message) ||
            /write\s+after\s+end/i.test(message) ||
            value.code === 'EPIPE' ||
            value.code === 'ERR_STREAM_DESTROYED'
        );
    }
    const text = typeof value === 'string' ? value : JSON.stringify(serializeForFileLog(value));
    return (
        /write\s+epipe/i.test(String(text || '')) ||
        /stream_base_commons/i.test(String(text || '')) ||
        /socket\._writegeneric/i.test(String(text || '')) ||
        /err_stream_destroyed/i.test(String(text || '')) ||
        /write\s+after\s+end/i.test(String(text || ''))
    );
}

function toLogText(value) {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    try {
        return JSON.stringify(serializeForFileLog(value));
    } catch (_error) {
        return String(value || '');
    }
}

function buildLogSignature(level, args = []) {
    const joined = String(args.map((item) => toLogText(item)).join(' ') || '');
    if (!joined) return null;

    if (
        /write\s+epipe/i.test(joined) ||
        /stream_base_commons/i.test(joined) ||
        /socket\._writegeneric/i.test(joined) ||
        /err_stream_destroyed/i.test(joined) ||
        /write\s+after\s+end/i.test(joined)
    ) {
        return `${level}:stream-write-noise`;
    }
    return null;
}

function truncateLogMessage(message) {
    if (!message || message.length <= MAX_LOG_MESSAGE_CHARS) return message;
    return `${message.slice(0, MAX_LOG_MESSAGE_CHARS)} ...[truncated ${message.length - MAX_LOG_MESSAGE_CHARS} chars]`;
}

function shouldSuppressNoisyLog(level, args = []) {
    const signature = buildLogSignature(level, args);
    if (!signature) return false;
    if (signature === `${level}:stream-write-noise`) return true;
    const now = Date.now();
    const lastSeenAt = noisyLogSignatures.get(signature) || 0;
    noisyLogSignatures.set(signature, now);
    if (lastSeenAt && (now - lastSeenAt) < LOG_SUPPRESSION_WINDOW_MS) return true;

    for (const [key, seenAt] of noisyLogSignatures.entries()) {
        if ((now - seenAt) > NOISY_LOG_SIGNATURE_TTL_MS) noisyLogSignatures.delete(key);
    }
    return false;
}

function truncateLogValue(value, maxLength = 255) {
    if (value == null) return null;
    const normalized = String(value).trim();
    if (!normalized) return null;
    return normalized.length > maxLength ? normalized.slice(0, maxLength) : normalized;
}

function normalizeLogUserId(value) {
    const parsed = Number.parseInt(String(value || '').trim(), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function normalizeLogMobile(value) {
    const digits = String(value || '').replace(/\D/g, '');
    if (!digits) return null;
    if (digits.length === 10) return digits;
    return digits.length > 10 ? digits.slice(-10) : digits;
}

function normalizeLogEmail(value) {
    const email = String(value || '').trim().toLowerCase();
    return email || null;
}

function normalizeLogPan(value) {
    const pan = String(value || '').trim().toUpperCase();
    return PAN_REGEX.test(pan) ? pan : null;
}

function findFirstPresentValue(sources, keys = []) {
    for (const source of sources) {
        if (!source || typeof source !== 'object') continue;
        for (const key of keys) {
            if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
            const value = source[key];
            if (value == null) continue;
            if (typeof value === 'string' && !value.trim()) continue;
            return value;
        }
    }
    return null;
}

function extractUserLogFields(req) {
    if (!req || typeof req !== 'object') {
        return {
            userId: null,
            mobileNumber: null,
            email: null,
            panNumber: null
        };
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const query = req.query && typeof req.query === 'object' ? req.query : {};
    const params = req.params && typeof req.params === 'object' ? req.params : {};
    const headers = req.headers && typeof req.headers === 'object' ? req.headers : {};
    const reqUser = req.user && typeof req.user === 'object' ? req.user : {};
    const sources = [reqUser, body, query, params, headers];

    const customerId = String(findFirstPresentValue(sources, [
        'customerId',
        'customer_id',
        'clientCustomerId'
    ]) || '').trim();
    const derivedCustomerMobile = customerId.includes('@')
        ? normalizeLogMobile(customerId.split('@')[0])
        : null;

    return {
        userId: normalizeLogUserId(findFirstPresentValue(sources, ['userId', 'user_id', 'userid', 'x-user-id'])),
        mobileNumber: derivedCustomerMobile || normalizeLogMobile(findFirstPresentValue(sources, [
            'mobile',
            'mobileNumber',
            'mobile_number',
            'phone',
            'phoneNumber',
            'contactNo',
            'contact_number',
            'beneficiaryMobile',
            'x-user-mobile'
        ])),
        email: normalizeLogEmail(findFirstPresentValue(sources, ['email', 'userEmail', 'x-user-email'])),
        panNumber: normalizeLogPan(findFirstPresentValue(sources, [
            'pan',
            'panNumber',
            'pan_number',
            'x-user-pan'
        ]))
    };
}

function buildRequestLogContext(req) {
    const userFields = extractUserLogFields(req);
    return {
        requestId: truncateLogValue(
            req.headers?.['x-request-id'] || req.headers?.['x-correlation-id'] || crypto.randomUUID(),
            128
        ),
        method: truncateLogValue(req.method, 16),
        path: truncateLogValue(req.originalUrl || req.url, 1024),
        ipAddress: truncateLogValue(getClientIp(req), 100),
        userAgent: truncateLogValue(req.headers?.['user-agent'], 500),
        ...userFields
    };
}

const getLogFilePathForToday = () => {
    const date = new Date().toISOString().slice(0, 10);
    return path.join(logDir, `${date}.log`);
};

const getAaLogFilePathForToday = () => {
    const date = new Date().toISOString().slice(0, 10);
    return path.join(logDir, `aa-${date}.log`);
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
    if (!FILE_LOGGING_ENABLED) return;
    try {
        const timestamp = new Date().toISOString();
        const message = args
            .map((arg) => {
                const serialized = serializeForFileLog(arg);
                return typeof serialized === 'string' ? serialized : JSON.stringify(serialized);
            })
            .join(' ');
        const boundedMessage = truncateLogMessage(message);
        fs.appendFileSync(getLogFilePathForToday(), `${timestamp} [${level}] ${boundedMessage}\n`, 'utf8');
    } catch (_error) {
        // Avoid recursive logging failures.
    }
};

const persistBackendConsoleLog = (level, args) => {
    if (!BACKEND_CONSOLE_LOG_DB_ENABLED) return;
    if (!backendConsoleLogsTableReady) return;
    if (logPersistenceStorage.getStore()) return;
    if (Date.now() < backendConsoleLogsDbCircuitOpenUntil) return;

    const context = requestContextStorage.getStore() || {};
    const serializedArgs = args.map((arg) => serializeForFileLog(arg));
    const message = serializedArgs
        .map((entry) => (typeof entry === 'string' ? entry : JSON.stringify(entry)))
        .join(' ');
    const boundedMessage = truncateLogMessage(message);

    const argsJson = serializedArgs.length ? serializedArgs : null;

    logPersistenceStorage.run(true, async () => {
        try {
            await db.execute(
                `INSERT INTO backend_console_logs
                 (request_id, log_level, message_text, args_json, method, route_path, ip_address, user_agent, user_id, mobile_number, email, pan_number)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    context.requestId || null,
                    level,
                    boundedMessage || null,
                    argsJson ? JSON.stringify(argsJson) : null,
                    context.method || null,
                    context.path || null,
                    context.ipAddress || null,
                    context.userAgent || null,
                    context.userId || null,
                    context.mobileNumber || null,
                    context.email || null,
                    context.panNumber || null
                ]
            );
        } catch (error) {
            if (error && (error.code === 'ETIMEDOUT' || error.code === 'PROTOCOL_SEQUENCE_TIMEOUT' || /timedout/i.test(String(error.message || '')))) {
                backendConsoleLogsDbCircuitOpenUntil = Date.now() + BACKEND_CONSOLE_LOG_DB_COOLDOWN_MS;
            }
            originalConsole.error('Backend Console Log DB Persist Error:', error.message);
        }
    });
};

const logAaEvent = (event, details = {}) => {
    try {
        const timestamp = new Date().toISOString();
        const payload = serializeForFileLog({
            at: timestamp,
            event: String(event || '').trim() || 'AA_EVENT',
            ...details
        });
        fs.appendFileSync(getAaLogFilePathForToday(), `${JSON.stringify(payload)}\n`, 'utf8');
    } catch (_error) {
        // Avoid recursive logging failures.
    }
};

console.log = (...args) => {
    if (shouldSuppressNoisyLog('LOG', args)) return;
    appendLineToDailyLog('LOG', args);
    persistBackendConsoleLog('LOG', args);
    originalConsole.log(...args);
};
console.warn = (...args) => {
    if (shouldSuppressNoisyLog('WARN', args)) return;
    appendLineToDailyLog('WARN', args);
    persistBackendConsoleLog('WARN', args);
    originalConsole.warn(...args);
};
console.error = (...args) => {
    if (shouldSuppressNoisyLog('ERROR', args)) return;
    appendLineToDailyLog('ERROR', args);
    persistBackendConsoleLog('ERROR', args);
    originalConsole.error(...args);
};
console.info = (...args) => {
    if (shouldSuppressNoisyLog('INFO', args)) return;
    appendLineToDailyLog('INFO', args);
    persistBackendConsoleLog('INFO', args);
    originalConsole.info(...args);
};

const warnMissingEnvVars = (names, resolvedValues = {}) => {
    const missing = names.filter((name) => {
        const value = Object.prototype.hasOwnProperty.call(resolvedValues, name)
            ? resolvedValues[name]
            : process.env[name];
        return !String(value || '').trim();
    });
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
    'SIGNZY_ONBOARDINGS_EXECUTE_URL',
    'SIGNZY_ONBOARDING_AUTH_TOKEN',
    'SIGNZY_ONBOARDING_MERCHANT_ID',
    'SIGNZY_ONBOARDING_CALLBACK_SECRET',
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
], {
    SIGNZY_ONBOARDINGS_EXECUTE_URL,
    SIGNZY_ONBOARDING_AUTH_TOKEN,
    SIGNZY_ONBOARDING_MERCHANT_ID,
    SIGNZY_ONBOARDING_CALLBACK_SECRET
});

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

    const extraOrigins = [
        process.env.PUBLIC_APP_BASE_URL,
        process.env.APP_BASE_URL,
        process.env.REACT_APP_PUBLIC_URL
    ];

    extraOrigins.forEach((value) => {
        const trimmed = String(value || '').trim();
        if (!trimmed) return;
        try {
            const parsed = new URL(trimmed);
            defaults.push(parsed.origin);
        } catch (_e) {
            // Ignore invalid URLs in env.
        }
    });

    return new Set([...defaults, ...configured]);
};

const allowedOrigins = parseAllowedOrigins();
const CORS_ALLOW_NULL_ORIGIN = String(process.env.CORS_ALLOW_NULL_ORIGIN || 'false').trim().toLowerCase() === 'true';
app.use(helmet({
    crossOriginResourcePolicy: false
}));
app.use(cors({
    origin(origin, callback) {
        if (!origin) return callback(null, true); // curl/postman/no-origin
        if (origin === 'null' && CORS_ALLOW_NULL_ORIGIN) return callback(null, true);
        if (allowedOrigins.has(origin)) return callback(null, true);
        return callback(null, false);
    }
}));

const ADMIN_DB_NAME = String(process.env.ADMIN_DB_NAME || 'admin').trim() || 'admin';
const rateLimitService = createRateLimitService({
    db,
    adminDbName: ADMIN_DB_NAME,
    getClientIp: (req) => getClientIp(req),
    env: process.env,
    logger: console
});
const {
    RATE_LIMIT_SETTING_DEFINITIONS,
    captureRawBody,
    hitRateLimit,
    getLockState,
    noteAuthFailure,
    clearAuthFailures,
    normalizeRateLimitSettingValue,
    ensureRateLimitSettingsTable,
    refreshRateLimitSettingsCache,
    getConfiguredRateLimitNumber,
    attachRateLimitMiddleware
} = rateLimitService;

app.use(bodyParser.json({ limit: '25mb', verify: captureRawBody }));
app.use(bodyParser.urlencoded({ extended: true, limit: '25mb', verify: captureRawBody }));
attachRateLimitMiddleware(app);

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
    const requestContext = buildRequestLogContext(req);

    requestContextStorage.run(requestContext, () => {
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
            requestId: requestContext.requestId,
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
                requestId: requestContext.requestId,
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
// Serve sanction-letter static assets (logo, signature, footer) via /assets/sanction-letter/*.
// Also expose via /api/sl-asset/:name for environments where express.static may be bypassed (e.g. Vercel routing).
app.use('/assets/sanction-letter', express.static(path.join(__dirname, 'assets/sanction-letter')));
const SANCTION_LETTER_ASSET_MIME = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml'
};
app.get('/api/sl-asset/:name', (req, res) => {
    const safeName = String(req.params.name || '').replace(/[^a-zA-Z0-9._-]/g, '');
    if (!safeName) return res.status(400).end();
    const ext = path.extname(safeName).toLowerCase();
    const mime = SANCTION_LETTER_ASSET_MIME[ext];
    if (!mime) return res.status(400).end();
    const filePath = path.join(__dirname, 'assets/sanction-letter', safeName);
    if (!fs.existsSync(filePath)) return res.status(404).end();
    res.set('Content-Type', mime);
    res.set('Cache-Control', 'public, max-age=86400');
    res.set('Access-Control-Allow-Origin', '*');
    fs.createReadStream(filePath).pipe(res);
});
// 1. Root and Health Checks
app.get('/', (req, res) => res.json({ status: 'ok', message: 'Fintech Cloud API' }));

// --- 0. Audit Helper ---
const parseInteger = (value, fallback) => {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : fallback;
};

const normalizeUserIdForForeignKey = (value) => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed <= 0) {
        return null;
    }
    return parsed;
};

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const isProduction = process.env.NODE_ENV === 'production';
const ALLOW_MOCK_OTP = String(process.env.ALLOW_MOCK_OTP || '').toLowerCase() === 'true' && !isProduction;

process.on('unhandledRejection', (reason) => {
    console.error('[SYSTEM_UNHANDLED_REJECTION]', reason);
});

process.on('uncaughtException', (error) => {
    if (isWriteEpipeValue(error)) return;
    console.error('[SYSTEM_UNCAUGHT_EXCEPTION]', error);
});

function getSanctionRetryDelayMinutes(nextAttemptCount) {
    const multiplier = Math.pow(2, Math.max(0, Number(nextAttemptCount || 1) - 1));
    return Math.min(240, SANCTION_EMAIL_RETRY_BASE_MINUTES * multiplier);
}

async function attemptSanctionEmailForLoan(
    loanId,
    { recipientEmailOverride = null, preserveStage = false } = {}
) {
    const rows = await db.query(
        `SELECT lj.loan_id, lj.user_id, lj.email, lj.mobile_number,
                COALESCE(
                    NULLIF(TRIM(lj.customer_name), ''),
                    NULLIF(TRIM(uid.full_name), ''),
                    NULLIF(TRIM(um.full_name), ''),
                    NULLIF(TRIM(pm.fullname), '')
                ) AS customer_name,
                lj.customer_address, lj.date_of_birth, lj.pan_number, lj.aadhaar_last4,
                lj.sanctioned_amount, lj.processing_fee, lj.gst_amount, lj.final_disbursement, lj.tenure_days, lj.selected_tenure_days,
                lj.total_interest_charge, lj.total_repayment_amount, lj.repayment_date, lj.bank_name, lj.account_last4,
                lj.ifsc_code, lj.sanction_letter_html, lj.borrower_signature_data, lj.borrower_signature_signed_at,
                COALESCE(uid.id, um.id) AS resolved_user_id
         FROM loan_journeys lj
         LEFT JOIN users uid ON uid.id = lj.user_id
         LEFT JOIN users um ON uid.id IS NULL
            AND lj.mobile_number IS NOT NULL
            AND TRIM(lj.mobile_number) <> ''
            AND RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(um.mobile_number), '+', ''), '-', ''), ' ', ''), '(', ''), 10) =
                RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(lj.mobile_number), '+', ''), '-', ''), ' ', ''), '(', ''), 10)
         LEFT JOIN pan_details pm
            ON lj.mobile_number IS NOT NULL
           AND TRIM(lj.mobile_number) <> ''
           AND RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(pm.mobile_number), '+', ''), '-', ''), ' ', ''), '(', ''), 10) =
               RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(lj.mobile_number), '+', ''), '-', ''), ' ', ''), '(', ''), 10)
         WHERE lj.loan_id = ?
         LIMIT 1`,
        [loanId]
    );
    if (!rows.length) {
        throw new Error('Loan ID not found');
    }

    const row = rows[0];
    const ledgerSnapshot = await loanLedgerService.loadLedgerSnapshot(row.loan_id);
    const latestCollection = ledgerSnapshot?.latestCollection || null;
    const latestDisbursal = ledgerSnapshot?.latestDisbursal || null;
    const resolvedFinalDisbursement = Number(
        row.final_disbursement
        || latestCollection?.metadata?.disbursedAmount
        || latestDisbursal?.amount
        || latestCollection?.amount
        || 0
    );
    const fb = resolvedFinalDisbursement;
    const pf = Number.isFinite(Number(row.processing_fee)) ? Number(row.processing_fee) : 0;
    const gst = Number.isFinite(Number(row.gst_amount)) ? Number(row.gst_amount) : 0;
    const derivedSanctioned = fb > 0 
        ? ((pf > 0 && gst > 0) ? (fb + pf + gst) : Math.round(fb / (1 - PROCESSING_FEE_RATE - (PROCESSING_FEE_RATE * GST_ON_FEE_RATE))))
        : 0;
    const resolvedSanctionedAmount = Number(
        row.sanctioned_amount
        || latestCollection?.metadata?.sanctionedAmount
        || latestDisbursal?.metadata?.sanctionedAmount
        || derivedSanctioned
        || 0
    );
    const resolvedProcessingFee = Number(
        row.processing_fee
        || latestCollection?.metadata?.processingFee
        || Math.round(resolvedSanctionedAmount * PROCESSING_FEE_RATE)
        || 0
    );
    const resolvedGstAmount = Number(
        row.gst_amount
        || latestCollection?.metadata?.gstAmount
        || Math.round(resolvedProcessingFee * GST_ON_FEE_RATE)
        || 0
    );
    const resolvedTenureDays = resolveSanctionTenureDays({
        tenureDays: row.selected_tenure_days || row.tenure_days || null
    });
    if (!Number.isFinite(resolvedTenureDays) || resolvedTenureDays <= 0) {
        throw new Error('Unable to resolve loan tenure for sanction letter');
    }
    const resolvedTotalInterestCharge = Number.isFinite(Number(row.total_interest_charge)) && Number(row.total_interest_charge) > 0
        ? Number(row.total_interest_charge)
        : (
            Number.isFinite(Number(latestCollection?.metadata?.totalInterestCharge))
            && Number(latestCollection?.metadata?.totalInterestCharge) > 0
                ? Number(latestCollection.metadata.totalInterestCharge)
                : Math.round(resolvedSanctionedAmount * DEFAULT_DAILY_INTEREST_RATE * resolvedTenureDays)
        );
    const resolvedTotalRepaymentAmount = Number.isFinite(Number(row.total_repayment_amount)) && Number(row.total_repayment_amount) > 0
        ? Number(row.total_repayment_amount)
        : (
            Number.isFinite(Number(latestCollection?.metadata?.totalRepaymentAmount))
            && Number(latestCollection?.metadata?.totalRepaymentAmount) > 0
                ? Number(latestCollection.metadata.totalRepaymentAmount)
                : Math.round(resolvedSanctionedAmount + resolvedTotalInterestCharge)
        );
    const normalizedEmail = String(recipientEmailOverride || row.email || '').trim().toLowerCase();
    if (normalizedEmail && !EMAIL_REGEX.test(normalizedEmail)) {
        throw new Error('Loan journey email is invalid');
    }

    const letterContent = buildSanctionLetterContent({
        loanId: row.loan_id,
        customerName: row.customer_name,
        customerAddress: row.customer_address,
        dateOfBirth: row.date_of_birth,
        borrowerSignatureDataUri: row.borrower_signature_data || null,
        borrowerSignatureSignedAt: row.borrower_signature_signed_at || null,
        mobile: row.mobile_number,
        email: normalizedEmail,
        panNumber: row.pan_number,
        aadhaarLast4: row.aadhaar_last4,
        bankName: row.bank_name,
        ifscCode: row.ifsc_code,
        accountLast4: row.account_last4,
        sanctionedAmount: resolvedSanctionedAmount,
        processingFee: resolvedProcessingFee,
        gstAmount: resolvedGstAmount,
        finalDisbursement: resolvedFinalDisbursement,
        disbursedAt: row.disbursed_at || latestCollection?.metadata?.disbursedAt || null,
        repaymentDate: row.repayment_date || null,
        tenureDays: resolvedTenureDays,
        totalInterestCharge: resolvedTotalInterestCharge,
        totalRepaymentAmount: resolvedTotalRepaymentAmount
    });
    const renderedSanctionHtml = String(letterContent?.html || '').trim();
    if (renderedSanctionHtml) {
        await db.execute(
            `UPDATE loan_journeys
             SET sanction_letter_html = ?, updated_at = NOW()
             WHERE loan_id = ?`,
            [renderedSanctionHtml, loanId]
        );
        await db.execute(
            `INSERT INTO sanction_letter_documents
             (loan_id, user_id, document_status, sanction_letter_html, generated_source, generated_at, updated_at)
             VALUES (?, ?, 'AVAILABLE', ?, 'EMAIL_SEND_REFRESH', NOW(), NOW())
             ON DUPLICATE KEY UPDATE
               user_id = VALUES(user_id),
               document_status = 'AVAILABLE',
               sanction_letter_html = VALUES(sanction_letter_html),
               generated_source = VALUES(generated_source),
               generated_at = NOW(),
               updated_at = NOW()`,
            [loanId, normalizeUserIdForForeignKey(row.resolved_user_id), renderedSanctionHtml]
        );
    }

    let emailDeliveryStatus = 'SKIPPED';
    let emailDeliveryError = null;
    if (normalizedEmail) {
        try {
            await sendSanctionEmail(normalizedEmail, row.loan_id, letterContent);
            emailDeliveryStatus = 'SENT';
        } catch (error) {
            emailDeliveryStatus = 'FAILED';
            emailDeliveryError = error.message;
            console.error('[SANCTION_EMAIL] Email delivery failed, continuing journey', {
                loanId: row.loan_id,
                email: normalizedEmail,
                error: error.message
            });
        }
    } else {
        console.warn('[SANCTION_EMAIL] No email on file; skipping email delivery', { loanId: row.loan_id });
    }
    if (normalizedEmail && emailDeliveryStatus !== 'SENT') {
        throw new Error(emailDeliveryError || 'Sanction email delivery failed');
    }
    if (preserveStage) {
        await db.execute(
            `UPDATE loan_journeys
             SET sanction_letter_sent_at = NOW()
             WHERE loan_id = ?`,
            [loanId]
        );
    } else {
        await db.execute(
            `UPDATE loan_journeys
             SET stage = CASE
                     WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN stage
                     ELSE 'SUMMARY_CONFIRMED'
                 END,
                 sanction_letter_sent_at = NOW()
             WHERE loan_id = ?`,
            [loanId]
        );
    }
    await loanLedgerService.syncLoanOperationalState(loanId);

    return {
        ...row,
        email_sent: Boolean(normalizedEmail && emailDeliveryStatus === 'SENT'),
        sent_email: normalizedEmail || null,
        email_delivery_status: emailDeliveryStatus,
        email_delivery_error: emailDeliveryError
    };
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

    if (!HUBBLE_VOUCHER_ENABLED) {
        return {
            loan_id: loan.loan_id,
            user_id: Number.isFinite(Number(loan.user_id)) ? Number(loan.user_id) : null,
            email: String(loan.email || '').trim().toLowerCase() || null,
            product_id: productId,
            product_title: productTitle || null,
            reference_id: resolvedReferenceId,
            amount: Number(amount || 0),
            status: 'DISABLED',
            disabled: true,
            vouchers: [],
            request_payload: requestPayload,
            response_payload: {
                message: 'Hubble voucher flow is disabled'
            }
        };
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
    if (!HUBBLE_VOUCHER_ENABLED) {
        return;
    }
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

const resolveDigilockerCallbackUrl = () => {
    if (/\/api\/digilocker\/eaadhaar(?:[?#].*)?$/i.test(SIGNZY_DIGILOCKER_CALLBACK_URL)) {
        return SIGNZY_DIGILOCKER_CALLBACK_URL;
    }

    const appBase = String(
        process.env.PUBLIC_BASE_URL
        || process.env.PUBLIC_APP_BASE_URL
        || process.env.APP_BASE_URL
        || process.env.REACT_APP_PUBLIC_URL
        || ''
    ).trim();

    if (appBase) {
        try {
            return new URL('/api/digilocker/eaadhaar', new URL(appBase).origin).toString();
        } catch (_error) {
            // Ignore URL construction failures and fall back to any configured value.
        }
    }

    return SIGNZY_DIGILOCKER_CALLBACK_URL || null;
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

const FINDUIT_SESSION_REUSE_MAX_AGE_MS = Math.max(60 * 1000, Number(process.env.FINDUIT_SESSION_REUSE_MAX_AGE_MS || 15 * 60 * 1000));

const shouldReuseFinduitSession = (session) => {
    if (!session?.id) return false;
    if (!isReusableFinduitConsentStatus(session.last_event_status || session.status)) return false;

    const redirectUrl = String(session.redirect_url || '').trim();
    if (!redirectUrl) return false;

    const sessionUpdatedAtMs = new Date(session.updated_at || session.created_at || 0).getTime();
    if (!Number.isFinite(sessionUpdatedAtMs) || (Date.now() - sessionUpdatedAtMs) > FINDUIT_SESSION_REUSE_MAX_AGE_MS) {
        return false;
    }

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

const insertAccountAggregatorLog = async (req, details = {}) => {
    try {
        const result = await executeWebhookDb(
            `INSERT INTO account_aggregator
             (general_webhook_log_id, source, provider, consent_handle, consent_id, session_id, status, redirect_target, user_id, mobile_number, debug_event, current_url, request_payload, response_payload, headers_json, ip_address, user_agent)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                details.generalWebhookLogId || null,
                details.source || null,
                details.provider || null,
                details.consentHandle || null,
                details.consentId || null,
                details.sessionId || null,
                details.status || null,
                details.redirectTarget || null,
                details.userId || null,
                details.mobileNumber || null,
                details.debugEvent || null,
                details.currentUrl || null,
                JSON.stringify(details.requestPayload || {}),
                JSON.stringify(details.responsePayload || {}),
                JSON.stringify(details.headersJson || {}),
                details.ipAddress || (req ? getClientIp(req) : null),
                String(details.userAgent || req?.headers?.['user-agent'] || '').slice(0, 500)
            ]
        );
        return result.insertId || null;
    } catch (error) {
        console.error('Account Aggregator Log Error:', error.message);
        return null;
    }
};

const PAYU_WEBHOOK_SENSITIVE_KEYS = new Set([
    'card_number',
    'cardnumber',
    'card_token',
    'cardtoken',
    'card',
    'cvv',
    'cvc',
    'expiry',
    'exp_month',
    'exp_year',
    'card_expiry',
    'auth',
    'authorization',
    'authorization_token',
    'payer_identifier',
    'payer_id',
    'payerid',
    'customer_email',
    'customeremail',
    'email',
    'payer_email',
    'firstname',
    'lastname',
    'phone',
    'mobile',
    'mobile_number',
    'contact',
    'address1',
    'address2',
    'address3',
    'zip',
    'zipcode',
    'pincode',
    'pan'
]);

const PAYU_WEBHOOK_HEADER_ALLOWLIST = new Set([
    'content-type',
    'content-length',
    'user-agent',
    'x-request-id',
    'x-correlation-id',
    'x-forwarded-for',
    'x-real-ip',
    'host'
]);

function hashWebhookLookupValue(value) {
    const normalized = String(value || '').trim();
    if (!normalized) return null;
    return crypto.createHmac('sha256', PAYU_WEBHOOK_PII_HASH_SECRET)
        .update(normalized)
        .digest('hex');
}

function redactPayuWebhookValue(key, value) {
    const normalizedKey = String(key || '').trim().toLowerCase();
    if (!normalizedKey) return value;

    if (PAYU_WEBHOOK_SENSITIVE_KEYS.has(normalizedKey)) {
        if (normalizedKey === 'email') {
            return hashWebhookLookupValue(value);
        }
        if (normalizedKey === 'mobile' || normalizedKey === 'mobile_number' || normalizedKey === 'phone' || normalizedKey === 'contact') {
            return hashWebhookLookupValue(value);
        }
        return '[REDACTED]';
    }

    return value;
}

function redactPayuWebhookPayload(payload, depth = 0) {
    if (payload == null) return payload;
    if (Array.isArray(payload)) {
        return payload.map((item) => redactPayuWebhookPayload(item, depth + 1));
    }
    if (typeof payload !== 'object') {
        return payload;
    }

    const redacted = {};
    for (const [key, value] of Object.entries(payload)) {
        const normalizedKey = String(key || '').trim().toLowerCase();
        if (PAYU_WEBHOOK_SENSITIVE_KEYS.has(normalizedKey)) {
            redacted[key] = redactPayuWebhookValue(normalizedKey, value);
            continue;
        }

        if (typeof value === 'object' && value !== null) {
            redacted[key] = redactPayuWebhookPayload(value, depth + 1);
            continue;
        }

        redacted[key] = value;
    }
    return redacted;
}

function redactPayuWebhookHeaders(headers = {}) {
    const redacted = {};
    for (const [key, value] of Object.entries(headers || {})) {
        const normalizedKey = String(key || '').trim().toLowerCase();
        if (!PAYU_WEBHOOK_HEADER_ALLOWLIST.has(normalizedKey)) {
            continue;
        }
        if (normalizedKey === 'authorization' || normalizedKey === 'x-request-id' || normalizedKey === 'x-correlation-id') {
            redacted[key] = '[REDACTED]';
            continue;
        }
        redacted[key] = Array.isArray(value) ? value.map((item) => String(item || '')).join(', ') : String(value || '');
    }
    return redacted;
}

const insertPayuWebhookEvent = async (req, details = {}) => {
    try {
        const requestPayload = details.requestPayload !== undefined ? details.requestPayload : (req?.body || req?.rawBody || {});
        const responsePayload = details.responsePayload !== undefined ? details.responsePayload : (req?.body || req?.rawBody || {});
        const headersJson = details.headersJson !== undefined ? details.headersJson : (req?.headers || {});
        const hashedMobile = hashWebhookLookupValue(details.mobileNumber);
        const hashedEmail = hashWebhookLookupValue(details.email);
        const normalizedTxnId = String(details.txnid || '').trim();
        const normalizedMihpayid = String(details.mihpayid || '').trim();
        const normalizedEventType = String(details.eventType || details.status || 'PAYU_WEBHOOK').trim() || 'PAYU_WEBHOOK';
        const sanitizedRequestPayload = redactPayuWebhookPayload(requestPayload);
        const sanitizedResponsePayload = redactPayuWebhookPayload(responsePayload);
        const sanitizedHeaders = redactPayuWebhookHeaders(headersJson);
        const result = await executeWebhookDb(
            `INSERT INTO payu_webhook_events
             (loan_id, user_id, mobile_number, email, mobile_number_hmac, email_hmac, txnid, mihpayid, provider_name, event_type, payment_status, amount, hash_valid, verified, settlement_status, signature, request_payload, response_payload, headers_json, ip_address, user_agent)
             VALUES (?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                details.loanId || null,
                details.userId || null,
                hashedMobile || null,
                hashedEmail || null,
                normalizedTxnId,
                normalizedMihpayid,
                details.providerName || 'PAYU',
                normalizedEventType,
                details.paymentStatus || null,
                typeof details.amount === 'undefined' ? null : details.amount,
                details.hashValid ? 1 : 0,
                details.verified ? 1 : 0,
                details.settlementStatus || null,
                details.signature || null,
                JSON.stringify(sanitizedRequestPayload || {}),
                JSON.stringify(sanitizedResponsePayload || {}),
                JSON.stringify(sanitizedHeaders || {}),
                details.ipAddress || (req ? getClientIp(req) : null),
                String(details.userAgent || req?.headers?.['user-agent'] || '').slice(0, 500)
            ]
        );
        return result.insertId || null;
    } catch (error) {
        console.error('PayU Webhook Log Error:', error.message);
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
        consentStatusNode?.consent_id ||
        payload?.consentid ||
        payload?.consentId ||
        payload?.consent_id ||
        ''
    ).trim() || null;
    const consentHandle = String(
        consentStatusNode?.consentHandle ||
        consentStatusNode?.consent_handle ||
        payload?.consentHandle ||
        payload?.consent_handle ||
        ''
    ).trim() || null;
    const sessionId = String(
        consentStatusNode?.sessionId ||
        consentStatusNode?.session_id ||
        payload?.sessionId ||
        payload?.session_id ||
        payload?.requestId ||
        payload?.request_id ||
        ''
    ).trim() || null;
    const consentStatus = String(
        consentStatusNode?.consentStatus ||
        payload?.consentStatus ||
        payload?.status ||
        ''
    ).trim() || null;
    const customerId = String(payload?.customerId || payload?.customer_id || '').trim() || null;
    const mobileNumber = customerId && customerId.includes('@')
        ? String(customerId.split('@')[0] || '').trim() || null
        : String(payload?.mobileNumber || payload?.mobile_number || payload?.mobile || '').trim() || null;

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
        sessionId,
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
        return [
            'aadhaar',
            'aadhar',
            'aadhaar_number',
            'aadhar_number',
            'aadhaarno',
            'aadharnumber',
            'masked_uid',
            'maskeduid',
            'masked_aadhaar_number',
            'maskedaadhaarnumber',
            'aadhaar_last4',
            'aadhaarlast4'
        ].includes(normalizedKey)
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

// Mirrors supportRoutes.js's normalizeSalaryBracketRange so the webhook-driven
// salary computation can use the same declared-employer hint as the interactive
// check-eligibility/user-data paths.
function normalizeSalaryBracketRange(bracket = '') {
    const normalized = String(bracket || '').trim().toUpperCase();
    if (normalized === '25K_40K') return { min: 25000, max: 40000, label: '25K_40K' };
    if (normalized === '40K_60K') return { min: 40000, max: 60000, label: '40K_60K' };
    if (normalized === '60K_80K') return { min: 60000, max: 80000, label: '60K_80K' };
    if (normalized === 'ABOVE_80K') return { min: 80000, max: null, label: 'ABOVE_80K' };
    return null;
}

async function getUserSalaryHint(mobileNumber) {
    const mobile = String(mobileNumber || '').trim();
    if (!mobile) return { hintCompanyName: null, hintSalaryBracket: null };
    try {
        const rows = await db.query(
            `SELECT company_name, salary_bracket
             FROM user_salary_hints
             WHERE mobile_number = ?
             ORDER BY updated_at DESC, id DESC
             LIMIT 1`,
            [mobile]
        );
        const row = rows?.[0];
        if (!row) return { hintCompanyName: null, hintSalaryBracket: null };
        return {
            hintCompanyName: String(row.company_name || '').trim() || null,
            hintSalaryBracket: normalizeSalaryBracketRange(row.salary_bracket)
        };
    } catch (error) {
        console.error('User salary hint fetch error (webhook ingest):', error.message);
        return { hintCompanyName: null, hintSalaryBracket: null };
    }
}

const SALARY_CONFIDENCE_RANK = { HIGH: 3, MEDIUM: 2, LOW: 1 };

function extractSalaryFromTransactions(accounts = [], hintOptions = {}) {
    const accountResults = (Array.isArray(accounts) ? accounts : []).map((account, accountIndex) => {
        const transactions = Array.isArray(account?.transactions) ? account.transactions : [];
        const detailed = analyzeAaSalaryDetailed(transactions, hintOptions);
        return { accountIndex, account, detailed };
    });

    const accountCandidates = accountResults
        .filter((item) => item.detailed.salary)
        .map((item) => {
            const inferredSalary = item.detailed.salary;
            const latestSalaryDateMs = inferredSalary.latestSalaryDate ? new Date(inferredSalary.latestSalaryDate).getTime() : 0;
            return {
                ...item,
                inferredSalary,
                confidenceRank: SALARY_CONFIDENCE_RANK[inferredSalary.confidence] || 0,
                latestSalaryDateMs: Number.isFinite(latestSalaryDateMs) ? latestSalaryDateMs : 0,
                salaryWindowMonths: Number(inferredSalary.salaryWindowMonths || inferredSalary.matchedMonthCount || 0)
            };
        });

    if (!accountCandidates.length) {
        // Prefer the account that at least carried recent data when explaining why nothing qualified.
        const explained = accountResults
            .sort((left, right) => (right.detailed.dataCoverage?.transactionCount || 0) - (left.detailed.dataCoverage?.transactionCount || 0))[0] || null;
        return {
            salaryAmount: null,
            latestSalaryAmount: null,
            latestSalaryDate: null,
            latestSalaryNarration: null,
            salaryWindowMonths: 0,
            salaryCreditCount: 0,
            salaryDetectionMode: null,
            salaryConfidence: null,
            salaryRejectionReason: explained?.detailed?.rejectionReason || 'NO_TRANSACTIONS',
            salaryAccount: explained?.account || null
        };
    }

    const bestCandidate = accountCandidates
        .sort((left, right) => {
            if (right.confidenceRank !== left.confidenceRank) return right.confidenceRank - left.confidenceRank;
            if (right.salaryWindowMonths !== left.salaryWindowMonths) return right.salaryWindowMonths - left.salaryWindowMonths;
            if (right.latestSalaryDateMs !== left.latestSalaryDateMs) return right.latestSalaryDateMs - left.latestSalaryDateMs;
            return (right.inferredSalary.monthlySalary || 0) - (left.inferredSalary.monthlySalary || 0);
        })[0];

    return {
        salaryAmount: bestCandidate.inferredSalary.monthlySalary,
        latestSalaryAmount: bestCandidate.inferredSalary.latestSalaryAmount,
        latestSalaryDate: bestCandidate.inferredSalary.latestSalaryDate,
        latestSalaryNarration: bestCandidate.inferredSalary.latestSalaryNarration,
        salaryWindowMonths: bestCandidate.salaryWindowMonths,
        salaryCreditCount: bestCandidate.inferredSalary.salaryCreditCountLastWindowMonths || bestCandidate.inferredSalary.salaryCreditCountLast3Months || 0,
        salaryCreditDayOfMonth: bestCandidate.inferredSalary.meanSalaryCreditDayOfMonth || null,
        salaryDetectionMode: bestCandidate.inferredSalary.salaryDetectionMode || null,
        salaryConfidence: bestCandidate.inferredSalary.confidence || null,
        salaryRejectionReason: null,
        salaryAccount: bestCandidate.account || null
    };
}


function buildCamsSalaryProfile(payload = {}, normalized = {}, model = null, hintOptions = {}) {
    if (!model?.accounts?.length) return null;

    const accounts = model.accounts;
    const fullName = extractNameFromPayload(payload);
    const txnSalary = extractSalaryFromTransactions(accounts, {
        ...(hintOptions || {}),
        // The account holder's name lets the engine recognise their own transfers between accounts.
        customerName: hintOptions?.customerName || fullName || null,
        referenceDate: hintOptions?.referenceDate || new Date()
    });
    const salaryAccount = txnSalary.salaryAccount || accounts[0] || null;
    const ifscCode = extractIfscCodeFromPayload(payload);
    const mobileNumber = normalized?.mobileNumber || null;
    const accountLast4 = getMaskedAccountLast4(
        salaryAccount?.accountNumberMasked
        || accounts[0]?.accountNumberMasked
    );

    return {
        consentId: normalized?.consentId || null,
        consentHandle: normalized?.consentHandle || null,
        clienttxnid: normalized?.clienttxnid || null,
        txnid: normalized?.txnid || null,
        customerId: normalized?.customerId || null,
        mobileNumber,
        panNumber: String(payload?.pan || '').trim().toUpperCase() || null,
        aadhaarLast4: extractAadhaarLast4FromPayload(payload),
        fullName,
        bankName: salaryAccount?.bankName || accounts[0]?.bankName || null,
        accountType: salaryAccount?.accType || accounts[0]?.accType || null,
        accountNumberMasked: salaryAccount?.accountNumberMasked || accounts[0]?.accountNumberMasked || normalized?.maskedAccountNumber || null,
        accountLast4,
        ifscCode,
        salaryAmount: txnSalary.salaryAmount,
        latestSalaryAmount: txnSalary.latestSalaryAmount,
        latestSalaryDate: txnSalary.latestSalaryDate,
        latestSalaryNarration: txnSalary.latestSalaryNarration,
        salaryWindowMonths: txnSalary.salaryWindowMonths || 0,
        salaryCreditCount: txnSalary.salaryCreditCount,
        salaryCreditDayOfMonth: txnSalary.salaryCreditDayOfMonth || null,
        salaryDetectionMode: txnSalary.salaryDetectionMode || null,
        salaryConfidence: txnSalary.salaryConfidence || null,
        salaryRejectionReason: txnSalary.salaryRejectionReason || null
    };
}

function coerceObjectArray(value) {
    if (!value) return [];
    if (Array.isArray(value)) {
        return value.filter((item) => item && typeof item === 'object');
    }
    return typeof value === 'object' ? [value] : [];
}

function normalizeCamsProcessedTransaction(txn = {}, txnIndex = 0, defaults = {}) {
    if (!txn || typeof txn !== 'object') return null;

    return {
        categoryGroup: String(defaults.categoryGroup || 'DIRECT').trim().toUpperCase() || 'DIRECT',
        categoryName: defaults.categoryName == null ? null : String(defaults.categoryName).trim() || null,
        txnIndex,
        txnId: String(txn.txnId || txn.txn_id || txn.id || '').trim() || null,
        transactionTimestamp: String(txn.transactionTimestamp || txn.transaction_timestamp || txn.valueDate || txn.value_date || '').trim() || null,
        txnType: String(txn.type || defaults.defaultTxnType || 'CREDIT').trim().toUpperCase() || 'CREDIT',
        amount: normalizeDecimal(txn.amount),
        classification: String(txn.classification || '').trim() || null,
        counterParty: String(txn.counterParty || txn.counter_party || '').trim() || null,
        currentBalance: normalizeDecimal(txn.currentBalance || txn.current_balance),
        instrument: String(txn.instrument || '').trim() || null,
        txnMode: String(txn.mode || txn.txnMode || txn.txn_mode || '').trim() || null,
        narration: String(txn.narration || '').trim() || null,
        purpose: String(txn.purpose || '').trim() || null,
        referenceId: txn.reference == null ? null : String(txn.reference).trim() || null
    };
}

async function bulkInsertWebhookRows({ tableName, columns, rows = [], chunkSize = 100 }) {
    if (!tableName || !Array.isArray(columns) || !columns.length || !Array.isArray(rows) || !rows.length) {
        return 0;
    }

    const safeChunkSize = Math.max(1, Number(chunkSize) || 100);
    let insertedRows = 0;

    for (let start = 0; start < rows.length; start += safeChunkSize) {
        const chunk = rows.slice(start, start + safeChunkSize);
        const placeholders = chunk.map(() => `(${columns.map(() => '?').join(', ')})`).join(', ');
        const values = chunk.flat();
        await executeWebhookDb(
            `INSERT INTO ${tableName} (${columns.join(', ')}) VALUES ${placeholders}`,
            values
        );
        insertedRows += chunk.length;
    }

    return insertedRows;
}

function collectCamsProcessedEntities(txnData = {}) {
    const candidates = [
        txnData?.data?.entity,
        txnData?.data?.entities,
        txnData?.data?.accounts,
        txnData?.entity,
        txnData?.entities,
        txnData?.accounts,
        txnData?.account
    ];

    const entities = [];
    const seen = new Set();

    for (const candidate of candidates) {
        for (const entity of coerceObjectArray(candidate)) {
            if (seen.has(entity)) continue;
            seen.add(entity);
            entities.push(entity);
        }
    }

    return entities;
}

function collectDirectCamsTransactions(entity = {}) {
    const sources = [
        entity?.transactions,
        entity?.transaction,
        entity?.txns,
        entity?.txn,
        entity?.data?.transactions,
        entity?.data?.transaction,
        entity?.data?.txns,
        entity?.data?.txn
    ];

    return sources.flatMap((source) => coerceObjectArray(source));
}

function buildCamsProcessedDataModel(payload = {}, normalized = {}) {
    if (String(normalized?.purpose || '').trim() !== 'Processed_Data') return null;

    const dataDetail = payload?.dataDetail && typeof payload.dataDetail === 'object'
        ? payload.dataDetail
        : {};
    const txnData = parseJsonObject(dataDetail.txnData);
    const jsonData = parseJsonObject(dataDetail.jsonData);
    const reportData = parseJsonObject(dataDetail.reportData);
    const entities = collectCamsProcessedEntities(txnData);

    const accounts = [];
    let totalCategories = 0;
    let totalTransactions = 0;

    entities.forEach((entity, entityIndex) => {
        if (!entity || typeof entity !== 'object') return;

        const categories = [];
        const transactions = [];

        const buckets = [
            {
                categoryGroup: 'EXPENSE',
                defaultTxnType: 'DEBIT',
                node: entity.expense && typeof entity.expense === 'object' ? entity.expense : {}
            },
            {
                categoryGroup: 'INFLOW',
                defaultTxnType: 'CREDIT',
                node: entity.inflow && typeof entity.inflow === 'object' ? entity.inflow : {}
            }
        ];

        let categoryIndex = 0;
        buckets.forEach(({ categoryGroup, defaultTxnType, node }) => {
            Object.entries(node).forEach(([categoryName, categoryValue]) => {
                if (!categoryValue || typeof categoryValue !== 'object') return;

                const categoryTransactions = Array.isArray(categoryValue.transactions)
                    ? categoryValue.transactions
                    : [];

                categories.push({
                    categoryIndex,
                    categoryGroup,
                    categoryName: String(categoryName || '').trim() || null,
                    totalAmount: normalizeDecimal(categoryValue.amount),
                    transactionCount: categoryTransactions.length
                });

                categoryTransactions.forEach((txn, txnIndex) => {
                    if (!txn || typeof txn !== 'object') return;
                    transactions.push({
                        categoryGroup,
                        categoryName: String(categoryName || '').trim() || null,
                        txnIndex,
                        txnId: String(txn.txnId || '').trim() || null,
                        transactionTimestamp: String(txn.transactionTimestamp || '').trim() || null,
                        txnType: String(txn.type || defaultTxnType).trim().toUpperCase() || defaultTxnType,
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

                categoryIndex += 1;
            });
        });

        if (!transactions.length) {
            const directTransactions = collectDirectCamsTransactions(entity);
            directTransactions.forEach((txn, txnIndex) => {
                const normalizedTxn = normalizeCamsProcessedTransaction(txn, txnIndex, {
                    categoryGroup: 'DIRECT',
                    categoryName: null,
                    defaultTxnType: txn?.type || 'CREDIT'
                });
                if (normalizedTxn) {
                    transactions.push(normalizedTxn);
                }
            });
        }

        totalCategories += categories.length;
        totalTransactions += transactions.length;

        accounts.push({
            entityIndex,
            accType: String(entity.accType || entity.accountType || entity.account_type || entity.type || '').trim() || null,
            accountNumberMasked: String(
                entity.acc_no ||
                entity.accountNumberMasked ||
                entity.account_number_masked ||
                entity.accountNumber ||
                entity.maskedAccountNumber ||
                ''
            ).trim() || null,
            bankName: String(entity.bank_name || entity.bankName || entity.bankname || '').trim() || null,
            currentBalance: normalizeDecimal(entity.currentBalance || entity.current_balance || entity.balance),
            endDate: String(entity.endDate || entity.end_date || '').trim() || null,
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

            const categoryRows = account.categories.map((category) => ([
                accountId,
                category.categoryIndex,
                category.categoryName,
                category.totalAmount,
                category.transactionCount
            ]));
            const categoryIdByName = new Map();
            if (categoryRows.length) {
                const categoryResult = await executeWebhookDb(
                    `INSERT INTO cams_processed_category_summaries
                     (account_id, category_index, category_name, total_amount, transaction_count)
                     VALUES ${categoryRows.map(() => '(?, ?, ?, ?, ?)').join(', ')}`,
                    categoryRows.flat()
                );
                const firstCategoryId = Number(categoryResult?.insertId || 0);
                if (firstCategoryId) {
                    account.categories.forEach((category, index) => {
                        const categoryKey = `${category.categoryGroup || 'UNKNOWN'}::${category.categoryName || ''}`;
                        if (category.categoryName) {
                            categoryIdByName.set(categoryKey, firstCategoryId + index);
                        }
                    });
                }
            }

            const transactionRows = account.transactions.map((txn) => {
                const categoryKey = `${txn.categoryGroup || 'UNKNOWN'}::${txn.categoryName || ''}`;
                return [
                    accountId,
                    txn.categoryName ? (categoryIdByName.get(categoryKey) || null) : null,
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
                ];
            });

            await bulkInsertWebhookRows({
                tableName: 'cams_processed_transactions',
                columns: [
                    'account_id',
                    'category_summary_id',
                    'category_name',
                    'txn_index',
                    'txn_id',
                    'transaction_timestamp',
                    'txn_type',
                    'amount',
                    'classification',
                    'counter_party',
                    'current_balance',
                    'instrument',
                    'txn_mode',
                    'narration',
                    'purpose',
                    'reference_id'
                ],
                rows: transactionRows,
                chunkSize: 100
            });
        }

        const salaryHint = await getUserSalaryHint(normalized?.mobileNumber);
        const salaryProfile = buildCamsSalaryProfile(payload, normalized, model, salaryHint);
        if (salaryProfile) {
            await executeWebhookDb(
                `INSERT INTO cams_salary_profiles
                 (batch_id, general_webhook_log_id, cams_webhook_event_id, source, consent_id, consent_handle, clienttxnid, txnid, customer_id, mobile_number, pan_number, aadhaar_last4, full_name, bank_name, account_type, account_number_masked, account_last4, ifsc_code, salary_amount, latest_salary_amount, latest_salary_date, latest_salary_narration, salary_credit_count, salary_window_months, salary_detection_mode, salary_confidence, salary_rejection_reason)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
                    salaryProfile.salaryCreditCount,
                    salaryProfile.salaryWindowMonths || 0,
                    salaryProfile.salaryDetectionMode || null,
                    salaryProfile.salaryConfidence || null,
                    salaryProfile.salaryRejectionReason || null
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

    // Both live webhook-receipt paths (general-ingest, direct CAMS webhook) refresh the offer
    // decision right after a successful ingest -- a backfill/reprocess run is exactly the case
    // where the salary numbers just changed (that's the point of reprocessing), so the decision
    // it feeds needs the same refresh or it keeps reflecting the stale/pre-fix salary read.
    let recompute = null;
    if (typeof recomputeOfferDecisionFromAaWebhook === 'function') {
        recompute = await recomputeOfferDecisionFromAaWebhook({
            sourceContext: 'webhook_general_ingest_reprocess',
            mobileNumber: normalized.mobileNumber || null,
            panNumber: String(payload?.pan || '').trim().toUpperCase() || null,
            customerId: normalized.customerId || null,
            consentId: normalized.consentId || null,
            batchId
        });
    }

    return {
        success: true,
        skipped: false,
        batchId,
        recompute,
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
        await appendLoanLedgerEntry({
            loanId: details.loanId || null,
            userId: details.userId || null,
            entryType: 'PAYMENT_EVENT',
            direction: details.status === 'SUCCESS' ? 'CREDIT' : 'INFO',
            amount: formatPayuAmount(details.amount || 0),
            referenceType: 'PAYU_TXN',
            referenceId: details.txnid || null,
            status: details.status || 'PENDING',
            sourceTable: 'payment_transactions',
            metadata: {
                providerName: details.providerName || 'PAYU',
                providerReferenceId: details.providerReferenceId || null
            }
        });
    } catch (error) {
        console.error('Payment Transaction Log Error:', error.message);
    }
};

const appendLoanLedgerEntry = async (details = {}) => {
    try {
        await db.execute(
            `INSERT INTO loan_ledger_entries
             (loan_id, user_id, entry_type, allocation_type, direction, amount, balance_before, balance_after, reference_type, reference_id, payment_transaction_id, status, source_table, metadata_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
                loan_id = VALUES(loan_id),
                user_id = VALUES(user_id),
                direction = VALUES(direction),
                amount = VALUES(amount),
                balance_before = VALUES(balance_before),
                balance_after = VALUES(balance_after),
                payment_transaction_id = VALUES(payment_transaction_id),
                status = VALUES(status),
                source_table = VALUES(source_table),
                metadata_json = VALUES(metadata_json),
                updated_at = CURRENT_TIMESTAMP`,
            [
                details.loanId || null,
                details.userId || null,
                String(details.entryType || 'SYSTEM_EVENT').trim() || 'SYSTEM_EVENT',
                String(details.allocationType || '').trim(),
                String(details.direction || 'INFO').trim() || 'INFO',
                formatPayuAmount(details.amount || 0),
                details.balanceBefore == null ? null : formatPayuAmount(details.balanceBefore),
                details.balanceAfter == null ? null : formatPayuAmount(details.balanceAfter),
                String(details.referenceType || '').trim(),
                String(details.referenceId || '').trim(),
                details.paymentTransactionId || null,
                details.status || null,
                details.sourceTable || null,
                JSON.stringify(details.metadata || {})
            ]
        );
    } catch (error) {
        console.error('Loan Ledger Entry Log Error:', error.message);
    }
};

// Bank account holder must match the PAN holder under the same strict rule used for Aadhaar vs PAN.
const isPanNameMatchingAccountHolder = (panHolderName, accountHolderName) => identityNamesMatch(panHolderName, accountHolderName);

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
    const fullName = String(panResult.fullname || panResult.name || '').trim();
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
const toDateDdMmYyyy = (value = new Date()) => {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return '--';
    const day = String(date.getDate()).padStart(2, '0');
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const year = String(date.getFullYear());
    return `${day}-${month}-${year}`;
};
const SMALL_NUMBER_WORDS = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS_NUMBER_WORDS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
const convertNumberBelowThousandToWords = (value) => {
    const number = Math.max(0, Math.floor(Number(value || 0)));
    if (number < 20) return SMALL_NUMBER_WORDS[number];
    if (number < 100) {
        const tens = Math.floor(number / 10);
        const units = number % 10;
        return `${TENS_NUMBER_WORDS[tens]}${units ? ` ${SMALL_NUMBER_WORDS[units]}` : ''}`;
    }
    const hundreds = Math.floor(number / 100);
    const remainder = number % 100;
    return `${SMALL_NUMBER_WORDS[hundreds]} Hundred${remainder ? ` ${convertNumberBelowThousandToWords(remainder)}` : ''}`;
};
const convertNumberToIndianWords = (value) => {
    let number = Math.max(0, Math.floor(Number(value || 0)));
    if (!number) return 'Zero';

    const parts = [];
    const units = [
        { size: 10000000, label: 'Crore' },
        { size: 100000, label: 'Lakh' },
        { size: 1000, label: 'Thousand' }
    ];

    units.forEach(({ size, label }) => {
        if (number >= size) {
            const chunk = Math.floor(number / size);
            parts.push(`${convertNumberBelowThousandToWords(chunk)} ${label}`);
            number %= size;
        }
    });

    if (number > 0) {
        parts.push(convertNumberBelowThousandToWords(number));
    }

    return parts.join(' ');
};
const renderHtmlList = (items = []) => `
    <ol style="margin:8px 0 0 18px;padding:0;font-size:13px;line-height:1.8;color:#475569;">
        ${items.map((item) => `<li style="margin-bottom:6px;">${escapeHtml(item)}</li>`).join('')}
    </ol>
`;
const SANCTION_LETTER_TEMPLATE_PATH = path.join(__dirname, 'templates', 'loan_sanction_letter_fixed.html');
let SANCTION_LETTER_TEMPLATE_CACHE = null;
let SANCTION_LETTER_TEMPLATE_CACHE_MTIME_MS = 0;
const getSanctionLetterTemplateHtml = () => {
    const templateStat = fs.statSync(SANCTION_LETTER_TEMPLATE_PATH);
    if (!SANCTION_LETTER_TEMPLATE_CACHE || SANCTION_LETTER_TEMPLATE_CACHE_MTIME_MS !== templateStat.mtimeMs) {
        SANCTION_LETTER_TEMPLATE_CACHE = fs.readFileSync(SANCTION_LETTER_TEMPLATE_PATH, 'utf8');
        SANCTION_LETTER_TEMPLATE_CACHE_MTIME_MS = templateStat.mtimeMs;
    }
    return SANCTION_LETTER_TEMPLATE_CACHE;
};
const replaceAllText = (html, search, replacement) => String(html || '').split(String(search)).join(String(replacement));
const buildWordSpanSequence = (words, style = 'color:#333333') => {
    const tokens = Array.isArray(words)
        ? words.map((word) => String(word || '').trim()).filter(Boolean)
        : [];
    if (!tokens.length) return '';
    return tokens.map((word, index) => {
        const safeWord = escapeHtml(word);
        return index === 0
            ? `<span style="${style}">${safeWord}</span>`
            : `<span style="${style}"> </span><span style="${style}">${safeWord}</span>`;
    }).join('');
};
const replaceWordSpanSequence = (html, sampleWords, replacementWords, style = 'color:#333333') => {
    const needle = buildWordSpanSequence(sampleWords, style);
    if (!needle) return html;
    const replacement = buildWordSpanSequence(replacementWords, style);
    return replaceAllText(html, needle, replacement);
};
const normalizeWordList = (value) => String(value || '').trim().split(/\s+/).filter(Boolean);
const formatSignedAmountWords = (amount) => {
    const words = convertNumberToIndianWords(Math.max(0, Math.round(Number(amount || 0)))).split(/\s+/).filter(Boolean);
    if (words.length) {
        words.push('Rupees', 'Only)');
    }
    return words;
};

const NOC_LETTER_TEMPLATE_PATH = path.join(__dirname, 'templates', 'noc_letter.html');
let NOC_LETTER_TEMPLATE_CACHE = null;
let NOC_LETTER_TEMPLATE_CACHE_MTIME_MS = 0;

const getNocLetterTemplateHtml = () => {
    const templateStat = fs.statSync(NOC_LETTER_TEMPLATE_PATH);
    if (!NOC_LETTER_TEMPLATE_CACHE || NOC_LETTER_TEMPLATE_CACHE_MTIME_MS !== templateStat.mtimeMs) {
        NOC_LETTER_TEMPLATE_CACHE = fs.readFileSync(NOC_LETTER_TEMPLATE_PATH, 'utf8');
        NOC_LETTER_TEMPLATE_CACHE_MTIME_MS = templateStat.mtimeMs;
    }
    return NOC_LETTER_TEMPLATE_CACHE;
};

const buildNocLetterTemplateHtml = ({
    loanId,
    customerName,
    customerAddress,
    repaymentDate,
    signatureImageUri = 'https://plain-apac-prod-public.komododecks.com/202605/02/Egelr2OuGx5aSyWjg2ut/image.png'
} = {}) => {
    let html = getNocLetterTemplateHtml();
    
    // Formatting date
    const d = new Date();
    const dateStr = d.toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric' });
    
    html = replaceAllText(html, '{{DATE}}', dateStr);
    html = replaceAllText(html, '{{CUSTOMER_NAME}}', escapeHtml(customerName));
    html = replaceAllText(html, '{{ADDRESS}}', escapeHtml(customerAddress));
    html = replaceAllText(html, '{{LOAN_ID}}', escapeHtml(loanId));
    html = replaceAllText(html, '{{REPAYMENT_DATE}}', escapeHtml(repaymentDate));
    
    if (signatureImageUri) {
        const sigHtml = `<img src="${signatureImageUri}" style="height:40px; margin-bottom:10px;" />`;
        html = replaceAllText(html, '{{SIGNATURE_IMAGE}}', sigHtml);
    } else {
        html = replaceAllText(html, '{{SIGNATURE_IMAGE}}', '');
    }
    
    return html;
};

const buildSanctionLetterTemplateHtml = ({
    loanId,
    customerName,
    customerAddress,
    dateOfBirth,
    disbursedAt = null,
    borrowerSignatureDataUri = null,
    borrowerSignatureSignedAt = null,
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
    borrowerNameHtml,
    borrowerAddressHtml,
    borrowerMobileHtml,
    borrowerPanHtml,
    lenderNameHtml,
    brandNameHtml,
    supportEmailHtml,
    grievanceEmailHtml,
    grievanceOfficerNameHtml,
    grievanceOfficerAddressHtml,
    grievanceOfficerPhoneHtml,
    signatoryNameHtml,
    signatoryRoleHtml,
    loanIdHtml,
    sanctionDateText,
    amountWordsHtml,
    repaymentDateText,
    tenureDays = null,
    interestPerDay = null,
    processingFeeRate = null,
    penalInterestRate = DEFAULT_PENAL_INTEREST_RATE,
    totalInterestCharge: providedTotalInterestCharge = null,
    totalRepaymentAmount: providedTotalRepaymentAmount = null,
    // These arrive already correctly resolved by buildSanctionLetterContent (its only caller) --
    // this function used to be self-contained and recomputed all of them from raw
    // sanctionedAmount/processingFee/gstAmount, but the caller never actually passes those raw
    // fields any more, only these pre-formatted strings. Because none of them were in this
    // destructuring list, they were silently dropped and every one of these local recomputations
    // ran on missing inputs -- back-solving the principal from finalDisbursement using the
    // standard undiscounted rate, ignoring any real discount (spin wheel or otherwise). Preferring
    // the passed-in value keeps a working fallback for a hypothetical future caller that doesn't
    // supply them, while fixing the only caller that actually exists today.
    principalAmountText: providedPrincipalAmountText = null,
    processingFeeAmountText: providedProcessingFeeAmountText = null,
    gstAmountText: providedGstAmountText = null,
    totalFeesText: providedTotalFeesText = null,
    netDisbursedAmountText: providedNetDisbursedAmountText = null,
    totalRepaymentAmountText: providedTotalRepaymentAmountText = null,
    totalInterestChargeText: providedTotalInterestChargeText = null,
    aprText,
    docKfsRows,
    legalDefinitions,
    borrowerRepresentations,
    repaymentClauses,
    eventOfDefaultClauses,
    lenderRightsClauses,
    miscellaneousClauses
}) => {
    const today = toDateDdMmYyyy(new Date());
    const acceptedAt = new Date().toLocaleString('en-IN', {
        weekday: 'short',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        timeZoneName: 'short'
    });

    const requestedTenureDays = Number.isFinite(Number(tenureDays)) && Number(tenureDays) > 0
        ? Math.max(1, Number(tenureDays))
        : null;
    if (!requestedTenureDays) {
        throw new Error('Loan tenure is missing or invalid. Use user-selected tenure only.');
    }
    const resolvedDisbursedAt = disbursedAt ? new Date(disbursedAt) : null;
    const sanctionDate = resolvedDisbursedAt && !Number.isNaN(resolvedDisbursedAt.getTime())
        ? resolvedDisbursedAt
        : new Date();
    const repaymentDate = String(repaymentDateText || '').trim()
        ? formatRepaymentDateText({
            repaymentDate: repaymentDateText,
            baseDate: sanctionDate,
            tenureDays: requestedTenureDays
        })
        : formatRepaymentDateText({
            baseDate: sanctionDate,
            tenureDays: requestedTenureDays
        });
    // Parses a pre-formatted "19,510" string back to a number. When the caller supplies these
    // already-resolved text fields, they take absolute priority over everything below -- they
    // reflect buildSanctionLetterContent's actual discount-aware resolution, which the raw
    // sanctionedAmount/processingFee/gstAmount parameters below do not (this function isn't even
    // passed those raw fields by its real caller, so they're always empty here).
    const parseProvidedAmountText = (text) => {
        if (text == null) return null;
        const parsed = Number(String(text).replace(/,/g, '').trim());
        return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    };
    const providedSanctionedAmountNumeric = parseProvidedAmountText(providedPrincipalAmountText);
    const providedProcessingFeeNumeric = parseProvidedAmountText(providedProcessingFeeAmountText);
    const providedGstAmountNumeric = parseProvidedAmountText(providedGstAmountText);
    const providedTotalInterestChargeNumeric = parseProvidedAmountText(providedTotalInterestChargeText);
    const providedTotalRepaymentAmountNumeric = parseProvidedAmountText(providedTotalRepaymentAmountText);

    const fb = Number.isFinite(Number(finalDisbursement)) && Number(finalDisbursement) > 0 ? Number(finalDisbursement) : 0;
    const pf = Number.isFinite(Number(processingFee)) && Number(processingFee) > 0 ? Number(processingFee) : 0;
    const gst = Number.isFinite(Number(gstAmount)) && Number(gstAmount) > 0 ? Number(gstAmount) : 0;
    const derivedSanctioned = fb > 0
        ? ((pf > 0 && gst > 0) ? (fb + pf + gst) : Math.round(fb / (1 - PROCESSING_FEE_RATE - (PROCESSING_FEE_RATE * GST_ON_FEE_RATE))))
        : 0;
    const resolvedSanctionedAmount = providedSanctionedAmountNumeric != null
        ? providedSanctionedAmountNumeric
        : Math.max(
            0,
            Number.isFinite(Number(sanctionedAmount)) && Number(sanctionedAmount) > 0 ? Number(sanctionedAmount) : 0,
            derivedSanctioned
        );
    const displayedDisbursedAmount = Math.max(
        0,
        Number.isFinite(Number(finalDisbursement)) && Number(finalDisbursement) > 0
            ? Number(finalDisbursement)
            : resolvedSanctionedAmount
    );
    const safeName = String(customerName || 'Customer').trim() || 'Customer';
    const safeAddress = String(customerAddress || '--').trim() || '--';
    const safeMobile = String(mobile || '--').trim() || '--';
    const safeEmail = String(email || '--').trim().toLowerCase() || '--';
    const safePan = String(panNumber || '--').trim().toUpperCase() || '--';
    const resolvedDailyInterestRate = interestPerDay == null
        ? inferInterestPerDayRate({ totalInterestCharge: providedTotalInterestCharge, sanctionedAmount: resolvedSanctionedAmount, tenureDays: requestedTenureDays })
        : normalizeInterestPerDayRate(interestPerDay);
    const resolvedProcessingFeeRate = processingFeeRate == null
        ? inferProcessingFeeRate({ processingFee: providedProcessingFeeNumeric ?? processingFee, sanctionedAmount: resolvedSanctionedAmount })
        : normalizeProcessingFeeRate(processingFeeRate);
    const resolvedProcessingFee = providedProcessingFeeNumeric != null
        ? providedProcessingFeeNumeric
        : (Number.isFinite(Number(processingFee)) && Number(processingFee) > 0
            ? Number(processingFee)
            : Math.round(resolvedSanctionedAmount * resolvedProcessingFeeRate));
    const resolvedGstAmount = providedGstAmountNumeric != null
        ? providedGstAmountNumeric
        : (Number.isFinite(Number(gstAmount)) && Number(gstAmount) > 0
            ? Number(gstAmount)
            : Math.round(resolvedProcessingFee * GST_ON_FEE_RATE));
    const resolvedPenalInterestRate = normalizeInterestPerDayRate(penalInterestRate);
    const totalInterestCharge = providedTotalInterestChargeNumeric != null
        ? providedTotalInterestChargeNumeric
        : (Number.isFinite(Number(providedTotalInterestCharge)) && Number(providedTotalInterestCharge) > 0
            ? Math.round(Number(providedTotalInterestCharge))
            : Math.round(resolvedSanctionedAmount * resolvedDailyInterestRate * requestedTenureDays));
    const totalRepaymentAmount = providedTotalRepaymentAmountNumeric != null
        ? providedTotalRepaymentAmountNumeric
        : Math.round(resolvedSanctionedAmount + totalInterestCharge);
    const totalFees = Math.round(resolvedProcessingFee + resolvedGstAmount);
    const aprChargeAmount = Math.max(0, Number(totalInterestCharge || 0) + Number(totalFees || 0));
    const aprBaseAmount = Math.max(
        1,
        Number.isFinite(Number(finalDisbursement)) && Number(finalDisbursement) > 0
            ? Number(finalDisbursement)
            : resolvedSanctionedAmount
    );
    const aprPercent = (aprChargeAmount / aprBaseAmount) * (365 / Math.max(1, requestedTenureDays)) * 100;
    const principalAmountText = providedPrincipalAmountText || Math.round(resolvedSanctionedAmount).toLocaleString('en-IN');
    const resolvedFinalDisbursement = Math.round(displayedDisbursedAmount);
    const processingFeeAmountText = providedProcessingFeeAmountText || Number(resolvedProcessingFee || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const gstAmountText = providedGstAmountText || Number(resolvedGstAmount || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const totalFeesText = providedTotalFeesText || totalFees.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const netDisbursedAmountText = providedNetDisbursedAmountText || Math.round(displayedDisbursedAmount).toLocaleString('en-IN');
    const finalDisbursementText = providedNetDisbursedAmountText || Math.round(displayedDisbursedAmount).toLocaleString('en-IN');
    const totalRepaymentAmountText = providedTotalRepaymentAmountText || Math.round(Number(totalRepaymentAmount || 0)).toLocaleString('en-IN');
    const totalInterestChargeText = providedTotalInterestChargeText || Math.round(Number(totalInterestCharge || 0)).toLocaleString('en-IN');
    const borrowerNameWords = normalizeWordList(safeName);
    const borrowerNameReplacementWords = borrowerNameWords.length > 1
        ? [borrowerNameWords[0], `${borrowerNameWords.slice(1).join(' ')},`]
        : [borrowerNameWords[0] || 'Customer', `${borrowerNameWords[0] || 'Customer'},`];
    const addressWords = normalizeWordList(safeAddress);
    const amountWords = formatSignedAmountWords(resolvedSanctionedAmount);
    const resolvedSupportEmailHtml = supportEmailHtml || escapeHtml(String(process.env.SENDCLEAN_FROM_EMAIL || process.env.SMTP_FROM || 'care@example.com').trim());
    const resolvedGrievanceEmailHtml = grievanceEmailHtml || escapeHtml(String(process.env.GRIEVANCE_EMAIL || process.env.SENDCLEAN_FROM_EMAIL || process.env.SMTP_FROM || 'grievance@example.com').trim());
    const resolvedSignatoryNameHtml = signatoryNameHtml || escapeHtml('Rahul Sharma');
    const resolvedSignatoryRoleHtml = signatoryRoleHtml || escapeHtml('Authorized Signatory');
    const borrowerSignatureSignedAtText = borrowerSignatureSignedAt
        ? new Date(borrowerSignatureSignedAt).toLocaleString('en-IN', {
            weekday: 'short',
            day: '2-digit',
            month: 'short',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            timeZoneName: 'short'
        })
        : null;
    const docHtmlParams = {
        borrowerNameHtml,
        borrowerAddressHtml,
        borrowerMobileHtml,
        borrowerPanHtml,
        borrowerSignatureDataUri: String(borrowerSignatureDataUri || '').trim() || null,
        borrowerSignatureSignedAtText,
        lenderNameHtml: escapeHtml('Pawansut Holding Limited'),
        brandNameHtml: escapeHtml('Finncube Credit Services Pvt Ltd'),
        supportEmailHtml: resolvedSupportEmailHtml,
        grievanceEmailHtml: resolvedGrievanceEmailHtml,
        grievanceOfficerNameHtml: escapeHtml('Vivek Tomar'),
        grievanceOfficerAddressHtml: escapeHtml('3rd Floor, L-5, Sant Nagar, East of Kailash, New Delhi-110065'),
        grievanceOfficerPhoneHtml: escapeHtml('7428901149'),
        signatoryNameHtml: resolvedSignatoryNameHtml,
        signatoryRoleHtml: resolvedSignatoryRoleHtml,
        loanIdHtml,
        sanctionDateText: escapeHtml(today),
        amountWordsHtml,
        finalDisbursement: resolvedFinalDisbursement,
        principalAmountText,
        processingFeeAmountText,
        gstAmountText,
        totalFeesText,
        netDisbursedAmountText,
        totalRepaymentAmountText,
        totalInterestChargeText,
        repaymentDateText: escapeHtml(repaymentDateText),
        requestedTenureDays,
        aprText: `${aprPercent.toFixed(2)}%`,
        docKfsRows,
        legalDefinitions,
        borrowerRepresentations,
        repaymentClauses,
        eventOfDefaultClauses,
        lenderRightsClauses,
        miscellaneousClauses,
        acceptedAt
    };
    const html = buildSanctionLetterDocHtml(docHtmlParams);

    const sendcleanLogoUrl = String(process.env.SENDCLEAN_LOGO_URL || '').trim();
    const safeEmailHeaderLogoUrl = /^https:\/\//i.test(sendcleanLogoUrl) ? sendcleanLogoUrl : '';
    const emailHtml = buildSanctionLetterDocHtml({
        ...docHtmlParams,
        // We will keep the data: URIs. The email service will convert these to inline CID attachments
        // which work reliably in Gmail/Outlook and don't rely on the server being publicly accessible.
        headerLogoSrc: safeEmailHeaderLogoUrl || docHtmlParams.headerLogoSrc,
        signatorySignatureSrc: docHtmlParams.signatorySignatureSrc,
        footerBannerSrc: docHtmlParams.footerBannerSrc,
        borrowerSignatureDataUri: docHtmlParams.borrowerSignatureDataUri
    });

    const text = [
        'Sanction Letter',
        `Date: ${today}`,
        `Borrower: ${safeName}`,
        `Loan ID: ${loanId || '--'}`,
        `Loan Amount: Rs. ${principalAmountText} (${convertNumberToIndianWords(Math.round(resolvedSanctionedAmount))} Rupees Only)`,
        `Interest Rate: ${(resolvedDailyInterestRate * 100).toFixed(2)}% per day`,
        `Processing Fee: INR ${processingFeeAmountText}`,
        `GST: INR ${gstAmountText}`,
        `Net Disbursed Amount: Rs. ${finalDisbursementText}`,
        `Total Repayment Amount: Rs. ${totalRepaymentAmountText}`,
        `Repayment Date: ${repaymentDate}`,
        `Support Email: ${safeEmail}`
    ].join('\n');

    return {
        html,
        emailHtml,
        text,
        customerName: safeName,
        customerAddress: safeAddress,
        dateOfBirth,
        mobile: safeMobile,
        email: safeEmail,
        panNumber: safePan,
        aadhaarLast4,
        bankName,
        ifscCode,
        accountLast4,
        sanctionedAmount: resolvedSanctionedAmount,
        processingFee: resolvedProcessingFee,
        gstAmount: resolvedGstAmount,
        finalDisbursement: displayedDisbursedAmount,
        today,
        totalFees,
        repaymentDate,
        tenureDays: requestedTenureDays,
        baseTenureDays: requestedTenureDays,
        interestPerDay: resolvedDailyInterestRate,
        penalInterestRate: resolvedPenalInterestRate,
        baseInterestCharge: Math.round(resolvedSanctionedAmount * resolvedDailyInterestRate * requestedTenureDays),
        overdueInterestCharge: 0,
        totalInterestCharge,
        totalRepaymentAmount
    };
};
const DEFAULT_DAILY_INTEREST_RATE = 0.01;
const DEFAULT_PENAL_INTEREST_RATE = 0.02;
const loanLedgerService = createLoanLedgerService({
    db,
    defaultPenalInterestRate: DEFAULT_PENAL_INTEREST_RATE
});

const toFiniteNumber = (value, fallback = 0) => {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : fallback;
};

const formatPercent = (value, fractionDigits = 2) => `${(toFiniteNumber(value, 0) * 100).toLocaleString('en-IN', {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits
})}%`;

const formatPercentFromNumber = (value, fractionDigits = 2) => `${toFiniteNumber(value, 0).toLocaleString('en-IN', {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits
})}%`;

const normalizeProcessingFeeRate = (value) => {
    if (value == null || value === '') {
        return PROCESSING_FEE_RATE;
    }
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) {
        return PROCESSING_FEE_RATE;
    }
    return numeric >= 1 ? numeric / 100 : numeric;
};

const normalizeInterestPerDayRate = (value) => {
    const numeric = Number(value);
    // Treat zero or invalid rates as missing so we fall back to the product default.
    if (!Number.isFinite(numeric) || numeric <= 0) {
        return DEFAULT_DAILY_INTEREST_RATE;
    }
    return numeric >= 1 ? numeric / 100 : numeric;
};

const inferProcessingFeeRate = ({ processingFee, sanctionedAmount } = {}) => {
    const principal = toFiniteNumber(sanctionedAmount, 0);
    if (principal <= 0) return PROCESSING_FEE_RATE;
    const inferred = Number(processingFee || 0) / principal;
    return Number.isFinite(inferred) && inferred >= 0 ? inferred : PROCESSING_FEE_RATE;
};

const inferInterestPerDayRate = ({ interestPerDay, totalInterestCharge, sanctionedAmount, tenureDays } = {}) => {
    if (interestPerDay != null) {
        return normalizeInterestPerDayRate(interestPerDay);
    }
    const principal = toFiniteNumber(sanctionedAmount, 0);
    const resolvedTenureDays = Number.isFinite(Number(tenureDays)) && Number(tenureDays) > 0
        ? Math.max(1, Number(tenureDays))
        : null;
    if (!resolvedTenureDays) return DEFAULT_DAILY_INTEREST_RATE;
    if (principal <= 0) return DEFAULT_DAILY_INTEREST_RATE;
    const normalizedTotalInterestCharge = Number(totalInterestCharge);
    if (!Number.isFinite(normalizedTotalInterestCharge) || normalizedTotalInterestCharge <= 0) {
        return DEFAULT_DAILY_INTEREST_RATE;
    }
    const inferred = normalizedTotalInterestCharge / (principal * resolvedTenureDays);
    return Number.isFinite(inferred) && inferred > 0 ? inferred : DEFAULT_DAILY_INTEREST_RATE;
};

const buildLoanFinancials = (requestedAmount, options = {}) => {
    const sanctionedAmount = Math.max(0, Number(requestedAmount || 0));
    const processingFeeRate = normalizeProcessingFeeRate(options.processingFeeRate);
    const gstApplicable = options.gstApplicable !== false;
    const processingFee = Math.round(sanctionedAmount * processingFeeRate);
    const gstAmount = gstApplicable ? Math.round(processingFee * GST_ON_FEE_RATE) : 0;
    const finalDisbursement = Math.max(0, sanctionedAmount - processingFee - gstAmount);
    return {
        sanctionedAmount,
        processingFee,
        gstAmount,
        finalDisbursement,
        processingFeeRate,
        gstApplicable
    };
};
const getNextSalaryCycleDueDate = (baseDate = new Date(), salaryCycleDueDay = 7) => {
    const anchor = new Date(baseDate);
    anchor.setHours(0, 0, 0, 0);
    const sanitizedDueDay = Math.min(28, Math.max(1, Math.round(Number(salaryCycleDueDay || 7))));
    const dueDate = anchor.getDate() <= 20
        ? new Date(anchor.getFullYear(), anchor.getMonth() + 1, sanitizedDueDay)
        : new Date(anchor.getFullYear(), anchor.getMonth() + 2, sanitizedDueDay);
    dueDate.setHours(0, 0, 0, 0);
    return dueDate;
};
const getDaysUntilDate = (startDate, endDate) => {
    const start = new Date(startDate);
    const end = new Date(endDate);
    start.setHours(0, 0, 0, 0);
    end.setHours(0, 0, 0, 0);
    return Math.max(1, Math.round((end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000)));
};
const resolveSanctionTenureDays = ({ tenureDays } = {}) => {
    const parsedTenureDays = Number(tenureDays);
    const explicitTenureDays = Number.isFinite(parsedTenureDays) && parsedTenureDays > 0
        ? Math.max(1, Math.round(parsedTenureDays))
        : null;
    return explicitTenureDays;
};
const getDateAfterDays = (baseDate = new Date(), days = 0) => {
    const anchor = new Date(baseDate);
    anchor.setHours(0, 0, 0, 0);
    anchor.setDate(anchor.getDate() + Math.max(0, Math.round(Number(days || 0))));
    return anchor;
};
const parseFlexibleDate = (value) => {
    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? null : new Date(value);
    }

    const text = String(value || '').trim();
    if (!text) return null;

    const isoMatch = text.match(/^(\d{4})[-/](\d{2})[-/](\d{2})$/);
    if (isoMatch) {
        const [, year, month, day] = isoMatch;
        const parsed = new Date(Number(year), Number(month) - 1, Number(day));
        return Number.isNaN(parsed.getTime()) ? null : parsed;
    }

    const dmyMatch = text.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
    if (dmyMatch) {
        const [, day, month, year] = dmyMatch;
        const parsed = new Date(Number(year), Number(month) - 1, Number(day));
        return Number.isNaN(parsed.getTime()) ? null : parsed;
    }

    const direct = new Date(text);
    return Number.isNaN(direct.getTime()) ? null : direct;
};
const formatRepaymentDateText = ({ repaymentDate = null, baseDate = new Date(), tenureDays = null } = {}) => {
    const parsedRepaymentDate = parseFlexibleDate(repaymentDate);
    if (parsedRepaymentDate) {
        return toDateDdMmYyyy(parsedRepaymentDate);
    }
    if (!Number.isFinite(Number(tenureDays)) || Number(tenureDays) <= 0) {
        throw new Error('Loan tenure is missing or invalid. Use user-selected tenure only.');
    }
    return toDateDdMmYyyy(getDateAfterDays(baseDate, tenureDays));
};
const buildSanctionLetterContent = ({
    loanId,
    customerName,
    customerAddress,
    dateOfBirth,
    disbursedAt = null,
    borrowerSignatureDataUri = null,
    borrowerSignatureSignedAt = null,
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
    repaymentDate = null,
    tenureDays = null,
    interestPerDay = null,
    processingFeeRate = null,
    penalInterestRate = DEFAULT_PENAL_INTEREST_RATE,
    totalInterestCharge: providedTotalInterestCharge = null,
    totalRepaymentAmount: providedTotalRepaymentAmount = null,
    salaryCycleDueDay = 7
}) => {
    const requestedTenureDays = resolveSanctionTenureDays({
        tenureDays
    });
    if (!Number.isFinite(requestedTenureDays) || requestedTenureDays <= 0) {
        throw new Error('Loan tenure is missing or invalid. Use user-selected tenure only.')
    }
    const disbursedDate = disbursedAt ? new Date(disbursedAt) : null;
    const today = toDateDdMmYyyy(disbursedDate && !Number.isNaN(disbursedDate.getTime()) ? disbursedDate : new Date());
    const acceptedAt = new Date().toLocaleString('en-IN', {
        weekday: 'short',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        timeZoneName: 'short'
    });
    const resolvedDailyInterestRate = interestPerDay == null
        ? inferInterestPerDayRate({ totalInterestCharge: providedTotalInterestCharge, sanctionedAmount, tenureDays: requestedTenureDays })
        : normalizeInterestPerDayRate(interestPerDay);
    const resolvedProcessingFeeRate = processingFeeRate == null
        ? inferProcessingFeeRate({ processingFee, sanctionedAmount })
        : normalizeProcessingFeeRate(processingFeeRate);
    const resolvedPenalInterestRate = normalizeInterestPerDayRate(penalInterestRate);
    const fb = Number.isFinite(Number(finalDisbursement)) && Number(finalDisbursement) > 0 ? Number(finalDisbursement) : 0;
    const pf = Number.isFinite(Number(processingFee)) && Number(processingFee) > 0 ? Number(processingFee) : 0;
    const gst = Number.isFinite(Number(gstAmount)) && Number(gstAmount) > 0 ? Number(gstAmount) : 0;
    const derivedSanctioned = fb > 0 
        ? ((pf > 0 && gst > 0) ? (fb + pf + gst) : Math.round(fb / (1 - PROCESSING_FEE_RATE - (PROCESSING_FEE_RATE * GST_ON_FEE_RATE))))
        : 0;
    const resolvedSanctionedAmount = Math.max(
        0,
        Number.isFinite(Number(sanctionedAmount)) && Number(sanctionedAmount) > 0 ? Number(sanctionedAmount) : 0,
        derivedSanctioned
    );
    const explicitProvidedTenureDays = Number.isFinite(Number(tenureDays)) && Number(tenureDays) > 0
        ? Math.max(1, Math.round(Number(tenureDays)))
        : null
    const baseDefaultInterestCharge = Math.round(
        resolvedSanctionedAmount
        * DEFAULT_DAILY_INTEREST_RATE
        * (explicitProvidedTenureDays || requestedTenureDays)
    );
    const shouldRecalculateInterestFromResolvedTenure = (
        Number.isFinite(Number(providedTotalInterestCharge))
        && Number(providedTotalInterestCharge) > 0
        && explicitProvidedTenureDays != null
        && requestedTenureDays !== explicitProvidedTenureDays
        && Math.abs(Math.round(Number(providedTotalInterestCharge)) - baseDefaultInterestCharge) <= 1
    );
    const resolvedProcessingFee = Number.isFinite(Number(processingFee)) && Number(processingFee) > 0
        ? Number(processingFee)
        : Math.round(resolvedSanctionedAmount * resolvedProcessingFeeRate);
    const totalInterestCharge = Number.isFinite(Number(providedTotalInterestCharge)) && Number(providedTotalInterestCharge) > 0
        && !shouldRecalculateInterestFromResolvedTenure
        ? Math.round(Number(providedTotalInterestCharge))
        : Math.round(resolvedSanctionedAmount * resolvedDailyInterestRate * requestedTenureDays);
    const totalRepaymentAmount = Math.round(resolvedSanctionedAmount + totalInterestCharge);
    const repaymentDateText = String(repaymentDate || '').trim()
        ? formatRepaymentDateText({
            repaymentDate,
            baseDate: disbursedDate && !Number.isNaN(disbursedDate.getTime()) ? disbursedDate : new Date(),
            tenureDays: requestedTenureDays
        })
        : formatRepaymentDateText({
            baseDate: disbursedDate && !Number.isNaN(disbursedDate.getTime()) ? disbursedDate : new Date(),
            tenureDays: requestedTenureDays
        });
    const displayDisbursedAmount = Math.max(
        0,
        Number.isFinite(Number(finalDisbursement)) && Number(finalDisbursement) > 0
            ? Number(finalDisbursement)
            : resolvedSanctionedAmount
    );
    const displayedGstAmount = Math.round(resolvedProcessingFee * GST_ON_FEE_RATE);
    const totalFees = Math.round(resolvedProcessingFee + displayedGstAmount);
    const aprBaseAmount = Math.max(1, Number(displayDisbursedAmount || 0));
    const aprChargeAmount = Math.max(0, Number(totalInterestCharge || 0) + Number(totalFees || 0));
    const aprPercent = (aprChargeAmount / aprBaseAmount) * (365 / Math.max(1, requestedTenureDays)) * 100;
    const principalAmountText = Math.round(resolvedSanctionedAmount).toLocaleString('en-IN');
    const processingFeeAmountText = Number(resolvedProcessingFee || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const gstAmountText = Number(displayedGstAmount || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const totalFeesText = totalFees.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const netDisbursedAmountText = Math.round(displayDisbursedAmount).toLocaleString('en-IN');
    const totalRepaymentAmountText = Math.round(Number(totalRepaymentAmount || 0)).toLocaleString('en-IN');
    const totalInterestChargeText = Math.round(Number(totalInterestCharge || 0)).toLocaleString('en-IN');
    const supportEmailHtml = escapeHtml(String(process.env.SENDCLEAN_FROM_EMAIL || process.env.SMTP_FROM || 'care@example.com').trim());
    const grievanceEmailHtml = escapeHtml(String(process.env.GRIEVANCE_EMAIL || process.env.SENDCLEAN_FROM_EMAIL || process.env.SMTP_FROM || 'grievance@example.com').trim());
    const borrowerNameHtml = escapeHtml(String(customerName || 'Customer').trim() || 'Customer');
    const borrowerAddressHtml = escapeHtml(String(customerAddress || '--').trim() || '--');
    const borrowerMobileHtml = escapeHtml(String(mobile || '--').trim() || '--');
    const borrowerPanHtml = escapeHtml(String(panNumber || '--').trim().toUpperCase() || '--');
    const loanIdHtml = escapeHtml(String(loanId || '--').trim() || '--');
    const amountWordsHtml = escapeHtml(`${convertNumberToIndianWords(Math.round(resolvedSanctionedAmount))} Rupees Only`);
    const resolvedFinalDisbursement = Math.round(displayDisbursedAmount);
    const docKfsRows = [
        ['(a)', 'Name of the Lender', escapeHtml('Pawansut Holding Limited')],
        ['(b)', 'Name of the Borrower', borrowerNameHtml],
        ['(c)', 'Customer Address as per Aadhar card', borrowerAddressHtml],
        ['(d)', 'Mobile Number', borrowerMobileHtml],
        ['(e)', 'Pan Card No', borrowerPanHtml],
        ['(f)', 'Name of the Lending Service Provider (LSP)', escapeHtml('Pawansut Holding Limited')],
        ['(g)', 'Name of the Digital Lending Application (DLA)', escapeHtml('Finncube Credit Services Pvt Ltd')],
        ['(h)', 'Name of the Loan Service Provider acting as recovery agent and authorized to approach the Borrower', escapeHtml('Pawansut Holding Limited')],
        ['(i)', 'Loan ID', loanIdHtml],
        ['(j)', 'Sanction Loan Amount', `Rs. ${principalAmountText}`],
        ['(k)', 'Disbursal Date', escapeHtml(today)],
        ['(l)', 'ROI (% per day)', '1%'],
        ['(m)', 'Total Interest charge during the entire Tenure of the loan', `Rs. ${totalInterestChargeText}`],
        ['(n)', 'Processing Fee', `Rs. ${processingFeeAmountText}`],
        ['(o)', 'GST', `Rs. ${gstAmountText}`],
        ['(p)', 'Total Fees (Processing Fee + GST)', `Rs. ${totalFeesText}`],
        ['(q)', 'Net Disbursed Amount', `Rs. ${netDisbursedAmountText}`],
        ['(r)', 'Total Repayment Amount', `Rs. ${totalRepaymentAmountText}`],
        ['(s)', 'Repayment Date', escapeHtml(repaymentDateText)],
        ['(t)', 'Tenure of the Loan (in Days)', `${requestedTenureDays} Days`],
        ['(u)', 'Repayment Frequency', 'One Time Only'],
        ['(v)', 'Number of installments of Repayment', '1'],
        ['(w)', 'Annual Percentage Rate (APR)', `${aprPercent.toFixed(2)}%`],
        ['(x)', 'Rate of annualized penal charges in case of delayed payments', '2% per day on overdue amount'],
        ['(y)', 'Taxes & Levies', 'The Loan and any other services rendered by the Lender and/ or payments made by the Borrower shall be subject to applicable taxes notified by the government from time to time. The Borrower shall pay all taxes present and future on any transactions undertaken with the Lender.'],
        ['(z)', 'Costs and charges', 'Cheque/electronic Instrument bounce / non-registration of NACH – NA<br />Payment gateway charges for repayment –NA<br />Stamp Duty -NA']
    ];

    return buildSanctionLetterTemplateHtml({
        borrowerNameHtml,
        borrowerAddressHtml,
        borrowerMobileHtml,
        borrowerPanHtml,
        disbursedAt,
        borrowerSignatureDataUri,
        borrowerSignatureSignedAt,
        lenderNameHtml: escapeHtml('Pawansut Holding Limited'),
        brandNameHtml: escapeHtml('Finncube Credit Services Pvt Ltd'),
        supportEmailHtml,
        grievanceEmailHtml,
        grievanceOfficerNameHtml: escapeHtml('Vivek Tomar'),
        grievanceOfficerAddressHtml: escapeHtml('3rd Floor, L-5, Sant Nagar, East of Kailash, New Delhi-110065'),
        grievanceOfficerPhoneHtml: escapeHtml('7428901149'),
        signatoryNameHtml: escapeHtml('Rahul Sharma'),
        signatoryRoleHtml: escapeHtml('Authorized Signatory'),
        loanIdHtml,
        sanctionDateText: escapeHtml(today),
        amountWordsHtml,
        finalDisbursement: resolvedFinalDisbursement,
        principalAmountText,
        processingFeeAmountText,
        gstAmountText,
        totalFeesText,
        netDisbursedAmountText,
        totalRepaymentAmountText,
        totalInterestChargeText,
        repaymentDateText: escapeHtml(repaymentDateText),
        borrowerSignatureDataUri: String(borrowerSignatureDataUri || '').trim() || null,
        borrowerSignatureSignedAt: borrowerSignatureSignedAt || null,
        tenureDays: requestedTenureDays,
        aprText: `${aprPercent.toFixed(2)}%`,
        docKfsRows,
        legalDefinitions: [
            'Annualised Percentage Rate / APR means the effective annualised rate payable by the Borrower based on an all-inclusive cost and margin including cost of funds, credit cost, operating cost, processing fee, verification charges, maintenance charges and allied charges indicated in the KFS.',
            'Application Form means the application made by the Borrower for the Loan through the web portal / mobile application of the Lender.',
            'Borrower means the individual availing the Loan from the Lender under these Terms and agreeing to be bound by the same.',
            'Bullet Repayment shall mean such Loan product where the Borrower repays the full Outstanding Amount on one fixed Due Date.',
            'Commercial Terms shall mean the terms applicable to the Loan as detailed in the Sanction Letter cum KFS and Schedule particulars.',
            'Due Date shall mean such date identified in the Commercial Terms and KFS on which the repayment amount shall be due and payable by the Borrower.',
            'KFS shall mean the Key Fact Statement provided by the Lender before execution of these Terms which lays down Annual Percentage Rate, recovery mechanism, grievance redressal details and cooling-off period.',
            'Outstanding Amount shall mean all amounts pertaining to the Loan whether by way of principal amount, interest, default interest, prepayment charges, bounce charges and any other costs and charges indicated herein or in the KFS.',
            'Repayment Schedule shall mean the schedule shared by the Lender which indicates the Outstanding Amount and the Due Date on which the said Outstanding Amount is to be repaid by the Borrower.'
        ],
        borrowerRepresentations: [
            'The Borrower is of sound mind, competent to contract, has attained the age of majority and is capable of fulfilling obligations under these Terms.',
            'The Borrower is financially stable, has not been declared bankrupt or insolvent, and is capable of repaying the Loan.',
            'The Borrower shall maintain sufficient funds in the designated bank account for repayment of the Loan and all allied charges.',
            'All information and documents provided by the Borrower are true, correct, complete and not misleading in any material respect.',
            'The Borrower authorizes the Lender to access necessary data including KYC, bureau data, banking data, location data and related verification inputs for loan processing, servicing and recovery.',
            'The Borrower agrees to the storage of essential data for such duration as may be required under applicable law and regulatory norms.',
            'The Borrower confirms that the Loan shall be used strictly for the declared purpose and agrees to provide end-use certification if requested by the Lender.'
        ],
        repaymentClauses: [
            'The Borrower shall repay the Loan for such amount and at such intervals as specified in the Commercial Terms, KFS and Repayment Schedule shared by the Lender from time to time.',
            'The Borrower understands and acknowledges that the Lender may collect repayment directly by itself or through third party agents, as appointed by the Lender.',
            'Should stop payment instructions be issued, any Repayment Instrument be cancelled, or NACH / ECS instructions fail, the same may be treated as dishonour / bounce of the Repayment Instrument and the Loan may be recalled at the discretion of the Lender.',
            'Upon delay and / or non-payment of Outstanding Amounts on the respective Due Date, the Lender shall have the right to classify the Borrower and its accounts as SMA / NPA in accordance with applicable norms and to levy Default Interest.'
        ],
        eventOfDefaultClauses: [
            'Failure by the Borrower to repay the Loan, in whole or part, on the Due Date.',
            'Breach or non-performance of any representation, warranty, covenant, undertaking or obligation under the Loan Documents.',
            'Any information supplied by the Borrower being incomplete, false, misleading or materially incorrect.',
            'Dishonour of any Repayment Instrument or stop-payment instruction on any Repayment Instrument.',
            'The Borrower becoming subject to insolvency, bankruptcy, receivership or similar proceedings.',
            'Default by the Borrower under any other credit facility or statutory dues, or any other event which, in the opinion of the Lender, jeopardizes the interests of the Lender.'
        ],
        lenderRightsClauses: [
            'Recall the Loan and / or declare the entire Outstanding Balance immediately due and payable.',
            'Levy Default / Penal Interest on the Outstanding Amount from the date of default until the date the default ceases.',
            'Exercise all rights and remedies available under the Loan Documents and applicable law including civil, criminal, arbitration or recovery proceedings.'
        ],
        miscellaneousClauses: [
            'The Borrower authorizes the Lender to disclose relevant information to RBI, credit bureaus, governmental / regulatory authorities, service providers, affiliates and agencies engaged for servicing and recovery.',
            'The Lender may, without Borrower consent, assign its rights and obligations under the Loan Documents to affiliates, service providers or assignees.',
            'Any disputes, claims or differences arising out of these Terms may be referred to arbitration and the courts / tribunals at Maharashtra shall have jurisdiction as provided in the governing terms.',
            'Notices may be sent to the Borrower through telephonic call, text message, email, courier or registered post to the contact details available in the records of the Lender.',
            'The Lender may engage service providers, collection agencies and other authorized representatives for communication, recovery and enforcement actions connected with the Loan.'
        ],
        acceptedAt
    });
    /*
    const lenderName = escapeHtml('Pawansut Holding Limited');
    const signatoryName = escapeHtml('Finncube');
    const signatoryRole = escapeHtml('Authorized Signatory');
    const brandName = escapeHtml('Finncube Credit Services Pvt Ltd');
    const lenderCin = escapeHtml('L65929DL1984PLC019506');
    const lenderRegisteredOffice = [
        '415, Usha Kiran Building,',
        'Commercial Complex, Azadpur,',
        'Delhi-110033'
    ];
    const lenderPhone = escapeHtml('+91 9999878854');
    const lenderMail = escapeHtml('care@minutesloan.com');
    const supportEmail = escapeHtml(String(process.env.SENDCLEAN_FROM_EMAIL || process.env.SMTP_FROM || 'care@example.com').trim());
    const grievanceEmail = escapeHtml(String(process.env.GRIEVANCE_EMAIL || process.env.SENDCLEAN_FROM_EMAIL || process.env.SMTP_FROM || 'grievance@example.com').trim());
    const supportPhone = escapeHtml(String(process.env.GRIEVANCE_PHONE || '').trim() || '--');
    const sanctionDateText = escapeHtml(today);
    const legalDefinitions = [
        'Annualised Percentage Rate / APR means the effective annualised rate payable by the Borrower based on an all-inclusive cost and margin including cost of funds, credit cost, operating cost, processing fee, verification charges, maintenance charges and allied charges indicated in the KFS.',
        'Application Form means the application made by the Borrower for the Loan through the web portal / mobile application of the Lender.',
        'Borrower means the individual availing the Loan from the Lender under these Terms and agreeing to be bound by the same.',
        'Bullet Repayment shall mean such Loan product where the Borrower repays the full Outstanding Amount on one fixed Due Date.',
        'Commercial Terms shall mean the terms applicable to the Loan as detailed in the Sanction Letter cum KFS and Schedule particulars.',
        'Due Date shall mean such date identified in the Commercial Terms and KFS on which the repayment amount shall be due and payable by the Borrower.',
        'KFS shall mean the Key Fact Statement provided by the Lender before execution of these Terms which lays down Annual Percentage Rate, recovery mechanism, grievance redressal details and cooling-off period.',
        'Outstanding Amount shall mean all amounts pertaining to the Loan whether by way of principal amount, interest, default interest, prepayment charges, bounce charges and any other costs and charges indicated herein or in the KFS.',
        'Repayment Schedule shall mean the schedule shared by the Lender which indicates the Outstanding Amount and the Due Date on which the said Outstanding Amount is to be repaid by the Borrower.'
    ];
    const borrowerRepresentations = [
        'The Borrower is of sound mind, competent to contract, has attained the age of majority and is capable of fulfilling obligations under these Terms.',
        'The Borrower is financially stable, has not been declared bankrupt or insolvent, and is capable of repaying the Loan.',
        'The Borrower shall maintain sufficient funds in the designated bank account for repayment of the Loan and all allied charges.',
        'All information and documents provided by the Borrower are true, correct, complete and not misleading in any material respect.',
        'The Borrower authorizes the Lender to access necessary data including KYC, bureau data, banking data, location data and related verification inputs for loan processing, servicing and recovery.',
        'The Borrower agrees to the storage of essential data for such duration as may be required under applicable law and regulatory norms.',
        'The Borrower confirms that the Loan shall be used strictly for the declared purpose and agrees to provide end-use certification if requested by the Lender.'
    ];
    const repaymentClauses = [
        'The Borrower shall repay the Loan for such amount and at such intervals as specified in the Commercial Terms, KFS and Repayment Schedule shared by the Lender from time to time.',
        'The Borrower understands and acknowledges that the Lender may collect repayment directly by itself or through third party agents, as appointed by the Lender.',
        'Should stop payment instructions be issued, any Repayment Instrument be cancelled, or NACH / ECS instructions fail, the same may be treated as dishonour / bounce of the Repayment Instrument and the Loan may be recalled at the discretion of the Lender.',
        'Upon delay and / or non-payment of Outstanding Amounts on the respective Due Date, the Lender shall have the right to classify the Borrower and its accounts as SMA / NPA in accordance with applicable norms and to levy Default Interest.'
    ];
    const eventOfDefaultClauses = [
        'Failure by the Borrower to repay the Loan, in whole or part, on the Due Date.',
        'Breach or non-performance of any representation, warranty, covenant, undertaking or obligation under the Loan Documents.',
        'Any information supplied by the Borrower being incomplete, false, misleading or materially incorrect.',
        'Dishonour of any Repayment Instrument or stop-payment instruction on any Repayment Instrument.',
        'The Borrower becoming subject to insolvency, bankruptcy, receivership or similar proceedings.',
        'Default by the Borrower under any other credit facility or statutory dues, or any other event which, in the opinion of the Lender, jeopardizes the interests of the Lender.'
    ];
    const lenderRightsClauses = [
        'Recall the Loan and / or declare the entire Outstanding Balance immediately due and payable.',
        'Levy Default / Penal Interest on the Outstanding Amount from the date of default until the date the default ceases.',
        'Exercise all rights and remedies available under the Loan Documents and applicable law including civil, criminal, arbitration or recovery proceedings.'
    ];
    const miscellaneousClauses = [
        'The Borrower authorizes the Lender to disclose relevant information to RBI, credit bureaus, governmental / regulatory authorities, service providers, affiliates and agencies engaged for servicing and recovery.',
        'The Lender may, without Borrower consent, assign its rights and obligations under the Loan Documents to affiliates, service providers or assignees.',
        'Any disputes, claims or differences arising out of these Terms may be referred to arbitration and the courts / tribunals at Maharashtra shall have jurisdiction as provided in the governing terms.',
        'Notices may be sent to the Borrower through telephonic call, text message, email, courier or registered post to the contact details available in the records of the Lender.',
        'The Lender may engage service providers, collection agencies and other authorized representatives for communication, recovery and enforcement actions connected with the Loan.'
    ];
    const scheduleAParticulars = [
        ['1.', 'Disbursal Date', sanctionDateText],
        ['2.', 'Place of Execution', 'India'],
        ['3.', 'Name of the Lender', 'Pawansut Holding Limited'],
        ['4.', 'Name of the Service Provider', 'Pawansut Holding Limited'],
        ['5.', 'Name of the DLA', 'Finncube'],
        ['6.', 'Name of the Borrower', safeName],
        ['7.', 'Address of the Borrower', safeAddress],
        ['8.', 'Reference number of Sanction Letter cum KFS', safeLoanId],
        ['9.', 'Disbursal Date of Sanction Letter cum KFS', sanctionDateText],
        ['10.', 'Bank Account Details', 'As per registered bank account'],
        ['11.', 'Sanctioned Loan Amount', `INR ${Math.round(Number(sanctionedAmount || 0)).toLocaleString('en-IN')}`],
        ['12.', 'Interest Rate', `Interest on the Loan: ${roiPerDayText} per day from the date of disbursal until the due date. If repayment is delayed beyond the due date, an additional penal interest of ${penalInterestRateText} per day shall apply on the overdue amount until the date of payment.`],
        ['13.', 'Processing Fee', `The lender will charge a processing fee of INR ${Number(processingFee || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (${processingFeePercentText}). GST of INR ${Number(gstAmount || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} shall apply separately.`],
        ['14.', 'Late Fee', `In case of delay in payment of amount due, late fee charges shall be ${penalInterestRateText} per day on the overdue amount.`],
        ['15.', 'Maximum Interest Rate', `The interest rate on the Loan shall not exceed ${maxInterestRateText} per day.`],
        ['16.', 'Cooling Period', '7 days']
    ];
    const sanctionLetterHeader = `
        <div style="padding:22px 28px 16px;background:#ffffff;border-bottom:1px solid #e5e7eb;text-align:center;">
            ${SANCTION_LETTER_HEADER_LOGO_DATA_URI ? `<img src="${SANCTION_LETTER_HEADER_LOGO_DATA_URI}" alt="Finncube" style="max-width:240px;height:auto;display:inline-block;" />` : ''}
        </div>
    `;
    const sanctionLetterFooter = `
        <div style="padding:18px 28px 24px;background:#ffffff;border-top:1px solid #e5e7eb;">
            <div style="font-size:12px;line-height:1.7;color:#475569;text-align:center;">
                This sanction letter is issued by <strong>${lenderName}</strong> and shared through ${brandName}.<br />
                Registered Office: ${escapeHtml(lenderRegisteredOffice.join(' '))} | Phone: ${lenderPhone} | Email: ${lenderMail}
            </div>
        </div>
    `;
    const html = `
        <div style="margin:0;padding:24px;background:#f8fafc;font-family:Arial,sans-serif;color:#0f172a;">
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:760px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;overflow:hidden;">
                <tr>
                    <td style="padding:0;">
                        ${sanctionLetterHeader}
                    </td>
                </tr>
                <tr>
                    <td style="padding:28px;">
                        <div style="margin:0 0 20px;padding:18px 20px;background:#fff7ed;border:1px solid #fed7aa;border-radius:14px;text-align:center;">
                            <div style="font-size:24px;font-weight:800;color:#9a3412;letter-spacing:0.06em;">SANCTION LETTER</div>
            <div style="margin-top:4px;font-size:13px;color:#7c2d12;">Reference: ${safeLoanId} | Disbursal Date: ${sanctionDateText}</div>
                        </div>
                        <p style="margin:0 0 14px;font-size:14px;">Dear <strong>${greetingName}</strong>,</p>
                        <p style="margin:0 0 14px;font-size:14px;color:#334155;"><strong>Sub: Short Term Personal Loan from ${lenderName}.</strong></p>
                        <p style="margin:0 0 18px;font-size:14px;color:#334155;line-height:1.7;">With reference to your disbursal date ${sanctionDateText} for a Short Term Personal Loan, we have the pleasure of sanctioning you an amount of Rs. ${Math.round(Number(sanctionedAmount || 0)).toLocaleString('en-IN')} (${escapeHtml(amountWords)}) subject to the following terms and conditions:</p>
                        <ol style="margin:0 0 18px 18px;padding:0;font-size:14px;color:#334155;line-height:1.8;">
                            <li>Loan Amount: Rs. ${Math.round(Number(sanctionedAmount || 0)).toLocaleString('en-IN')}</li>
                            <li>Interest Rate: ${roiPerDayText} per day</li>
                        </ol>
                        <p style="margin:0 0 12px;font-size:14px;color:#334155;">As of effective date, the schedule of interest and charges is as follows:</p>
                        <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom:18px;font-size:14px;border-collapse:collapse;">
                            <tr><td style="padding:10px;border:1px solid #e2e8f0;background:#f8fafc;font-weight:700;">Component</td><td style="padding:10px;border:1px solid #e2e8f0;background:#f8fafc;font-weight:700;">Details</td></tr>
                            <tr><td style="padding:10px;border:1px solid #e2e8f0;">Interest on the Loan</td><td style="padding:10px;border:1px solid #e2e8f0;">${roiPerDayText} per day from the date of disbursal until the date of repayment. In the event of failure to make payment on due date, ${penalInterestRateText} per day shall apply from the due date until the date of payment.</td></tr>
                        <tr><td style="padding:10px;border:1px solid #e2e8f0;">Processing Fee</td><td style="padding:10px;border:1px solid #e2e8f0;">The lender will charge a processing fee of INR ${Number(processingFee || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (${processingFeePercentText}). GST of INR ${Number(gstAmount || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} shall apply separately.</td></tr>
                            <tr><td style="padding:10px;border:1px solid #e2e8f0;">Late Fee</td><td style="padding:10px;border:1px solid #e2e8f0;">In case of delay in payment of amount due, late fee charges shall be ${penalInterestRateText} per day on the overdue amount.</td></tr>
                            <tr><td style="padding:10px;border:1px solid #e2e8f0;">Maximum interest rate</td><td style="padding:10px;border:1px solid #e2e8f0;">The interest rate on the loan shall not exceed ${maxInterestRateText} per day.</td></tr>
                        </table>
                        <p style="margin:0 0 18px;font-size:13px;line-height:1.8;color:#475569;">The Lender may, at its sole discretion, waive or reduce the charges as mentioned above on a case-to-case basis. For any queries, you may write to us at ${supportEmail}. Look forward to serving you.</p>
                        <p style="margin:0 0 18px;font-size:13px;line-height:1.8;color:#475569;">Kind Regards<br />Authorized Signatory<br />${brandName} on behalf of ${lenderName}</p>
                        <div style="font-size:16px;font-weight:800;color:#0f172a;margin-bottom:10px;">A. Details of the Loan</div>
                        <div style="font-size:14px;font-weight:700;color:#334155;margin-bottom:8px;">Key Fact Statement (KFS)</div>
                        <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="font-size:14px;border-collapse:collapse;">
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;background:#f8fafc;font-weight:700;">S.No.</td><td style="padding:8px;border:1px solid #e2e8f0;background:#f8fafc;font-weight:700;">Parameters</td><td style="padding:8px;border:1px solid #e2e8f0;background:#f8fafc;font-weight:700;">Details</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;">(a)</td><td style="padding:8px;border:1px solid #e2e8f0;">Name of the Lender</td><td style="padding:8px;border:1px solid #e2e8f0;">${lenderName}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;">(b)</td><td style="padding:8px;border:1px solid #e2e8f0;">Name of the Borrower</td><td style="padding:8px;border:1px solid #e2e8f0;">${safeName}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;">(c)</td><td style="padding:8px;border:1px solid #e2e8f0;">Name of the Lending Service Provider (LSP)</td><td style="padding:8px;border:1px solid #e2e8f0;">${lenderName}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;">(d)</td><td style="padding:8px;border:1px solid #e2e8f0;">Name of the Digital Lending Application (DLA)</td><td style="padding:8px;border:1px solid #e2e8f0;">${brandName}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;">(e)</td><td style="padding:8px;border:1px solid #e2e8f0;">Digitally Signed by</td><td style="padding:8px;border:1px solid #e2e8f0;">Name: ${safeName}<br />Date: ${escapeHtml(acceptedAt)}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;">(f)</td><td style="padding:8px;border:1px solid #e2e8f0;">Loan ID</td><td style="padding:8px;border:1px solid #e2e8f0;">${safeLoanId}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;">(g)</td><td style="padding:8px;border:1px solid #e2e8f0;">Sanction Loan Amount</td><td style="padding:8px;border:1px solid #e2e8f0;">Rs. ${Math.round(Number(sanctionedAmount || 0)).toLocaleString('en-IN')}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;">(h)</td><td style="padding:8px;border:1px solid #e2e8f0;">ROI (% per day)</td><td style="padding:8px;border:1px solid #e2e8f0;">${roiPerDayText}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;">(i)</td><td style="padding:8px;border:1px solid #e2e8f0;">Total Interest charge during the entire tenure</td><td style="padding:8px;border:1px solid #e2e8f0;">Rs. ${totalInterestChargeText}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;">(j)</td><td style="padding:8px;border:1px solid #e2e8f0;">Processing Fee</td><td style="padding:8px;border:1px solid #e2e8f0;">Rs. ${Number(processingFee || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;">(k)</td><td style="padding:8px;border:1px solid #e2e8f0;">GST</td><td style="padding:8px;border:1px solid #e2e8f0;">Rs. ${Number(gstAmount || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;">(l)</td><td style="padding:8px;border:1px solid #e2e8f0;">PF + GST</td><td style="padding:8px;border:1px solid #e2e8f0;">Rs. ${totalFeesText}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;">(m)</td><td style="padding:8px;border:1px solid #e2e8f0;">Net Disbursed Amount</td><td style="padding:8px;border:1px solid #e2e8f0;">Rs. ${netDisbursedAmountText}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;">(n)</td><td style="padding:8px;border:1px solid #e2e8f0;">Total Repayment Amount</td><td style="padding:8px;border:1px solid #e2e8f0;">Rs. ${totalRepaymentAmountText}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;">(o)</td><td style="padding:8px;border:1px solid #e2e8f0;">Repayment Date</td><td style="padding:8px;border:1px solid #e2e8f0;">${escapeHtml(repaymentDate)}</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;">(p)</td><td style="padding:8px;border:1px solid #e2e8f0;">Tenure of the Loan (in Days)</td><td style="padding:8px;border:1px solid #e2e8f0;">${requestedTenureDays} Days</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;">(q)</td><td style="padding:8px;border:1px solid #e2e8f0;">Repayment Frequency</td><td style="padding:8px;border:1px solid #e2e8f0;">One Time Only</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;">(r)</td><td style="padding:8px;border:1px solid #e2e8f0;">Number of installments of repayment</td><td style="padding:8px;border:1px solid #e2e8f0;">1</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;">(s)</td><td style="padding:8px;border:1px solid #e2e8f0;">Annual Percentage Rate (APR)</td><td style="padding:8px;border:1px solid #e2e8f0;">${aprPercent.toFixed(2)}%</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;">(t)</td><td style="padding:8px;border:1px solid #e2e8f0;">Rate of annualized penal charges in case of delayed payments</td><td style="padding:8px;border:1px solid #e2e8f0;">Additional penal interest of ${penalInterestRateText} per day on overdue amount</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;">(u)</td><td style="padding:8px;border:1px solid #e2e8f0;">Taxes & Levies</td><td style="padding:8px;border:1px solid #e2e8f0;">Applicable taxes and levies notified by the government from time to time shall be payable by the borrower.</td></tr>
                            <tr><td style="padding:8px;border:1px solid #e2e8f0;">(v)</td><td style="padding:8px;border:1px solid #e2e8f0;">Costs and charges</td><td style="padding:8px;border:1px solid #e2e8f0;">1. Cheque/electronic instrument bounce / non-registration of NACH - NA<br />2. Payment gateway charges for repayment - NA<br />3. Stamp Duty - NA</td></tr>
                        </table>
                        <p style="margin:18px 0 0;font-size:13px;line-height:1.8;color:#475569;">*A cooling off period allows the borrower to cancel or withdraw from the loan within 7 days of acceptance by repaying the principal amount along with the applicable rate of interest. To apply for cancellation, write to ${supportEmail}.</p>
                        <div style="margin-top:22px;font-size:16px;font-weight:800;color:#0f172a;">B. Grievance Redressal Mechanism</div>
                        <div style="margin-top:10px;padding:16px 18px;border:1px solid #e2e8f0;border-radius:12px;background:#f8fafc;">
                            <p style="margin:0 0 8px;font-size:13px;line-height:1.7;color:#475569;"><strong>Level 1 - Grievance Redressal Officer (GRO)</strong></p>
                            <p style="margin:0 0 8px;font-size:13px;line-height:1.7;color:#475569;">Borrowers can refer to the grievance redressal policy and reach the grievance team between 9:00 AM to 6:00 PM from Monday to Friday except public holidays.</p>
                            <p style="margin:0;font-size:13px;line-height:1.7;color:#475569;">Contact No: ${supportPhone}<br />Email: ${supportEmail}<br />Escalation Email: ${grievanceEmail}</p>
                        </div>
                        <div style="margin-top:22px;font-size:16px;font-weight:800;color:#0f172a;">C. Terms & Conditions of Recovery Mechanism</div>
                        <div style="margin-top:10px;padding:16px 18px;border:1px solid #e2e8f0;border-radius:12px;background:#ffffff;">
                            <ul style="margin:0;padding-left:18px;font-size:13px;line-height:1.8;color:#475569;">
                                <li>In-house / outsource recovery</li>
                                <li>Telephone recovery (human / IVR / robo calls)</li>
                                <li>Digital recovery and reminder communication</li>
                                <li>Legal notice, arbitration and conciliation wherever applicable</li>
                                <li>The borrower authorizes the lender and its service providers to contact the borrower at residence, office, or over phone in the event of default.</li>
                            </ul>
                        </div>
                        <div style="margin-top:22px;font-size:16px;font-weight:800;color:#0f172a;">D. Repayment Schedule</div>
                        <div style="margin-top:10px;padding:16px 18px;border:1px solid #e2e8f0;border-radius:12px;background:#ffffff;">
                            <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="font-size:13px;border-collapse:collapse;">
                                <tr>
                                    <td style="padding:8px;border:1px solid #e2e8f0;background:#f8fafc;">S.No.</td>
                                    <td style="padding:8px;border:1px solid #e2e8f0;background:#f8fafc;">Principal (INR)</td>
                                    <td style="padding:8px;border:1px solid #e2e8f0;background:#f8fafc;">Interest (INR)</td>
                                    <td style="padding:8px;border:1px solid #e2e8f0;background:#f8fafc;">PF + GST (INR)</td>
                                    <td style="padding:8px;border:1px solid #e2e8f0;background:#f8fafc;">Due Date</td>
                                    <td style="padding:8px;border:1px solid #e2e8f0;background:#f8fafc;">Repayable (INR)</td>
                                </tr>
                                <tr>
                                    <td style="padding:8px;border:1px solid #e2e8f0;">1</td>
                                    <td style="padding:8px;border:1px solid #e2e8f0;">Rs. ${principalAmountText}</td>
                                    <td style="padding:8px;border:1px solid #e2e8f0;">Rs. ${totalInterestChargeText}</td>
                                    <td style="padding:8px;border:1px solid #e2e8f0;">Rs. ${totalFeesText}</td>
                                    <td style="padding:8px;border:1px solid #e2e8f0;">${escapeHtml(repaymentDate)}</td>
                                    <td style="padding:8px;border:1px solid #e2e8f0;">Rs. ${totalRepaymentAmountText}</td>
                                </tr>
                            </table>
                        </div>
                        <p style="margin:18px 0 8px;font-size:12px;color:#64748b;">For any queries, you may write to us at ${supportEmail}. Look forward to serving you.</p>
                        <p style="margin:0 0 18px;font-size:13px;line-height:1.8;color:#475569;">Kind Regards<br />Authorized Signatory<br />${brandName} on behalf of ${lenderName}</p>
                        <div style="padding:14px 16px;border:1px dashed #fdba74;border-radius:12px;background:#fff7ed;color:#7c2d12;font-size:13px;line-height:1.8;">
                            <strong>Digitally Signed by:</strong> Name: ${safeName}<br />
                            <strong>Date:</strong> ${escapeHtml(acceptedAt)}
                        </div>
                    </td>
                </tr>
                <tr>
                    <td style="padding:0;">
                        ${sanctionLetterFooter}
                    </td>
                </tr>
            </table>
            <div style="page-break-before:always;max-width:760px;margin:24px auto 0;background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;padding:24px;">
                ${sanctionLetterHeader}
                <div style="padding:24px 4px 4px;">
                <div style="font-size:20px;font-weight:800;color:#0f172a;margin-bottom:12px;">Loan Cum Commercial Terms</div>
                <p style="margin:0 0 10px;font-size:14px;color:#334155;line-height:1.8;">By clicking the "I AGREE" button, the borrower acknowledges having read, understood, and accepted the terms and conditions set forth herein, along with the Key Fact Statement and the repayment schedule.</p>
                <p style="margin:0 0 10px;font-size:14px;color:#334155;line-height:1.8;">The borrower confirms that the information and documents provided, including name, PAN, date of birth, address, mobile number and bank details, are true and complete, and that the sanctioned loan shall be used only for the declared purpose.</p>
                <p style="margin:0 0 10px;font-size:14px;color:#334155;line-height:1.8;">Default or delayed repayment may attract penal charges and may be reported to credit bureaus and other authorities as required by law. The lender may engage service providers for collection, reminder communication, digital recovery, legal notices, and allied recovery activities.</p>
                <p style="margin:0 0 10px;font-size:14px;color:#334155;line-height:1.8;">The borrower authorizes disclosure of loan data to RBI, credit bureaus, governmental authorities, and service providers engaged for servicing and recovery of the loan, in accordance with applicable laws and policies.</p>
                <div style="margin-top:18px;font-size:16px;font-weight:800;color:#0f172a;">Definitions</div>
                ${renderHtmlList(legalDefinitions)}
                <div style="margin-top:18px;font-size:16px;font-weight:800;color:#0f172a;">Borrower's Representations, Warranties and Undertakings</div>
                ${renderHtmlList(borrowerRepresentations)}
                <div style="margin-top:18px;font-size:16px;font-weight:800;color:#0f172a;">Loan Disbursement</div>
                <p style="margin:8px 0 0;font-size:13px;line-height:1.8;color:#475569;">The lender shall disburse the loan into the registered bank account or such other account as may be indicated in the disbursal request form, subject to the terms of the sanction letter, KFS and loan documents.</p>
                <div style="margin-top:18px;font-size:16px;font-weight:800;color:#0f172a;">Repayment</div>
                ${renderHtmlList(repaymentClauses)}
                <div style="margin-top:18px;font-size:16px;font-weight:800;color:#0f172a;">Interest & Costs</div>
                <p style="margin:8px 0 0;font-size:13px;line-height:1.8;color:#475569;">The borrower shall pay interest on the loan at the rate specified in the sanction letter and shall also pay processing fee, taxes, statutory levies and such other charges indicated in the KFS or notified by the lender from time to time.</p>
                <div style="margin-top:18px;font-size:16px;font-weight:800;color:#0f172a;">Prepayment</div>
                <p style="margin:8px 0 0;font-size:13px;line-height:1.8;color:#475569;">Prepayment of the loan, if permitted, shall be subject to the terms set out in the sanction letter cum KFS and any applicable charges after expiry of the cooling-off period.</p>
                <div style="margin-top:18px;font-size:16px;font-weight:800;color:#0f172a;">Default / Penal Interest</div>
                <p style="margin:8px 0 0;font-size:13px;line-height:1.8;color:#475569;">In the event the borrower fails to comply with these terms including failure to repay the loan on the due date, the lender shall be entitled to levy default / penal interest on the outstanding amount from the date of default until full and final settlement.</p>
                <div style="margin-top:18px;font-size:16px;font-weight:800;color:#0f172a;">Events of Default and Remedies</div>
                ${renderHtmlList(eventOfDefaultClauses)}
                <div style="margin-top:18px;font-size:16px;font-weight:800;color:#0f172a;">Lender's Rights on Event of Default</div>
                ${renderHtmlList(lenderRightsClauses)}
                <div style="margin-top:18px;font-size:16px;font-weight:800;color:#0f172a;">Miscellaneous</div>
                ${renderHtmlList(miscellaneousClauses)}
                <div style="margin-top:18px;font-size:16px;font-weight:800;color:#0f172a;">Schedule A</div>
                <div style="margin-top:8px;font-size:14px;font-weight:700;color:#334155;">Agreement Particulars</div>
                <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin-top:8px;font-size:13px;border-collapse:collapse;">
                    <tr>
                        <td style="padding:8px;border:1px solid #e2e8f0;background:#f8fafc;font-weight:700;">S.No.</td>
                        <td style="padding:8px;border:1px solid #e2e8f0;background:#f8fafc;font-weight:700;">Particular</td>
                        <td style="padding:8px;border:1px solid #e2e8f0;background:#f8fafc;font-weight:700;">Details</td>
                    </tr>
                    ${scheduleAParticulars.map(([index, particular, detail]) => `
                        <tr>
                            <td style="padding:8px;border:1px solid #e2e8f0;vertical-align:top;">${index}</td>
                            <td style="padding:8px;border:1px solid #e2e8f0;vertical-align:top;">${escapeHtml(particular)}</td>
                            <td style="padding:8px;border:1px solid #e2e8f0;vertical-align:top;">${detail}</td>
                        </tr>
                    `).join('')}
                </table>
                <div style="margin-top:32px;padding:18px 20px;border-radius:14px;background:#fff7ed;border:1px solid #fdba74;">
                    <div style="font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#9a3412;">Digitally Signed by</div>
                    <div style="margin-top:8px;font-size:24px;font-weight:800;color:#7c2d12;">${safeName}</div>
                    <div style="margin-top:10px;font-size:13px;color:#7c2d12;">Loan ID: ${safeLoanId}</div>
                    <div style="margin-top:4px;font-size:13px;color:#7c2d12;">PAN: ${safePan}</div>
                    <div style="margin-top:4px;font-size:13px;color:#7c2d12;">Loan Amount: ${toCurrency(sanctionedAmount)}</div>
                    <div style="margin-top:4px;font-size:13px;color:#7c2d12;">Disbursal Date: ${escapeHtml(acceptedAt)}</div>
                </div>
                </div>
                ${sanctionLetterFooter}
            </div>
        </div>
    `;
    const text = [
        'Sanction Letter',
        `Disbursal Date: ${today}`,
        `Subject: Short Term Personal Loan from Pawansut Holding Limited`,
        `Borrower: ${customerName || 'Customer'}`,
        `Loan ID: ${loanId}`,
        `Loan Amount: Rs. ${Math.round(Number(sanctionedAmount || 0)).toLocaleString('en-IN')} (${amountWords})`,
        `Interest Rate: ${roiPerDayText} per day`,
        `Processing Fee: INR ${Number(processingFee || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (${processingFeePercentText})`,
        `GST on Processing Fee: INR ${Number(gstAmount || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        `Late Fee: ${penalInterestRateText} per day on overdue amount`,
        `Maximum Interest Rate: ${maxInterestRateText} per day`,
        '',
        'A. Details of the Loan / KFS',
        `Name of Lender: Pawansut Holding Limited`,
        `Name of Borrower: ${customerName || 'Customer'}`,
        `LSP / DLA: Finncube Credit Services Pvt Ltd`,
        `Sanction Loan Amount: Rs. ${Math.round(Number(sanctionedAmount || 0)).toLocaleString('en-IN')}`,
        `ROI (% per day): ${roiPerDayText}`,
        `Total Interest Charge: Rs. ${totalInterestChargeText}`,
        `Processing Fee: Rs. ${Number(processingFee || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        `GST: Rs. ${Number(gstAmount || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        `PF + GST: Rs. ${totalFeesText}`,
        `Net Disbursed Amount: Rs. ${netDisbursedAmountText}`,
        `Total Repayment Amount: Rs. ${totalRepaymentAmountText}`,
        `Repayment Date: ${repaymentDateText}`,
        `Tenure: ${requestedTenureDays} Days`,
        `APR: ${aprPercent.toFixed(2)}%`,
        '',
        'B. Grievance Redressal Mechanism',
        `Support: ${supportEmail}, ${grievanceEmail}, ${supportPhone}`,
        '',
        'C. Terms & Conditions of Recovery Mechanism',
        'Recovery may include reminder communication, digital recovery, legal notice, arbitration and field follow-up through authorized service providers.',
        '',
        'D. Repayment Schedule',
        `Principal: Rs. ${Math.round(Number(sanctionedAmount || 0)).toLocaleString('en-IN')}`,
        `Interest: Rs. ${totalInterestChargeText}`,
        `PF + GST: Rs. ${totalFeesText}`,
        `Repayable: Rs. ${totalRepaymentAmountText}`,
        '',
        'Loan Cum Commercial Terms',
        'Borrower accepts the terms and conditions of this agreement and the Key Fact Statement.',
        '',
        'Definitions',
        ...legalDefinitions,
        '',
        "Borrower's Representations, Warranties and Undertakings",
        ...borrowerRepresentations,
        '',
        'Loan Disbursement',
        'The lender shall disburse the loan into the registered bank account or such other account as indicated in the disbursal request form.',
        '',
        'Repayment',
        ...repaymentClauses,
        '',
        'Interest & Costs',
        'The borrower shall pay interest, processing fee, taxes, statutory levies and such other charges as specified in the sanction letter and KFS.',
        '',
        'Prepayment',
        'Prepayment of the loan, if permitted, shall be subject to the terms set out in the sanction letter cum KFS and any applicable charges after expiry of the cooling-off period.',
        '',
        'Default / Penal Interest',
        'In the event of default, the lender may levy default / penal interest on the outstanding amount until full and final settlement.',
        '',
        'Events of Default and Remedies',
        ...eventOfDefaultClauses,
        '',
        "Lender's Rights on Event of Default",
        ...lenderRightsClauses,
        '',
        'Miscellaneous',
        ...miscellaneousClauses,
        '',
        'Schedule A - Agreement Particulars',
        ...scheduleAParticulars.map(([index, particular, detail]) => `${index} ${particular}: ${String(detail).replace(/<br\s*\/?>/gi, ' | ').replace(/<[^>]*>/g, '')}`),
        '',
        `Digitally Signed by: ${customerName || 'Customer'}`,
        `Date: ${acceptedAt}`
    ].join('\n');

    */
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
        tenureDays: requestedTenureDays,
        baseTenureDays: requestedTenureDays,
        interestPerDay: resolvedDailyInterestRate,
        penalInterestRate: resolvedPenalInterestRate,
        baseInterestCharge: Math.round(Number(sanctionedAmount || 0) * resolvedDailyInterestRate * baseInterestDays),
        overdueInterestCharge: Math.round(Number(sanctionedAmount || 0) * resolvedPenalInterestRate * overdueDays),
        totalInterestCharge,
        totalRepaymentAmount
    };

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
        tenureDays: requestedTenureDays,
        baseTenureDays: requestedTenureDays,
        interestPerDay: resolvedDailyInterestRate,
        penalInterestRate: resolvedPenalInterestRate,
        baseInterestCharge: Math.round(Number(sanctionedAmount || 0) * resolvedDailyInterestRate * baseInterestDays),
        overdueInterestCharge: Math.round(Number(sanctionedAmount || 0) * resolvedPenalInterestRate * overdueDays),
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

function decodeHtmlEntities(value) {
    return String(value || '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/&#(\d+);/g, (_match, code) => {
            const parsed = Number(code);
            return Number.isFinite(parsed) ? String.fromCharCode(parsed) : '';
        });
}

function extractSanctionLetterPlainText(htmlDocument) {
    const normalized = String(htmlDocument || '')
        .replace(/<\s*br\s*\/?\s*>/gi, '\n')
        .replace(/<\/\s*(p|div|tr|table|li|h[1-6])\s*>/gi, '\n')
        .replace(/<\s*(td|th)\b[^>]*>/gi, ' ')
        .replace(/<\s*\/\s*(td|th)\s*>/gi, ' ')
        .replace(/<\s*style\b[\s\S]*?<\/\s*style\s*>/gi, ' ')
        .replace(/<\s*script\b[\s\S]*?<\/\s*script\s*>/gi, ' ')
        .replace(/<[^>]+>/g, ' ');

    return decodeHtmlEntities(normalized)
        .replace(/\r/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n\s+\n/g, '\n\n')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
}

function buildSanctionLetterFallbackPdfBuffer(htmlDocument) {
    const plainLines = extractSanctionLetterPlainText(htmlDocument);
    const wrappedLines = [];
    plainLines.forEach((line) => {
        wrappedLines.push(...wrapPdfLine(line, 88));
    });

    const pageHeight = 842;
    const topMargin = 48;
    const bottomMargin = 48;
    const lineHeight = 13;
    const linesPerPage = Math.max(1, Math.floor((pageHeight - topMargin - bottomMargin) / lineHeight) - 2);
    const pageDefinitions = [];

    const pages = wrappedLines.length ? wrappedLines : ['Sanction Letter'];
    for (let i = 0; i < pages.length; i += linesPerPage) {
        const pageLines = pages.slice(i, i + linesPerPage);
        const contentLines = [];
        let y = pageHeight - topMargin;

        contentLines.push('BT');
        contentLines.push('/F2 14 Tf');
        contentLines.push(`50 ${y} Td`);
        contentLines.push(`(${sanitizePdfText('Sanction Letter')}) Tj`);
        contentLines.push('/F1 10 Tf');
        contentLines.push('0 -22 Td');

        pageLines.forEach((line) => {
            contentLines.push(`(${sanitizePdfText(line)}) Tj`);
            contentLines.push('0 -13 Td');
        });

        contentLines.push('ET');
        pageDefinitions.push(contentLines.join('\n'));
    }

    return buildSimplePdfBuffer(pageDefinitions);
}

function postJsonRequest(targetUrl, payload, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
        let parsedUrl;
        try {
            parsedUrl = new URL(targetUrl);
        } catch (error) {
            reject(new Error(`Invalid renderer URL: ${error.message}`));
            return;
        }

        const body = JSON.stringify(payload || {});
        const isHttps = parsedUrl.protocol === 'https:';
        const client = isHttps ? https : http;
        const req = client.request({
            protocol: parsedUrl.protocol,
            hostname: parsedUrl.hostname,
            port: parsedUrl.port || (isHttps ? 443 : 80),
            path: `${parsedUrl.pathname}${parsedUrl.search}`,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body)
            }
        }, (res) => {
            let responseBody = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
                responseBody += chunk;
            });
            res.on('end', () => {
                resolve({
                    statusCode: res.statusCode || 0,
                    body: responseBody
                });
            });
        });

        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
        });

        req.on('error', reject);
        req.write(body);
        req.end();
    });
}

async function renderPdfBufferFromChrome(htmlDocument) {
    const puppeteer = require('puppeteer-core');
    const chromePaths = [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium-browser',
        '/usr/bin/chromium'
    ];
    let executablePath = null;
    for (const p of chromePaths) {
        try { await fs.promises.access(p); executablePath = p; break; } catch (_) {}
    }
    if (!executablePath) throw new Error('No Chrome/Chromium found for PDF rendering');

    const browser = await puppeteer.launch({
        executablePath,
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu']
    });
    try {
        const page = await browser.newPage();
        await page.setContent(htmlDocument, { waitUntil: 'domcontentloaded', timeout: 30000 });
        try { await page.evaluateHandle('document.fonts.ready'); } catch (_) {}
        await new Promise(r => setTimeout(r, 800));
        return await page.pdf({ format: 'A4', printBackground: true, margin: { top: 0, right: 0, bottom: 0, left: 0 } });
    } finally {
        await browser.close();
    }
}

async function renderPdfBufferFromElectron(htmlDocument) {
    if (!ELECTRON_PDF_RENDERER_URL) {
        throw new Error('Electron PDF renderer URL is not configured');
    }

    const response = await postJsonRequest(ELECTRON_PDF_RENDERER_URL, {
        html: String(htmlDocument || '')
    }, 30000);

    if (response.statusCode !== 200) {
        throw new Error(`Electron PDF renderer returned ${response.statusCode}`);
    }

    let payload = null;
    try {
        payload = JSON.parse(response.body || '{}');
    } catch (error) {
        throw new Error(`Invalid renderer response: ${error.message}`);
    }

    if (!payload?.success || !payload.pdfBase64) {
        throw new Error(payload?.message || 'Electron PDF renderer failed');
    }

    return Buffer.from(String(payload.pdfBase64), 'base64');
}

function hasMeaningfulSanctionLetterHtml(html) {
    const body = String(html || '').trim();
    if (!body) return false;

    const extractedBody = /^<!doctype/i.test(body) || /^<html[\s>]/i.test(body)
        ? (body.match(/<body[^>]*>([\s\S]*?)<\/body>/i)?.[1] || '')
        : body;

    const textOnly = extractedBody
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    return textOnly.length > 0;
}

async function persistSanctionLetterDocumentRecord({
    loanId,
    userId = null,
    html = '',
    pdfPath = '',
    generatedSource = 'PDF_GENERATION'
} = {}) {
    const normalizedLoanId = String(loanId || '').trim();
    const normalizedPdfPath = String(pdfPath || '').trim();
    if (!normalizedLoanId || !normalizedPdfPath) {
        return null;
    }

    const storageDir = path.join(uploadDir, 'sanction-letters');
    await fs.promises.mkdir(storageDir, { recursive: true });

    const safeLoanId = normalizedLoanId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const storedFileName = `loan-sanction-letter-${safeLoanId}.pdf`;
    const storedPdfPath = path.join(storageDir, storedFileName);

    await fs.promises.copyFile(normalizedPdfPath, storedPdfPath);
    const pdfBuffer = await fs.promises.readFile(storedPdfPath);
    const pdfSha256 = crypto.createHash('sha256').update(pdfBuffer).digest('hex');
    const pdfSizeBytes = pdfBuffer.length;
    const relativePath = path.relative(uploadDir, storedPdfPath).split(path.sep).join('/');
    const sanitizedHtml = hasMeaningfulSanctionLetterHtml(html) ? String(html || '').trim() : null;
    const normalizedSource = String(generatedSource || 'PDF_GENERATION').trim().toUpperCase() || 'PDF_GENERATION';

    await db.execute(
        `INSERT INTO sanction_letter_documents
            (loan_id, user_id, document_status, sanction_letter_html, pdf_relative_path, pdf_sha256, pdf_size_bytes, generated_source, generated_at, updated_at)
         VALUES
            (?, ?, 'AVAILABLE', ?, ?, ?, ?, ?, NOW(), NOW())
         ON DUPLICATE KEY UPDATE
            user_id = VALUES(user_id),
            document_status = 'AVAILABLE',
            sanction_letter_html = COALESCE(VALUES(sanction_letter_html), sanction_letter_html),
            pdf_relative_path = VALUES(pdf_relative_path),
            pdf_sha256 = VALUES(pdf_sha256),
            pdf_size_bytes = VALUES(pdf_size_bytes),
            generated_source = VALUES(generated_source),
            generated_at = NOW(),
            updated_at = NOW()`,
        [normalizedLoanId, normalizeUserIdForForeignKey(userId), sanitizedHtml, relativePath, pdfSha256, pdfSizeBytes, normalizedSource]
    );

    return {
        loanId: normalizedLoanId,
        storedPdfPath,
        relativePath,
        pdfSha256,
        pdfSizeBytes
    };
}

async function createSanctionLetterPdf(letterData, loanId, sanctionLetterHtml = '') {
    const safeLoanId = String(loanId || 'loan').replace(/[^a-zA-Z0-9_-]/g, '_');
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `sanction-pdf-${safeLoanId}-`));
    const pdfPath = path.join(tempDir, `loan-sanction-letter-${safeLoanId}.pdf`);

    const htmlDocument = String(sanctionLetterHtml || '').trim();
    if (!htmlDocument) {
        throw new Error('Sanction letter HTML is required for PDF generation')
    }

    try {
        let pdfBuffer;
        try {
            pdfBuffer = await renderPdfBufferFromElectron(htmlDocument);
        } catch (electronError) {
            console.warn('[SANCTION_PDF_RENDERER] Electron renderer unavailable, trying Chrome', {
                loanId: safeLoanId,
                error: electronError.message
            });
            try {
                pdfBuffer = await renderPdfBufferFromChrome(htmlDocument);
            } catch (chromeError) {
                console.warn('[SANCTION_PDF_RENDERER] Chrome renderer failed, falling back to text PDF', {
                    loanId: safeLoanId,
                    error: chromeError.message
                });
                pdfBuffer = buildSanctionLetterFallbackPdfBuffer(htmlDocument);
            }
        }
        await fs.promises.writeFile(pdfPath, pdfBuffer);
        try {
            await persistSanctionLetterDocumentRecord({
                loanId,
                userId: letterData?.userId ?? null,
                html: sanctionLetterHtml || letterData?.sanctionLetterHtml || '',
                pdfPath,
                generatedSource: 'ELECTRON_RENDER'
            });
        } catch (storageError) {
            console.warn('[SANCTION_DOCUMENT_STORAGE] Failed to persist rendered sanction letter document', {
                loanId: safeLoanId,
                error: storageError.message
            });
        }
        return { tempDir, pdfPath };
    } catch (error) {
        await cleanupTemporaryFiles([tempDir]);
        throw new Error(`Failed to render sanction letter PDF via HTML renderer: ${error.message}`);
    }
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

async function ensureBackendConsoleLogsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS backend_console_logs (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            request_id VARCHAR(128) NULL,
            log_level VARCHAR(16) NOT NULL,
            message_text LONGTEXT NULL,
            args_json JSON NULL,
            source_file VARCHAR(255) NULL,
            source_line_number INT NULL,
            method VARCHAR(16) NULL,
            route_path VARCHAR(1024) NULL,
            ip_address VARCHAR(100) NULL,
            user_agent VARCHAR(500) NULL,
            user_id INT NULL,
            mobile_number VARCHAR(20) NULL,
            email VARCHAR(255) NULL,
            pan_number VARCHAR(20) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_backend_console_created_at (created_at),
            INDEX idx_backend_console_request_id (request_id),
            INDEX idx_backend_console_source_file (source_file),
            INDEX idx_backend_console_user_id (user_id),
            INDEX idx_backend_console_mobile (mobile_number),
            INDEX idx_backend_console_email (email),
            INDEX idx_backend_console_pan (pan_number),
            INDEX idx_backend_console_level (log_level)
        )
    `;
    await db.execute(sql);
    await ensureTableColumn('backend_console_logs', 'source_file', 'VARCHAR(255) NULL');
    await ensureTableColumn('backend_console_logs', 'source_line_number', 'INT NULL');
    await ensureIndexOnCurrentDatabase('backend_console_logs', 'ux_backend_console_source_line', '`source_file`, `source_line_number`', true);
    backendConsoleLogsTableReady = true;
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
            email VARCHAR(255) NULL,
            customer_name VARCHAR(255) NULL,
            customer_address TEXT NULL,
            date_of_birth VARCHAR(50) NULL,
            pan_number VARCHAR(10) NULL,
            aadhaar_request_id VARCHAR(100) NULL,
            aadhaar_last4 VARCHAR(4) NULL,
            product_code VARCHAR(150) NULL,
            stage ENUM('EMAIL_AADHAAR_VERIFIED','SUMMARY_CONFIRMED','DISBURSEMENT_READY','DISBURSED') DEFAULT 'EMAIL_AADHAAR_VERIFIED',
            sanctioned_amount DECIMAL(15, 2) NOT NULL,
            processing_fee DECIMAL(15, 2) NOT NULL,
            gst_amount DECIMAL(15, 2) NOT NULL,
            final_disbursement DECIMAL(15, 2) NOT NULL,
            tenure_days INT NOT NULL,
            total_interest_charge DECIMAL(15, 2) NOT NULL DEFAULT 0,
            total_repayment_amount DECIMAL(15, 2) NOT NULL DEFAULT 0,
            repayment_date VARCHAR(32) NULL,
            bank_name VARCHAR(100) NULL,
            account_last4 VARCHAR(4) NULL,
            ifsc_code VARCHAR(11) NULL,
            sanction_letter_html LONGTEXT NULL,
            sanction_letter_sent_at DATETIME NULL,
            borrower_signature_data LONGTEXT NULL,
            borrower_signature_signed_at DATETIME NULL,
            borrower_signature_ip_address VARCHAR(64) NULL,
            borrower_signature_user_agent VARCHAR(512) NULL,
            aadhaar_esign_request_id VARCHAR(100) NULL,
            aadhaar_esign_url TEXT NULL,
            aadhaar_esign_status VARCHAR(32) NULL,
            aadhaar_esign_signed_pdf_url TEXT NULL,
            aadhaar_esign_completed_at DATETIME NULL,
            aadhaar_esign_callback_payload JSON NULL,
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
    await ensureTableColumn('loan_journeys', 'email', 'VARCHAR(255) NULL');
    await ensureTableColumn('loan_journeys', 'aadhaar_request_id', 'VARCHAR(100) NULL');
    await ensureTableColumn('loan_journeys', 'tenure_days', 'INT NOT NULL');
    await ensureTableColumn('loan_journeys', 'selected_tenure_days', 'INT NULL');
    await ensureTableColumn('loan_journeys', 'total_interest_charge', 'DECIMAL(15, 2) NOT NULL DEFAULT 0');
    await ensureTableColumn('loan_journeys', 'total_repayment_amount', 'DECIMAL(15, 2) NOT NULL DEFAULT 0');
    await ensureTableColumn('loan_journeys', 'repayment_date', 'VARCHAR(32) NULL');
    await ensureTableColumn('loan_journeys', 'product_code', 'VARCHAR(150) NULL');
    await ensureTableColumn('loan_journeys', 'aadhaar_esign_request_id', 'VARCHAR(100) NULL');
    await ensureTableColumn('loan_journeys', 'aadhaar_esign_url', 'TEXT NULL');
    await ensureTableColumn('loan_journeys', 'aadhaar_esign_status', 'VARCHAR(32) NULL');
    await ensureTableColumn('loan_journeys', 'aadhaar_esign_signed_pdf_url', 'TEXT NULL');
    await ensureTableColumn('loan_journeys', 'aadhaar_esign_completed_at', 'DATETIME NULL');
    await ensureTableColumn('loan_journeys', 'aadhaar_esign_callback_payload', 'JSON NULL');
    await ensureTableColumn('loan_journeys', 'borrower_signature_data', 'LONGTEXT NULL');
    await ensureTableColumn('loan_journeys', 'borrower_signature_signed_at', 'DATETIME NULL');
    await ensureTableColumn('loan_journeys', 'borrower_signature_ip_address', 'VARCHAR(64) NULL');
    await ensureTableColumn('loan_journeys', 'borrower_signature_user_agent', 'VARCHAR(512) NULL');
    await ensureTableColumn('loan_journeys', 'utr_number', 'VARCHAR(100) NULL');
    await ensureTableColumn('loan_journeys', 'bank_transfer_status', 'VARCHAR(32) NULL');
    await ensureTableColumn('loan_journeys', 'kyc_review_status', 'VARCHAR(16) NULL');
    await ensureTableColumn('loan_journeys', 'kyc_review_reason', 'VARCHAR(255) NULL');
    await ensureTableColumn('loan_journeys', 'kyc_reviewed_by', 'VARCHAR(100) NULL');
    await ensureTableColumn('loan_journeys', 'kyc_reviewed_at', 'DATETIME NULL');
    await ensureTableColumn('loan_journeys', 'bank_transfer_reference', 'VARCHAR(100) NULL');
    await ensureTableColumn('loan_journeys', 'bank_transfer_provider', 'VARCHAR(16) NULL');
    await ensureTableColumn('loan_journeys', 'reference1_name', 'VARCHAR(255) NULL');
    await ensureTableColumn('loan_journeys', 'reference1_number', 'VARCHAR(15) NULL');
    await ensureTableColumn('loan_journeys', 'reference1_relation', 'VARCHAR(50) NULL');
    await ensureTableColumn('loan_journeys', 'reference2_name', 'VARCHAR(255) NULL');
    await ensureTableColumn('loan_journeys', 'reference2_number', 'VARCHAR(15) NULL');
    await ensureTableColumn('loan_journeys', 'reference2_relation', 'VARCHAR(50) NULL');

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

async function ensureUserReferenceHintsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS user_reference_hints (
            id INT AUTO_INCREMENT PRIMARY KEY,
            user_id INT NULL,
            mobile_number VARCHAR(15) NOT NULL,
            ref1_name VARCHAR(255) NULL,
            ref1_mobile VARCHAR(15) NULL,
            ref1_relation VARCHAR(50) NULL,
            ref2_name VARCHAR(255) NULL,
            ref2_mobile VARCHAR(15) NULL,
            ref2_relation VARCHAR(50) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            UNIQUE KEY uniq_user_ref_hints_mobile (mobile_number)
        )
    `;
    await db.execute(sql);
}

async function ensureNocDocumentsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS noc_documents (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            loan_id VARCHAR(32) NOT NULL UNIQUE,
            user_id INT NULL,
            document_status ENUM('GENERATED','AVAILABLE','SENT') NOT NULL DEFAULT 'GENERATED',
            noc_html LONGTEXT NULL,
            pdf_relative_path VARCHAR(512) NULL,
            pdf_sha256 VARCHAR(64) NULL,
            pdf_size_bytes INT NULL,
            generated_source VARCHAR(32) NOT NULL DEFAULT 'PDF_GENERATION',
            generated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_noc_documents_user_id (user_id),
            INDEX idx_noc_documents_status (document_status),
            CONSTRAINT fk_noc_documents_user
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
        )
    `;
    await db.execute(sql);

    await ensureTableColumn('noc_documents', 'noc_html', 'LONGTEXT NULL');
    await ensureTableColumn('noc_documents', 'pdf_relative_path', 'VARCHAR(512) NULL');
    await ensureTableColumn('noc_documents', 'pdf_sha256', 'VARCHAR(64) NULL');
    await ensureTableColumn('noc_documents', 'pdf_size_bytes', 'INT NULL');
    await ensureTableColumn('noc_documents', 'generated_source', `VARCHAR(32) NOT NULL DEFAULT 'PDF_GENERATION'`);
}

async function ensureSanctionLetterDocumentsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS sanction_letter_documents (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            loan_id VARCHAR(32) NOT NULL UNIQUE,
            user_id INT NULL,
            document_status ENUM('GENERATED','AVAILABLE','SENT') NOT NULL DEFAULT 'GENERATED',
            sanction_letter_html LONGTEXT NULL,
            pdf_relative_path VARCHAR(512) NULL,
            pdf_sha256 VARCHAR(64) NULL,
            pdf_size_bytes INT NULL,
            generated_source VARCHAR(32) NOT NULL DEFAULT 'PDF_GENERATION',
            generated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_sanction_letter_documents_user_id (user_id),
            INDEX idx_sanction_letter_documents_status (document_status),
            CONSTRAINT fk_sanction_letter_documents_user
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
        )
    `;
    await db.execute(sql);

    await ensureTableColumn('sanction_letter_documents', 'sanction_letter_html', 'LONGTEXT NULL');
    await ensureTableColumn('sanction_letter_documents', 'pdf_relative_path', 'VARCHAR(512) NULL');
    await ensureTableColumn('sanction_letter_documents', 'pdf_sha256', 'VARCHAR(64) NULL');
    await ensureTableColumn('sanction_letter_documents', 'pdf_size_bytes', 'INT NULL');
    await ensureTableColumn('sanction_letter_documents', 'generated_source', `VARCHAR(32) NOT NULL DEFAULT 'PDF_GENERATION'`);
}

async function ensureSanctionLetterLinksTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS sanction_letter_links (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            loan_id VARCHAR(32) NOT NULL UNIQUE,
            user_id INT NULL,
            short_code VARCHAR(16) NULL,
            view_url TEXT NOT NULL,
            download_url TEXT NOT NULL,
            short_view_url TEXT NULL,
            short_download_url TEXT NULL,
            token_expires_at DATETIME NOT NULL,
            generated_source VARCHAR(32) NOT NULL DEFAULT 'JOURNEY_HTML',
            generated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            UNIQUE KEY uniq_sanction_letter_links_short_code (short_code),
            INDEX idx_sanction_letter_links_user_id (user_id),
            INDEX idx_sanction_letter_links_token_expires_at (token_expires_at),
            CONSTRAINT fk_sanction_letter_links_user
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
        )
    `;
    await db.execute(sql);
    await ensureTableColumn('sanction_letter_links', 'short_code', 'VARCHAR(16) NULL');
    await ensureTableColumn('sanction_letter_links', 'short_view_url', 'TEXT NULL');
    await ensureTableColumn('sanction_letter_links', 'short_download_url', 'TEXT NULL');
    await ensureIndexOnCurrentDatabase('sanction_letter_links', 'uniq_sanction_letter_links_short_code', 'short_code', true);
}

async function backfillSanctionLetterLinksTable() {
    try {
        const rows = await db.query(
            `SELECT lj.loan_id, COALESCE(uid.id, um.id) AS resolved_user_id
             FROM loan_journeys lj
             LEFT JOIN users uid ON uid.id = lj.user_id
             LEFT JOIN users um ON uid.id IS NULL
                AND lj.mobile_number IS NOT NULL
                AND TRIM(lj.mobile_number) <> ''
                AND RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(um.mobile_number), '+', ''), '-', ''), ' ', ''), '(', ''), 10) =
                    RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(lj.mobile_number), '+', ''), '-', ''), ' ', ''), '(', ''), 10)
             WHERE lj.sanction_letter_html IS NOT NULL
               AND TRIM(lj.sanction_letter_html) <> ''
             ORDER BY lj.created_at ASC, lj.id ASC`
        );

        let backfilledCount = 0;
        for (const row of rows) {
            const result = await upsertSanctionLetterLinks({
                loanId: row.loan_id,
                userId: row.resolved_user_id,
                generatedSource: 'BACKFILL'
            });
            if (result) {
                backfilledCount += 1;
            }
        }

        if (backfilledCount > 0) {
            console.log(`[DB_SCHEMA] Backfilled sanction_letter_links: ${backfilledCount}`);
        }
    } catch (error) {
        console.warn('[DB_SCHEMA] Failed to backfill sanction_letter_links table', error.message);
    }
}

async function backfillSanctionLetterHtmlTable() {
    try {
        const rows = await db.query(
            `SELECT lj.loan_id, lj.user_id,
                    COALESCE(
                        NULLIF(TRIM(lj.customer_name), ''),
                        NULLIF(TRIM(uid.full_name), ''),
                        NULLIF(TRIM(um.full_name), ''),
                        NULLIF(TRIM(pm.fullname), '')
                    ) AS customer_name,
                    lj.customer_address, lj.date_of_birth, lj.email, lj.mobile_number,
                    lj.pan_number, lj.aadhaar_last4, lj.sanctioned_amount, lj.processing_fee, lj.gst_amount, lj.final_disbursement,
                    lj.tenure_days, lj.selected_tenure_days, lj.total_interest_charge, lj.total_repayment_amount, lj.repayment_date, lj.bank_name,
                    lj.account_last4, lj.ifsc_code, lj.borrower_signature_data, lj.borrower_signature_signed_at,
                    COALESCE(uid.id, um.id) AS resolved_user_id
             FROM loan_journeys lj
             LEFT JOIN users uid ON uid.id = lj.user_id
             LEFT JOIN users um ON uid.id IS NULL
                AND lj.mobile_number IS NOT NULL
                AND TRIM(lj.mobile_number) <> ''
                AND RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(um.mobile_number), '+', ''), '-', ''), ' ', ''), '(', ''), 10) =
                    RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(lj.mobile_number), '+', ''), '-', ''), ' ', ''), '(', ''), 10)
             LEFT JOIN pan_details pm
                ON lj.mobile_number IS NOT NULL
               AND TRIM(lj.mobile_number) <> ''
               AND RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(pm.mobile_number), '+', ''), '-', ''), ' ', ''), '(', ''), 10) =
                   RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(lj.mobile_number), '+', ''), '-', ''), ' ', ''), '(', ''), 10)
             WHERE lj.loan_id IS NOT NULL
             ORDER BY lj.created_at ASC, lj.id ASC`
        );

        let refreshedCount = 0;
        for (const row of rows) {
            const ledgerSnapshot = await loanLedgerService.loadLedgerSnapshot(row.loan_id);
            const latestCollection = ledgerSnapshot?.latestCollection || null;
            const latestDisbursal = ledgerSnapshot?.latestDisbursal || null;
            const resolvedFinalDisbursement = Number(
                row.final_disbursement
                || latestCollection?.metadata?.disbursedAmount
                || latestDisbursal?.amount
                || latestCollection?.amount
                || 0
            );
            const resolvedSanctionedAmount = Number(
                row.sanctioned_amount
                || latestCollection?.metadata?.sanctionedAmount
                || latestDisbursal?.metadata?.sanctionedAmount
                || resolvedFinalDisbursement
                || 0
            );
            const resolvedProcessingFee = Number(
                row.processing_fee
                || latestCollection?.metadata?.processingFee
                || Math.round(resolvedSanctionedAmount * PROCESSING_FEE_RATE)
                || 0
            );
            const resolvedGstAmount = Number(
                row.gst_amount
                || latestCollection?.metadata?.gstAmount
                || Math.round(resolvedProcessingFee * GST_ON_FEE_RATE)
                || 0
            );
            const resolvedTotalInterestCharge = Number(
                row.total_interest_charge
                || latestCollection?.metadata?.totalInterestCharge
                || 0
            );
            const resolvedTotalRepaymentAmount = Number(
                row.total_repayment_amount
                || latestCollection?.metadata?.totalRepaymentAmount
                || (resolvedSanctionedAmount + resolvedTotalInterestCharge)
                || 0
            );
            const sanctionLetter = buildSanctionLetterContent({
                loanId: row.loan_id,
                customerName: row.customer_name,
                customerAddress: row.customer_address,
                dateOfBirth: row.date_of_birth,
                borrowerSignatureDataUri: row.borrower_signature_data || null,
                borrowerSignatureSignedAt: row.borrower_signature_signed_at || null,
                email: row.email,
                mobile: row.mobile_number,
                panNumber: row.pan_number,
                aadhaarLast4: row.aadhaar_last4,
                sanctionedAmount: resolvedSanctionedAmount,
                processingFee: resolvedProcessingFee,
                gstAmount: resolvedGstAmount,
                finalDisbursement: resolvedFinalDisbursement,
                tenureDays: resolveSanctionTenureDays({
                    tenureDays: row.selected_tenure_days || row.tenure_days || null
                }),
                totalInterestCharge: resolvedTotalInterestCharge,
                totalRepaymentAmount: resolvedTotalRepaymentAmount,
                repaymentDate: row.repayment_date,
                bankName: row.bank_name,
                accountLast4: row.account_last4,
                ifscCode: row.ifsc_code
            });

            const sanctionLetterHtml = String(sanctionLetter?.html || '').trim();
            if (!sanctionLetterHtml) {
                continue;
            }

            await db.execute(
                `UPDATE loan_journeys
                 SET sanction_letter_html = ?, updated_at = NOW()
                 WHERE loan_id = ?`,
                [sanctionLetterHtml, row.loan_id]
            );

            await db.execute(
                `INSERT INTO sanction_letter_documents
                 (loan_id, user_id, document_status, sanction_letter_html, generated_source, generated_at, updated_at)
                 VALUES (?, ?, 'AVAILABLE', ?, 'REGENERATED_TEMPLATE', NOW(), NOW())
                 ON DUPLICATE KEY UPDATE
                   user_id = VALUES(user_id),
                   document_status = 'AVAILABLE',
                   sanction_letter_html = VALUES(sanction_letter_html),
                   generated_source = VALUES(generated_source),
                   generated_at = NOW(),
                   updated_at = NOW()`,
                [
                    row.loan_id,
                    normalizeUserIdForForeignKey(row.resolved_user_id),
                    sanctionLetterHtml
                ]
            );

            refreshedCount += 1;
        }

        if (refreshedCount > 0) {
            console.log(`[DB_SCHEMA] Regenerated sanction_letter_html for ${refreshedCount} loan journeys`);
        }
    } catch (error) {
        console.warn('[DB_SCHEMA] Failed to regenerate sanction_letter_html table', error.message);
    }
}

async function ensureLoanApplicationProgressTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS loan_application_progress (
            id INT AUTO_INCREMENT PRIMARY KEY,
            user_id INT NULL,
            mobile_number VARCHAR(15) NOT NULL,
            pan_number VARCHAR(10) NULL,
            current_step INT NOT NULL DEFAULT 1,
            journey_state_json LONGTEXT NULL,
            status ENUM('ACTIVE','COMPLETED','CLEARED') NOT NULL DEFAULT 'ACTIVE',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            UNIQUE KEY uniq_loan_application_progress_mobile (mobile_number),
            INDEX idx_loan_application_progress_user_id (user_id),
            INDEX idx_loan_application_progress_pan (pan_number),
            CONSTRAINT fk_loan_application_progress_user
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        )
    `;
    await db.execute(sql);

    await ensureTableColumn('loan_application_progress', 'pan_number', 'VARCHAR(10) NULL');
    await ensureTableColumn('loan_application_progress', 'current_step', 'INT NOT NULL DEFAULT 1');
    await ensureTableColumn('loan_application_progress', 'journey_state_json', 'LONGTEXT NULL');
    await ensureTableColumn('loan_application_progress', 'status', `ENUM('ACTIVE','COMPLETED','CLEARED') NOT NULL DEFAULT 'ACTIVE'`);

    await db.execute(
        `DELETE lap
         FROM loan_application_progress lap
         LEFT JOIN users u ON u.id = lap.user_id
         WHERE lap.user_id IS NOT NULL
           AND u.id IS NULL`
    );

    const loanApplicationProgressUserFk = await db.query(
        `SELECT CONSTRAINT_NAME
         FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'loan_application_progress'
           AND COLUMN_NAME = 'user_id'
           AND REFERENCED_TABLE_NAME = 'users'
         LIMIT 1`
    );
    if (!loanApplicationProgressUserFk.length) {
        await db.execute(
            `ALTER TABLE loan_application_progress
             ADD CONSTRAINT fk_loan_application_progress_user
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
    // x509_subject_name can contain long certificate DN strings; widen to TEXT if still VARCHAR
    await db.execute(
        `ALTER TABLE e_aadhaar_verifications MODIFY COLUMN x509_subject_name TEXT NULL`
    ).catch(() => {});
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

async function ensureDatabaseTableColumn(databaseName, tableName, columnName, definitionSql) {
    const rows = await db.queryOnDatabase(
        databaseName,
        `SELECT 1
         FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = ?
           AND TABLE_NAME = ?
           AND COLUMN_NAME = ?
         LIMIT 1`,
        [databaseName, tableName, columnName]
    );
    if (rows.length) return;
    await db.executeOnDatabase(databaseName, `ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definitionSql}`);
}

async function ensureIndexOnCurrentDatabase(tableName, indexName, columnSql, unique = false) {
    const rows = await db.query(
        `SELECT 1
         FROM INFORMATION_SCHEMA.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = ?
           AND INDEX_NAME = ?
         LIMIT 1`,
        [tableName, indexName]
    );
    if (rows.length) return;
    const keyword = unique ? 'UNIQUE INDEX' : 'INDEX';
    await db.execute(`ALTER TABLE ${tableName} ADD ${keyword} ${indexName} (${columnSql})`);
}

async function ensureUniqueIndexOnDatabase(databaseName, tableName, indexName, columnSql) {
    const rows = await db.queryOnDatabase(
        databaseName,
        `SELECT 1
         FROM INFORMATION_SCHEMA.STATISTICS
         WHERE TABLE_SCHEMA = ?
           AND TABLE_NAME = ?
           AND INDEX_NAME = ?
         LIMIT 1`,
        [databaseName, tableName, indexName]
    );
    if (rows.length) return;
    await db.executeOnDatabase(databaseName, `ALTER TABLE ${tableName} ADD UNIQUE INDEX ${indexName} (${columnSql})`);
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
            provider_active VARCHAR(16) NULL,
            provider_reason VARCHAR(255) NULL,
            provider_name_match VARCHAR(32) NULL,
            provider_mobile_match VARCHAR(32) NULL,
            provider_name_match_score DECIMAL(5,4) NULL,
            provider_bank_response VARCHAR(255) NULL,
            provider_bank_rrn VARCHAR(128) NULL,
            provider_bene_name VARCHAR(255) NULL,
            provider_bene_mobile VARCHAR(20) NULL,
            provider_bene_ifsc VARCHAR(11) NULL,
            provider_ifsc_status VARCHAR(32) NULL,
            provider_ifsc_bank_name VARCHAR(255) NULL,
            provider_audit_nature VARCHAR(64) NULL,
            provider_audit_value VARCHAR(128) NULL,
            provider_audit_timestamp VARCHAR(64) NULL,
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
    await ensureTableColumn('penny_drop_logs', 'provider_active', 'VARCHAR(16) NULL');
    await ensureTableColumn('penny_drop_logs', 'provider_reason', 'VARCHAR(255) NULL');
    await ensureTableColumn('penny_drop_logs', 'provider_name_match', 'VARCHAR(32) NULL');
    await ensureTableColumn('penny_drop_logs', 'provider_mobile_match', 'VARCHAR(32) NULL');
    await ensureTableColumn('penny_drop_logs', 'provider_name_match_score', 'DECIMAL(5,4) NULL');
    await ensureTableColumn('penny_drop_logs', 'provider_bank_response', 'VARCHAR(255) NULL');
    await ensureTableColumn('penny_drop_logs', 'provider_bank_rrn', 'VARCHAR(128) NULL');
    await ensureTableColumn('penny_drop_logs', 'provider_bene_name', 'VARCHAR(255) NULL');
    await ensureTableColumn('penny_drop_logs', 'provider_bene_mobile', 'VARCHAR(20) NULL');
    await ensureTableColumn('penny_drop_logs', 'provider_bene_ifsc', 'VARCHAR(11) NULL');
    await ensureTableColumn('penny_drop_logs', 'provider_ifsc_status', 'VARCHAR(32) NULL');
    await ensureTableColumn('penny_drop_logs', 'provider_ifsc_bank_name', 'VARCHAR(255) NULL');
    await ensureTableColumn('penny_drop_logs', 'provider_audit_nature', 'VARCHAR(64) NULL');
    await ensureTableColumn('penny_drop_logs', 'provider_audit_value', 'VARCHAR(128) NULL');
    await ensureTableColumn('penny_drop_logs', 'provider_audit_timestamp', 'VARCHAR(64) NULL');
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
            INDEX idx_moneyone_sessions_consent_id_updated (consent_id, updated_at, id),
            INDEX idx_moneyone_sessions_consent_handle_updated (consent_handle, updated_at, id),
            INDEX idx_moneyone_sessions_session_id_updated (session_id, updated_at, id),
            INDEX idx_moneyone_sessions_consent_handle (consent_handle),
            INDEX idx_moneyone_sessions_consent_id (consent_id),
            INDEX idx_moneyone_sessions_session_id (session_id),
            INDEX idx_moneyone_sessions_fi_request_id (fi_request_id)
        )
    `;
    await db.execute(sql);
    await ensureIndexOnCurrentDatabase('moneyone_sessions', 'idx_moneyone_sessions_mobile_status_updated', '`mobile_number`, `status`, `updated_at`, `id`');
    await ensureIndexOnCurrentDatabase('moneyone_sessions', 'idx_moneyone_sessions_mobile_updated', '`mobile_number`, `updated_at`, `id`');
    await ensureIndexOnCurrentDatabase('moneyone_sessions', 'idx_moneyone_sessions_consent_id_updated', '`consent_id`, `updated_at`, `id`');
    await ensureIndexOnCurrentDatabase('moneyone_sessions', 'idx_moneyone_sessions_consent_handle_updated', '`consent_handle`, `updated_at`, `id`');
    await ensureIndexOnCurrentDatabase('moneyone_sessions', 'idx_moneyone_sessions_session_id_updated', '`session_id`, `updated_at`, `id`');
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

async function ensureAccountAggregatorTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS account_aggregator (
            id INT AUTO_INCREMENT PRIMARY KEY,
            general_webhook_log_id INT NULL,
            source VARCHAR(120) NULL,
            provider VARCHAR(80) NULL,
            consent_handle VARCHAR(160) NULL,
            consent_id VARCHAR(160) NULL,
            session_id VARCHAR(160) NULL,
            status VARCHAR(80) NULL,
            redirect_target TEXT NULL,
            user_id INT NULL,
            mobile_number VARCHAR(20) NULL,
            debug_event VARCHAR(120) NULL,
            current_url TEXT NULL,
            request_payload JSON NULL,
            response_payload JSON NULL,
            headers_json JSON NULL,
            ip_address VARCHAR(100) NULL,
            user_agent VARCHAR(500) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_account_aggregator_general_log (general_webhook_log_id),
            INDEX idx_account_aggregator_consent_handle (consent_handle),
            INDEX idx_account_aggregator_consent_id (consent_id),
            INDEX idx_account_aggregator_session_id (session_id),
            INDEX idx_account_aggregator_status (status),
            INDEX idx_account_aggregator_mobile (mobile_number),
            INDEX idx_account_aggregator_created_at (created_at)
        )
    `;
    await executeWebhookDb(sql);
}

async function ensurePayuWebhookEventsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS payu_webhook_events (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            loan_id VARCHAR(32) NULL,
            user_id BIGINT NULL,
            mobile_number VARCHAR(64) NULL COMMENT 'Hashed lookup token, never raw mobile number',
            email VARCHAR(64) NULL COMMENT 'Hashed lookup token, never raw email',
            mobile_number_hmac VARCHAR(64) NULL COMMENT 'HMAC lookup token for mobile number',
            email_hmac VARCHAR(64) NULL COMMENT 'HMAC lookup token for email',
            txnid VARCHAR(64) NOT NULL DEFAULT '',
            mihpayid VARCHAR(128) NOT NULL DEFAULT '',
            provider_name VARCHAR(32) NOT NULL DEFAULT 'PAYU',
            event_type VARCHAR(120) NOT NULL DEFAULT '',
            payment_status VARCHAR(32) NULL,
            amount DECIMAL(15, 2) NULL,
            hash_valid BOOLEAN DEFAULT FALSE,
            verified BOOLEAN DEFAULT FALSE,
            settlement_status VARCHAR(80) NULL,
            signature VARCHAR(255) NULL,
            request_payload JSON NULL,
            response_payload JSON NULL,
            headers_json JSON NULL,
            ip_address VARCHAR(100) NULL,
            user_agent VARCHAR(500) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_payu_webhook_loan_id (loan_id),
            INDEX idx_payu_webhook_user_id (user_id),
            INDEX idx_payu_webhook_mobile_hmac (mobile_number_hmac),
            INDEX idx_payu_webhook_email_hmac (email_hmac),
            INDEX idx_payu_webhook_txnid (txnid),
            INDEX idx_payu_webhook_mihpayid (mihpayid),
            INDEX idx_payu_webhook_status (payment_status),
            INDEX idx_payu_webhook_event_type (event_type),
            INDEX idx_payu_webhook_created_at (created_at),
            UNIQUE KEY ux_payu_webhook_delivery (txnid, mihpayid, event_type)
        )
    `;
    await executeWebhookDb(sql);
    await executeWebhookDb('ALTER TABLE payu_webhook_events MODIFY COLUMN user_id BIGINT NULL');
    await ensureDatabaseTableColumn(GENERAL_WEBHOOK_DB_NAME, 'payu_webhook_events', 'mobile_number_hmac', "VARCHAR(64) NULL COMMENT 'HMAC lookup token for mobile number'");
    await ensureDatabaseTableColumn(GENERAL_WEBHOOK_DB_NAME, 'payu_webhook_events', 'email_hmac', "VARCHAR(64) NULL COMMENT 'HMAC lookup token for email'");
    await executeWebhookDb("UPDATE payu_webhook_events SET txnid = '' WHERE txnid IS NULL");
    await executeWebhookDb("UPDATE payu_webhook_events SET mihpayid = '' WHERE mihpayid IS NULL");
    await executeWebhookDb("UPDATE payu_webhook_events SET event_type = '' WHERE event_type IS NULL");
    await executeWebhookDb("ALTER TABLE payu_webhook_events MODIFY COLUMN txnid VARCHAR(64) NOT NULL DEFAULT ''");
    await executeWebhookDb("ALTER TABLE payu_webhook_events MODIFY COLUMN mihpayid VARCHAR(128) NOT NULL DEFAULT ''");
    await executeWebhookDb("ALTER TABLE payu_webhook_events MODIFY COLUMN event_type VARCHAR(120) NOT NULL DEFAULT ''");
    await ensureUniqueIndexOnDatabase(GENERAL_WEBHOOK_DB_NAME, 'payu_webhook_events', 'ux_payu_webhook_delivery', '`txnid`, `mihpayid`, `event_type`');
}

async function purgeExpiredPayuWebhookEvents() {
    try {
        const result = await executeWebhookDb(
            `DELETE FROM payu_webhook_events
             WHERE created_at < (NOW() - INTERVAL ? DAY)`,
            [PAYU_WEBHOOK_RETENTION_DAYS]
        );
        return result.affectedRows || 0;
    } catch (error) {
        console.error('[PAYU_WEBHOOK_RETENTION] Cleanup failed:', error.message);
        return 0;
    }
}

function schedulePayuWebhookEventPurge() {
    const run = async () => {
        await purgeExpiredPayuWebhookEvents();
    };
    run().catch((error) => console.error('[PAYU_WEBHOOK_RETENTION] Initial cleanup failed:', error.message));
    const interval = setInterval(() => {
        run().catch((error) => console.error('[PAYU_WEBHOOK_RETENTION] Scheduled cleanup failed:', error.message));
    }, 24 * 60 * 60 * 1000);
    if (typeof interval.unref === 'function') {
        interval.unref();
    }
    return interval;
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
    // How the salary figure was reached (or why none was), so reviewers and later recomputes do
    // not have to re-derive it from the audit log.
    await ensureDatabaseTableColumn(GENERAL_WEBHOOK_DB_NAME, 'cams_salary_profiles', 'salary_window_months', 'INT NOT NULL DEFAULT 0');
    await ensureDatabaseTableColumn(GENERAL_WEBHOOK_DB_NAME, 'cams_salary_profiles', 'salary_detection_mode', 'VARCHAR(64) NULL');
    await ensureDatabaseTableColumn(GENERAL_WEBHOOK_DB_NAME, 'cams_salary_profiles', 'salary_confidence', 'VARCHAR(16) NULL');
    await ensureDatabaseTableColumn(GENERAL_WEBHOOK_DB_NAME, 'cams_salary_profiles', 'salary_rejection_reason', 'VARCHAR(48) NULL');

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
    const selectMoneyoneSessionSql = `SELECT id, loan_id, user_id, mobile_number, email, consent_handle, consent_id, session_id,
                                             fi_request_id, vua, account_id, product_id, fetch_type, status, last_event_type,
                                             last_event_status, redirect_url, source, request_payload, response_payload,
                                             analysis_payload, created_at, updated_at
                                      FROM moneyone_sessions`;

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
                sql: `${selectMoneyoneSessionSql} FORCE INDEX (idx_moneyone_sessions_consent_id_updated)
                      WHERE consent_id = ?
                      ORDER BY updated_at DESC, id DESC
                      LIMIT 1`,
                params: [consentId]
            }
            : null,
        consentHandle
            ? {
                sql: `${selectMoneyoneSessionSql} FORCE INDEX (idx_moneyone_sessions_consent_handle_updated)
                      WHERE consent_handle = ?
                      ORDER BY updated_at DESC, id DESC
                      LIMIT 1`,
                params: [consentHandle]
            }
            : null,
        sessionId
            ? {
                sql: `${selectMoneyoneSessionSql} FORCE INDEX (idx_moneyone_sessions_session_id_updated)
                      WHERE session_id = ?
                      ORDER BY updated_at DESC, id DESC
                      LIMIT 1`,
                params: [sessionId]
            }
            : null,
        clientTxnId
            ? {
                sql: `${selectMoneyoneSessionSql}
                      WHERE JSON_UNQUOTE(JSON_EXTRACT(response_payload, '$.clienttxnid')) = ?
                         OR JSON_UNQUOTE(JSON_EXTRACT(request_payload, '$.clienttxnid')) = ?
                      ORDER BY updated_at DESC, id DESC
                      LIMIT 1`,
                params: [clientTxnId, clientTxnId]
            }
            : null,
        mobileNumber
            ? {
                sql: `${selectMoneyoneSessionSql} FORCE INDEX (idx_moneyone_sessions_mobile_updated)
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
        sessionId: normalized.sessionId || normalized.consentHandle,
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
            sessionId: existing.session_id || normalized.sessionId || existing.consent_handle || normalized.consentHandle,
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
        sessionId: normalized.sessionId || normalized.consentHandle,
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

async function ensureLoanLedgerEntriesTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS loan_ledger_entries (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            loan_id VARCHAR(32) NOT NULL,
            user_id INT NULL,
            entry_type VARCHAR(64) NOT NULL,
            allocation_type VARCHAR(32) NOT NULL DEFAULT '',
            direction VARCHAR(16) NOT NULL DEFAULT 'INFO',
            amount DECIMAL(15, 2) NOT NULL DEFAULT 0,
            balance_before DECIMAL(15, 2) NULL,
            balance_after DECIMAL(15, 2) NULL,
            reference_type VARCHAR(64) NOT NULL DEFAULT '',
            reference_id VARCHAR(128) NOT NULL DEFAULT '',
            payment_transaction_id INT NULL,
            status VARCHAR(32) NULL,
            source_table VARCHAR(64) NULL,
            metadata_json JSON NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            UNIQUE KEY uniq_loan_ledger_entries_event (entry_type, reference_type, reference_id, allocation_type),
            INDEX idx_loan_ledger_entries_loan (loan_id),
            INDEX idx_loan_ledger_entries_user (user_id),
            INDEX idx_loan_ledger_entries_type (entry_type),
            INDEX idx_loan_ledger_entries_reference (reference_type, reference_id),
            INDEX idx_loan_ledger_entries_created (created_at)
        )
    `;
    await db.execute(sql);
}

async function backfillLoanLedgerEntriesTable() {
    try {
        const paymentEvents = await db.execute(
            `INSERT INTO loan_ledger_entries
             (loan_id, user_id, entry_type, allocation_type, direction, amount, reference_type, reference_id, payment_transaction_id, status, source_table, metadata_json)
             SELECT
                pt.loan_id,
                pt.user_id,
                'PAYMENT_EVENT',
                '',
                CASE WHEN pt.status = 'SUCCESS' THEN 'CREDIT' ELSE 'INFO' END,
                pt.amount,
                'PAYU_TXN',
                pt.txnid,
                pt.id,
                pt.status,
                'payment_transactions',
                JSON_OBJECT(
                    'providerName', pt.provider_name,
                    'providerReferenceId', pt.provider_reference_id
                )
             FROM payment_transactions pt
             ON DUPLICATE KEY UPDATE
                user_id = VALUES(user_id),
                direction = VALUES(direction),
                amount = VALUES(amount),
                payment_transaction_id = VALUES(payment_transaction_id),
                status = VALUES(status),
                source_table = VALUES(source_table),
                metadata_json = VALUES(metadata_json),
                updated_at = CURRENT_TIMESTAMP`
        );

        const allocationEvents = await db.execute(
            `INSERT INTO loan_ledger_entries
             (loan_id, user_id, entry_type, allocation_type, direction, amount, reference_type, reference_id, payment_transaction_id, status, source_table, metadata_json)
             SELECT
                pa.loan_id,
                lj.user_id,
                'PAYMENT_ALLOCATION',
                pa.allocation_type,
                'CREDIT',
                pa.allocated_amount,
                'PAYMENT_TRANSACTION',
                pt.txnid,
                pa.payment_transaction_id,
                COALESCE(pt.status, 'SUCCESS'),
                'payment_allocations',
                JSON_OBJECT(
                    'allocatedAmount', pa.allocated_amount
                )
             FROM payment_allocations pa
             INNER JOIN payment_transactions pt ON pt.id = pa.payment_transaction_id
             LEFT JOIN loan_journeys lj ON lj.loan_id = pa.loan_id
             ON DUPLICATE KEY UPDATE
                user_id = VALUES(user_id),
                direction = VALUES(direction),
                amount = VALUES(amount),
                payment_transaction_id = VALUES(payment_transaction_id),
                status = VALUES(status),
                source_table = VALUES(source_table),
                metadata_json = VALUES(metadata_json),
                updated_at = CURRENT_TIMESTAMP`
        );

        const disbursalEvents = await db.execute(
            `INSERT INTO loan_ledger_entries
             (loan_id, user_id, entry_type, allocation_type, direction, amount, reference_type, reference_id, status, source_table, metadata_json)
             SELECT
                lj.loan_id,
                lj.user_id,
                'DISBURSAL',
                '',
                'DEBIT',
                COALESCE(lj.final_disbursement, lj.sanctioned_amount, 0),
                'LOAN_JOURNEY',
                lj.loan_id,
                'SUCCESS',
                'loan_journeys',
                JSON_OBJECT(
                    'stage', lj.stage,
                    'disbursedAt', lj.disbursed_at,
                    'sanctionedAmount', lj.sanctioned_amount,
                    'finalDisbursement', lj.final_disbursement
                )
             FROM loan_journeys lj
             WHERE lj.disbursed_at IS NOT NULL
                OR UPPER(COALESCE(lj.stage, '')) = 'DISBURSED'
             ON DUPLICATE KEY UPDATE
                user_id = VALUES(user_id),
                direction = VALUES(direction),
                amount = VALUES(amount),
                status = VALUES(status),
                source_table = VALUES(source_table),
                metadata_json = VALUES(metadata_json),
                updated_at = CURRENT_TIMESTAMP`
        );

        const collectionEvents = await db.execute(
            `INSERT INTO loan_ledger_entries
             (loan_id, user_id, entry_type, allocation_type, direction, amount, reference_type, reference_id, status, source_table, metadata_json)
             SELECT
                cc.loan_id,
                cc.user_id,
                'COLLECTION_SNAPSHOT',
                '',
                'INFO',
                cc.total_outstanding,
                'COLLECTION_CASE',
                cc.loan_id,
                cc.status,
                'collection_cases',
                JSON_OBJECT(
                    'bucketCode', cc.bucket_code,
                    'daysPastDue', cc.days_past_due,
                    'totalOutstanding', cc.total_outstanding,
                    'principalOutstanding', cc.principal_outstanding,
                    'interestOutstanding', cc.interest_outstanding,
                    'chargesOutstanding', cc.charges_outstanding,
                    'disbursedAt', cc.disbursed_at,
                    'dueDate', cc.due_date,
                    'sanctionedAmount', cc.sanctioned_amount,
                    'disbursedAmount', cc.disbursed_amount,
                    'interestAmount', cc.interest_amount,
                    'penaltyAmount', cc.penalty_amount
                )
             FROM collection_cases cc
             ON DUPLICATE KEY UPDATE
                user_id = VALUES(user_id),
                direction = VALUES(direction),
                amount = VALUES(amount),
                status = VALUES(status),
                source_table = VALUES(source_table),
                metadata_json = VALUES(metadata_json),
                updated_at = CURRENT_TIMESTAMP`
        );

        const counts = {
            paymentEvents: paymentEvents?.affectedRows ?? paymentEvents?.affectedRows ?? null,
            allocationEvents: allocationEvents?.affectedRows ?? allocationEvents?.affectedRows ?? null,
            disbursalEvents: disbursalEvents?.affectedRows ?? disbursalEvents?.affectedRows ?? null,
            collectionEvents: collectionEvents?.affectedRows ?? collectionEvents?.affectedRows ?? null
        };

        console.log('[DB_SCHEMA] Backfilled loan_ledger_entries', counts);
        return counts;
    } catch (error) {
        console.warn('[DB_SCHEMA] Failed to backfill loan_ledger_entries table', error.message);
        return null;
    }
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

const extractEAadhaarField = (payload = {}, keys = []) => {
    const value = findNestedFirstValue(payload, (key, currentValue) => {
        const normalizedKey = String(key || '').trim().toLowerCase();
        return keys.includes(normalizedKey) && currentValue != null && String(currentValue).trim();
    });
    return String(value || '').trim() || null;
};

const extractEAadhaarSubjectName = (payload = {}) => {
    const directSubjectName = extractEAadhaarField(payload, ['subjectname', 'x509_subject_name', 'x509subjectname']);
    if (directSubjectName) return directSubjectName;

    const nestedCommonName = findNestedFirstValue(payload, (key, currentValue) => {
        const normalizedKey = String(key || '').trim().toLowerCase();
        return ['commonname', 'subjectname'].includes(normalizedKey) && typeof currentValue === 'string' && currentValue.trim();
    });
    return String(nestedCommonName || '').trim() || null;
};

const hasMeaningfulEAadhaarData = (parsed = {}) => Boolean(
    parsed.name ||
    parsed.maskedUid ||
    parsed.aadhaarLast4 ||
    parsed.dob ||
    parsed.gender ||
    parsed.address ||
    parsed.district ||
    parsed.city ||
    parsed.state ||
    parsed.pincode ||
    parsed.country ||
    parsed.photoUrl ||
    parsed.aadhaarPdfUrl ||
    parsed.aadhaarJpegUrl ||
    parsed.x509SubjectName ||
    parsed.validAadhaarDsc
);

const parseEAadhaarResult = (payload = {}) => {
    const maskedUid = extractEAadhaarField(payload, [
        'uid',
        'maskeduid',
        'masked_uid',
        'maskedaadhaarnumber',
        'masked_aadhaar_number',
        'aadhaarnumber',
        'aadhaar_number',
        'aadhaar',
        'aadhar',
        'aadhar_number'
    ]);
    const uidDigits = maskedUid.replace(/\D/g, '');
    const splitAddress = findNestedFirstValue(payload, (key, currentValue) => {
        return String(key || '').trim().toLowerCase() === 'splitaddress'
            && currentValue
            && typeof currentValue === 'object'
            && !Array.isArray(currentValue);
    }) || {};
    const aadhaarLast4 = extractAadhaarLast4FromPayload(payload) || (uidDigits.length >= 4 ? uidDigits.slice(-4) : null);
    return {
        name: extractEAadhaarField(payload, ['name', 'fullname', 'full_name', 'holdername', 'holder_name']) || null,
        maskedUid: maskedUid || null,
        aadhaarLast4,
        dob: extractEAadhaarField(payload, ['dob', 'dateofbirth', 'date_of_birth']) || null,
        gender: extractEAadhaarField(payload, ['gender', 'sex']) || null,
        address: extractEAadhaarField(payload, ['address', 'addressline', 'address_line', 'fulladdress', 'full_address']) || String(splitAddress.addressLine || '').trim() || null,
        district: flattenAddressPart(splitAddress.district) || null,
        city: flattenAddressPart(splitAddress.city) || null,
        state: flattenAddressPart(splitAddress.state) || null,
        pincode: String(splitAddress.pincode || '').trim() || null,
        country: flattenAddressPart(splitAddress.country) || null,
        photoUrl: extractEAadhaarField(payload, ['photo', 'photo_url', 'photourl']) || null,
        aadhaarPdfUrl: extractEAadhaarField(payload, ['aadhaarpdf', 'aadhaar_pdf', 'aadhaar_pdf_url', 'aadhaarpdfurl']) || null,
        aadhaarJpegUrl: extractEAadhaarField(payload, ['aadhaarjpeg', 'aadhaar_jpeg', 'aadhaar_jpeg_url', 'aadhaarjpegurl']) || null,
        x509SubjectName: extractEAadhaarSubjectName(payload),
        validAadhaarDsc: extractEAadhaarField(payload, ['validaadhaardsc', 'valid_aadhaar_dsc']) || null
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

    const callbackUrl = resolveDigilockerCallbackUrl();
    if (callbackUrl) requestBody.callbackUrl = callbackUrl;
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

function normalizePanFetchV3Result(responseJson = {}, phoneNumber = '') {
    const result = responseJson?.result || {};
    const equifax = result.equifax || {};
    const contactInfo = equifax?.IDAndContactInfo || {};
    const personalInfo = contactInfo?.PersonalInfo || {};
    const identityInfo = contactInfo?.IdentityInfo || {};
    const equifaxAddressRows = Array.isArray(contactInfo?.AddressInfo) ? contactInfo.AddressInfo : [];
    const upiDetails = result?.upiDetails || {};
    const muleShield = result?.muleSheild || {};
    const gstDetails = result?.gstDetails?.result?.gstnDetailed || {};
    const gstPrincipalAddress = gstDetails?.principalPlaceAddress || {};
    const nameInfo = personalInfo?.Name || {};
    const firstName = String(nameInfo.FirstName || '').trim()
        || String(nameInfo.FullName || '').trim().split(/\s+/)[0]
        || String(muleShield?.pan?.firstName || '').trim()
        || 'CUSTOMER';
    const middleName = String(nameInfo.MiddleName || '').trim()
        || String(muleShield?.pan?.middleName || '').trim()
        || null;
    const lastName = String(nameInfo.LastName || '').trim()
        || String(nameInfo.FullName || '').trim().split(/\s+/).slice(1).join(' ')
        || String(muleShield?.pan?.lastName || '').trim()
        || 'NA';
    const fullName = String(nameInfo.FullName || '').trim()
        || [firstName, middleName, lastName].filter(Boolean).join(' ').trim()
        || String(upiDetails?.nameAtBank || '').trim()
        || null;
    const panNumber = normalizePan(identityInfo?.PANId?.[0]?.IdNumber || muleShield?.pan?.number || '');
    const dob = String(personalInfo?.DateOfBirth || muleShield?.pan?.dateOfBirth || '').trim() || null;
    const gender = String(personalInfo?.Gender || muleShield?.pan?.gender || '').trim() || null;
    const equifaxAddress = equifaxAddressRows[0] || {};
    const splitAddress = gstPrincipalAddress?.splitAddress || {};
    const stateCandidates = [
        equifaxAddress?.State,
        Array.isArray(splitAddress?.state) ? (Array.isArray(splitAddress.state[0]) ? splitAddress.state[0][1] || splitAddress.state[0][0] : splitAddress.state[0]) : splitAddress?.state,
        muleShield?.panAddress?.state,
        muleShield?.panAddress?.region
    ];
    const cityCandidates = [
        Array.isArray(splitAddress?.city) ? splitAddress.city[0] : splitAddress?.city,
        Array.isArray(splitAddress?.district) ? splitAddress.district[0] : splitAddress?.district,
        muleShield?.panAddress?.city,
        muleShield?.panAddress?.fullAddress ? String(muleShield.panAddress.fullAddress).split(',')[0] : null,
        equifaxAddress?.Address ? String(equifaxAddress.Address).split(',')[0] : null
    ];
    const pinCandidates = [
        equifaxAddress?.Postal,
        splitAddress?.pincode,
        muleShield?.panAddress?.pincode
    ];
    const addressTextCandidates = [
        equifaxAddress?.Address,
        gstPrincipalAddress?.address,
        muleShield?.panAddress?.fullAddress,
        muleShield?.panAddress?.addressLineOne
    ];
    const countryCandidates = [
        Array.isArray(splitAddress?.country) ? splitAddress.country[0] : splitAddress?.country,
        muleShield?.panAddress?.country,
        'IN'
    ];
    const mobileCandidates = [
        phoneNumber,
        Array.isArray(contactInfo?.PhoneInfo) ? contactInfo.PhoneInfo.find((item) => String(item?.typeCode || '').toUpperCase() === 'M')?.Number : null,
        Array.isArray(contactInfo?.PhoneInfo) ? contactInfo.PhoneInfo[0]?.Number : null
    ];
    const emailCandidates = [
        Array.isArray(contactInfo?.EmailAddressInfo) ? contactInfo.EmailAddressInfo[0]?.EmailAddress : null,
        gstPrincipalAddress?.emailId
    ];

    const pickFirst = (values) => values.find((value) => String(value || '').trim()) || null;
    const state = pickFirst(stateCandidates);
    const city = pickFirst(cityCandidates);
    const pincode = pickFirst(pinCandidates);
    const addressText = pickFirst(addressTextCandidates);
    const country = String(pickFirst(countryCandidates) || 'IN').trim().toUpperCase();
    const mobile = pickFirst(mobileCandidates);
    const email = pickFirst(emailCandidates);
    const addressJson = {
        address: addressText,
        line1: gstPrincipalAddress?.address || equifaxAddress?.Address || null,
        line2: gstPrincipalAddress?.tradeNameOfBusiness || null,
        city,
        district: Array.isArray(splitAddress?.district) ? splitAddress.district[0] : splitAddress?.district || null,
        state,
        pincode,
        country,
        locality: Array.isArray(splitAddress?.addressLine) ? splitAddress.addressLine[0] : splitAddress?.addressLine || null,
        source: 'SIGNZY_PAN_FETCH_V3',
        rawEquifaxAddress: equifaxAddress || null,
        rawGstAddress: gstPrincipalAddress || null
    };

    return {
        providerName: 'SIGNZY_PAN_FETCH_V3',
        pan: panNumber || null,
        fullname: fullName,
        first_name: firstName,
        middle_name: middleName,
        last_name: lastName,
        gender,
        dob,
        mobile: mobile ? normalizeMobileForComparison(mobile) : null,
        email,
        pan_type: 'SIGNZY_PAN_FETCH_V3',
        aadhaar_number: String(result?.muleSheild?.pan?.maskedAadhaarNumber || '').trim() || null,
        aadhaar_linked: null,
        address: addressJson,
        address_json: addressJson,
        upiDetails,
        equifax,
        muleSheild,
        gstDetails: result?.gstDetails || null,
        rawResult: result
    };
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
    const toDbNull = (value) => {
        if (value === undefined || value === null) return null;
        const text = String(value).trim();
        return text ? text : null;
    };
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
            toDbNull(requestId),
            Number.isFinite(userId) ? userId : null,
            toDbNull(mobile),
            toDbNull(email),
            toDbNull(parsed?.name),
            toDbNull(parsed?.maskedUid),
            toDbNull(parsed?.aadhaarLast4),
            toDbNull(parsed?.dob),
            toDbNull(parsed?.gender),
            toDbNull(parsed?.address),
            toDbNull(parsed?.district),
            toDbNull(parsed?.city),
            toDbNull(parsed?.state),
            toDbNull(parsed?.pincode),
            toDbNull(parsed?.country),
            toDbNull(parsed?.photoUrl),
            toDbNull(parsed?.aadhaarPdfUrl),
            toDbNull(parsed?.aadhaarJpegUrl),
            toDbNull(parsed?.x509SubjectName),
            toDbNull(parsed?.validAadhaarDsc),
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

function getConfiguredPublicBaseUrl() {
    return String(
        process.env.PUBLIC_BASE_URL
        || process.env.APP_BASE_URL
        || process.env.BACKEND_BASE_URL
        || ''
    ).trim().replace(/\/+$/, '');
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
        try {
            return await fs.promises.readFile(fullPath);
        } catch (error) {
            if (error && error.code === 'ENOENT') {
                const missingFileError = new Error('Temporary selfie file was not found. Please capture your selfie again.');
                missingFileError.code = error.code;
                missingFileError.statusCode = 404;
                throw missingFileError;
            }
            throw error;
        }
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

// Keeps the customer's selfie once a loan journey starts, so the customer page and the admin's
// face match have a photo to work from. The temp upload is copied to a permanent key when S3 is
// on; a stored URL that cannot be copied is kept as it is. Either way the URL lands on
// users.profile_pic_url (first one wins) and, with an application, in documents.
//
// Until this change only a LOCAL temp file was promoted. Every production upload goes to S3
// (temp/<mobile>/...), so the function returned early and no customer ever got a profile photo:
// 0 of 574 users had one while 620 temp selfies sat in the bucket.
async function promoteSelfieToPermanentStorage({ selfieUrl = '', mobile = '', userId = null, applicationId = null } = {}) {
    const normalizedSelfieUrl = String(selfieUrl || '').trim();
    if (!normalizedSelfieUrl) {
        return { finalUrl: '', promoted: false };
    }

    const internal = resolveInternalImageUrlParts(normalizedSelfieUrl);
    if (!internal) {
        return { finalUrl: normalizedSelfieUrl, promoted: false };
    }

    const storedPath = internal.type === 's3' ? internal.key : internal.relativePath;
    const isTempUpload = String(storedPath || '').startsWith('temp/');
    let finalUrl = normalizedSelfieUrl;
    let promoted = false;

    if (isTempUpload && s3Enabled && s3) {
        const selfieBytes = await loadImageBufferFromStoredUrl(normalizedSelfieUrl);
        const mobileSegment = sanitizeUploadPathSegment(mobile || 'anonymous', 'anonymous');
        const sourceExtension = path.extname(storedPath || '').toLowerCase() || '.png';
        const promotedKey = path.posix.join(
            'users',
            mobileSegment,
            'LIVE_PHOTO',
            `${Date.now()}-matched-selfie${sourceExtension}`
        );
        await s3.send(new PutObjectCommand({
            Bucket: process.env.AWS_S3_BUCKET,
            Key: promotedKey,
            Body: selfieBytes,
            ContentType: inferContentTypeFromUrl(storedPath, 'image/png')
        }));
        const configuredBaseUrl = getConfiguredPublicBaseUrl();
        const baseUrl = configuredBaseUrl || (process.env.VERCEL ? '' : `http://localhost:${port}`);
        finalUrl = `${baseUrl}/api/view-image?key=${encodeURIComponent(promotedKey)}`;
        promoted = true;
    }

    if (userId) {
        const existingUser = await db.query('SELECT profile_pic_url FROM users WHERE id = ? LIMIT 1', [userId]);
        const hasProfilePic = Boolean(existingUser?.[0]?.profile_pic_url);
        if (!hasProfilePic) {
            await db.execute('UPDATE users SET profile_pic_url = ? WHERE id = ?', [finalUrl, userId]);
        }
    }

    if (applicationId) {
        await db.execute(
            'INSERT INTO documents (application_id, document_type, file_path) VALUES (?, ?, ?)',
            [applicationId, 'LIVE_PHOTO', finalUrl]
        );
    }

    return { finalUrl, promoted };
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
    lowScoreAmount: { valueType: 'number', defaultValue: DEFAULT_OFFER_RULE_CONFIG.lowScoreAmount, description: 'Minimum offer amount for bureau score below the low-score threshold' },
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

const RUNTIME_FEATURE_SETTING_DEFINITIONS = {
    loanProgressSaveEnabled: {
        valueType: 'boolean',
        defaultValue: false,
        description: 'Enable save-and-resume behavior for the loan application journey'
    }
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

async function ensureBrePassTable() {
    await db.execute(`
        CREATE TABLE IF NOT EXISTS bre_pass (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            user_id INT NULL,
            mobile_number VARCHAR(15) NULL,
            pan_number VARCHAR(10) NULL,
            pass_mode VARCHAR(50) NOT NULL DEFAULT 'FULL_APPROVE',
            priority INT NOT NULL DEFAULT 0,
            rule_scope VARCHAR(255) NULL,
            engine_scope VARCHAR(255) NULL,
            valid_from DATETIME NULL,
            remarks VARCHAR(255) NULL,
            created_by VARCHAR(100) NULL,
            approved_by VARCHAR(100) NULL,
            reference_id VARCHAR(150) NULL,
            is_active BOOLEAN NOT NULL DEFAULT TRUE,
            expires_at DATETIME NULL,
            max_usage_count INT NULL,
            used_count INT NOT NULL DEFAULT 0,
            last_used_at DATETIME NULL,
            metadata JSON NULL,
            conditions_json JSON NULL,
            decision_override_payload JSON NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_bre_pass_user_active (user_id, is_active),
            INDEX idx_bre_pass_mobile_active (mobile_number, is_active),
            INDEX idx_bre_pass_pan_active (pan_number, is_active),
            INDEX idx_bre_pass_priority (priority),
            INDEX idx_bre_pass_expires_at (expires_at)
        )
    `);

    await ensureTableColumn('bre_pass', 'pass_mode', "VARCHAR(50) NOT NULL DEFAULT 'FULL_APPROVE'");
    await ensureTableColumn('bre_pass', 'priority', 'INT NOT NULL DEFAULT 0');
    await ensureTableColumn('bre_pass', 'rule_scope', 'VARCHAR(255) NULL');
    await ensureTableColumn('bre_pass', 'engine_scope', 'VARCHAR(255) NULL');
    await ensureTableColumn('bre_pass', 'valid_from', 'DATETIME NULL');
    await ensureTableColumn('bre_pass', 'approved_by', 'VARCHAR(100) NULL');
    await ensureTableColumn('bre_pass', 'reference_id', 'VARCHAR(150) NULL');
    await ensureTableColumn('bre_pass', 'max_usage_count', 'INT NULL');
    await ensureTableColumn('bre_pass', 'used_count', 'INT NOT NULL DEFAULT 0');
    await ensureTableColumn('bre_pass', 'last_used_at', 'DATETIME NULL');
    await ensureTableColumn('bre_pass', 'conditions_json', 'JSON NULL');
    await ensureTableColumn('bre_pass', 'decision_override_payload', 'JSON NULL');

    const safeMigrationExecute = async (sql) => {
        try {
            await db.getPool().execute(sql);
        } catch (error) {
            if (error && (error.code === 'ER_DUP_KEYNAME' || error.code === 'ER_DUP_FIELDNAME')) return;
            throw error;
        }
    };

    await safeMigrationExecute('ALTER TABLE bre_pass ADD INDEX idx_bre_pass_priority (priority)');
}

const BRE_PASS_MODES = Object.freeze({
    FULL_APPROVE: 'FULL_APPROVE',
    FEATURE_OVERRIDE_ONLY: 'FEATURE_OVERRIDE_ONLY',
    DECLINE_OVERRIDE: 'DECLINE_OVERRIDE'
});

function parseBrePassJson(rawValue) {
    if (!rawValue) return null;
    if (typeof rawValue === 'object') return rawValue;
    try {
        return JSON.parse(rawValue);
    } catch (_error) {
        return null;
    }
}

function parseBrePassScopeList(rawValue) {
    if (!rawValue) return [];
    if (Array.isArray(rawValue)) {
        return rawValue.map((item) => String(item || '').trim()).filter(Boolean);
    }
    return String(rawValue || '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
}

function normalizeBrePassMode(rawValue) {
    const normalized = String(rawValue || '').trim().toUpperCase();
    if (normalized === BRE_PASS_MODES.FEATURE_OVERRIDE_ONLY) return BRE_PASS_MODES.FEATURE_OVERRIDE_ONLY;
    if (normalized === BRE_PASS_MODES.DECLINE_OVERRIDE) return BRE_PASS_MODES.DECLINE_OVERRIDE;
    return BRE_PASS_MODES.FULL_APPROVE;
}

function isBrePassScopeMatch(scopeValue, contextValue) {
    const scopes = parseBrePassScopeList(scopeValue);
    if (!scopes.length) return true;
    if (!contextValue) return false;

    const normalizedContext = String(contextValue || '').trim().toLowerCase();
    return scopes.some((scope) => {
        const normalizedScope = String(scope || '').trim().toLowerCase();
        return normalizedScope === '*'
            || normalizedScope === 'all'
            || normalizedScope === normalizedContext;
    });
}

function isBrePassConditionMatch(row, { sourceContext = null, engineVersion = null } = {}) {
    const conditions = parseBrePassJson(row?.conditions_json);
    if (!conditions || typeof conditions !== 'object' || Array.isArray(conditions)) return true;

    if (!isBrePassScopeMatch(conditions.sourceContext || conditions.source_context || conditions.route, sourceContext)) {
        return false;
    }

    if (!isBrePassScopeMatch(conditions.engineVersion || conditions.engine_version, engineVersion)) {
        return false;
    }

    return true;
}

function getBrePassSpecificity(row, { userId = null, mobileNumber = null, panNumber = null } = {}) {
    const normalizedMobile = String(mobileNumber || '').trim();
    const normalizedPan = String(panNumber || '').trim().toUpperCase();
    const numericUserId = Number.isFinite(Number(userId)) && Number(userId) > 0 ? Number(userId) : null;

    if (numericUserId !== null && Number(row?.user_id) === numericUserId) return 3;
    if (normalizedMobile && String(row?.mobile_number || '').trim() === normalizedMobile) return 2;
    if (normalizedPan && String(row?.pan_number || '').trim().toUpperCase() === normalizedPan) return 1;
    return 0;
}

async function findActiveBrePass({ userId = null, mobileNumber = null, panNumber = null, sourceContext = null, engineVersion = null } = {}) {
    const normalizedMobile = String(mobileNumber || '').trim() || null;
    const normalizedPan = String(panNumber || '').trim().toUpperCase() || null;
    const numericUserId = Number.isFinite(Number(userId)) && Number(userId) > 0 ? Number(userId) : null;
    const matchClauses = [];
    const params = [];

    if (numericUserId !== null) {
        matchClauses.push(`user_id = ?`);
        params.push(numericUserId);
    }
    if (normalizedMobile) {
        matchClauses.push(`mobile_number = ?`);
        params.push(normalizedMobile);
    }
    if (normalizedPan) {
        matchClauses.push(`UPPER(pan_number) = ?`);
        params.push(normalizedPan);
    }

    if (!matchClauses.length) return null;

    const rows = await db.query(
        `SELECT id, user_id, mobile_number, pan_number, pass_mode, priority, rule_scope, engine_scope, valid_from, remarks,
                created_by, approved_by, reference_id, is_active, expires_at, max_usage_count, used_count, last_used_at,
                metadata, conditions_json, decision_override_payload, created_at, updated_at
         FROM bre_pass
         WHERE is_active = TRUE
           AND (valid_from IS NULL OR valid_from <= NOW())
           AND (expires_at IS NULL OR expires_at > NOW())
           AND (max_usage_count IS NULL OR used_count < max_usage_count)
           AND (${matchClauses.join(' OR ')})
         ORDER BY priority DESC, updated_at DESC, id DESC`,
        params
    );

    const candidates = rows
        .filter((row) => isBrePassScopeMatch(row.rule_scope, sourceContext))
        .filter((row) => isBrePassScopeMatch(row.engine_scope, engineVersion))
        .filter((row) => isBrePassConditionMatch(row, { sourceContext, engineVersion }))
        .sort((left, right) => {
            const priorityDiff = Number(right?.priority || 0) - Number(left?.priority || 0);
            if (priorityDiff !== 0) return priorityDiff;

            const specificityDiff = getBrePassSpecificity(right, { userId: numericUserId, mobileNumber: normalizedMobile, panNumber: normalizedPan })
                - getBrePassSpecificity(left, { userId: numericUserId, mobileNumber: normalizedMobile, panNumber: normalizedPan });
            if (specificityDiff !== 0) return specificityDiff;

            const leftUpdatedAt = new Date(left?.updated_at || 0).getTime();
            const rightUpdatedAt = new Date(right?.updated_at || 0).getTime();
            if (rightUpdatedAt !== leftUpdatedAt) return rightUpdatedAt - leftUpdatedAt;

            return Number(right?.id || 0) - Number(left?.id || 0);
        });

    return candidates[0] || null;
}

const BRE_PASS_OVERRIDE_FIELD_DEFINITIONS = {
    cibilScore: 'number',
    monthlySalary: 'number',
    totalSalary: 'number',
    salarySource: 'string',
    settlementLast3Months: 'number',
    defaultLast3Months: 'number',
    overdueAmountLast3Months: 'number',
    recentPersonalLoanAmountLast3Months: 'number',
    totalBorrowingLast24Months: 'number',
    overdueAmountLast6Months: 'number',
    maxDpdLast3Months: 'number',
    writeOffLast3Months: 'number',
    aaBounceCountLast1Month: 'number',
    aaBounceCountLast3Months: 'number',
    estimatedSalaryFromBureau: 'number',
    bureauEstimatedLoanAmount: 'number',
    averageEligibleAaCreditsLast6Months: 'number',
    netSurplusIncomeEstimateAmount: 'number',
    activeLoansCount: 'number',
    settlementLast3Years: 'number',
    hasHomeLoan: 'boolean',
    hasCarLoan: 'boolean',
    hasOtherLoan: 'boolean',
    hasBureauLoanSignal: 'boolean',
    detectedLoanTypes: 'array'
};

const BRE_PASS_OVERRIDE_ALIASES = {
    isSettlementLast3Months: 'settlementLast3Months',
    isDefaultLast3Months: 'defaultLast3Months',
    isWriteOffLast3Months: 'writeOffLast3Months',
    isHomeLoan: 'hasHomeLoan',
    isCarLoan: 'hasCarLoan',
    isOtherLoan: 'hasOtherLoan'
};

function parseBrePassMetadata(rawMetadata) {
    const parsed = parseBrePassJson(rawMetadata);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function normalizeBrePassOverrideValue(fieldName, rawValue) {
    const valueType = BRE_PASS_OVERRIDE_FIELD_DEFINITIONS[fieldName];
    if (!valueType) return undefined;

    if (valueType === 'number') {
        if (typeof rawValue === 'boolean') {
            return rawValue ? 1 : 0;
        }
        const parsed = Number(rawValue);
        return Number.isFinite(parsed) ? parsed : undefined;
    }

    if (valueType === 'boolean') {
        if (typeof rawValue === 'boolean') return rawValue;
        const normalized = String(rawValue || '').trim().toLowerCase();
        if (['true', '1', 'yes', 'y'].includes(normalized)) return true;
        if (['false', '0', 'no', 'n'].includes(normalized)) return false;
        return undefined;
    }

    if (valueType === 'array') {
        if (Array.isArray(rawValue)) {
            return rawValue.map((item) => String(item || '').trim()).filter(Boolean);
        }
        if (typeof rawValue === 'string') {
            return rawValue.split(',').map((item) => item.trim()).filter(Boolean);
        }
        return undefined;
    }

    if (valueType === 'string') {
        const normalized = String(rawValue || '').trim();
        return normalized || undefined;
    }

    return undefined;
}

function extractBrePassFeatureOverrides(brePassRow = null) {
    if (!brePassRow) return {};

    const metadata = parseBrePassMetadata(brePassRow.metadata);
    const rawOverrides = metadata.featureOverrides
        || metadata.feature_overrides
        || metadata.underwritingSnapshotOverrides
        || metadata.underwriting_snapshot_overrides
        || {};

    if (!rawOverrides || typeof rawOverrides !== 'object' || Array.isArray(rawOverrides)) {
        return {};
    }

    const normalizedOverrides = {};
    for (const [rawFieldName, rawValue] of Object.entries(rawOverrides)) {
        const fieldName = BRE_PASS_OVERRIDE_ALIASES[rawFieldName] || rawFieldName;
        const normalizedValue = normalizeBrePassOverrideValue(fieldName, rawValue);
        if (normalizedValue !== undefined) {
            normalizedOverrides[fieldName] = normalizedValue;
        }
    }

    return normalizedOverrides;
}

function applyBrePassToUnderwritingSnapshot(underwritingSnapshot = {}, brePassRow = null) {
    const overrides = extractBrePassFeatureOverrides(brePassRow);
    const overrideFields = Object.keys(overrides);

    if (!overrideFields.length) {
        return {
            underwritingSnapshot,
            appliedOverrides: {}
        };
    }

    return {
        underwritingSnapshot: {
            ...(underwritingSnapshot || {}),
            ...overrides
        },
        appliedOverrides: overrides
    };
}

function applyBrePassDecisionOverridePayload(decision = {}, brePassRow = null) {
    const payload = parseBrePassJson(brePassRow?.decision_override_payload);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return decision;

    const merged = {
        ...(decision || {}),
        ...payload
    };

    if (payload.amount != null || payload.offeredAmount != null) {
        const amount = Number(payload.amount ?? payload.offeredAmount);
        if (Number.isFinite(amount)) {
            merged.amount = amount;
            merged.offeredAmount = amount;
        }
    }

    if (payload.approved != null) {
        merged.approved = Boolean(payload.approved);
    }

    if (payload.decisionStatus != null) {
        merged.decisionStatus = String(payload.decisionStatus);
    }

    const overridePf = payload.processingFeePercent ?? payload.processingFee ?? brePassRow?.metadata?.processingFee;
    const overrideInterest = payload.interestPerDay ?? payload.interestRatePerDay ?? brePassRow?.metadata?.interestRatePerDay;
    if (overridePf != null || overrideInterest != null) {
        const rawPfNum = Number(overridePf);
        const resolvedPfPercent = Number.isFinite(rawPfNum) && rawPfNum > 0 ? (rawPfNum <= 1 ? rawPfNum * 100 : rawPfNum) : null;
        const rawInterestNum = Number(overrideInterest);
        const resolvedInterestPerDay = Number.isFinite(rawInterestNum) && rawInterestNum > 0 ? (rawInterestNum >= 1 ? rawInterestNum / 100 : rawInterestNum) : null;

        merged.pricing = {
            ...(merged.pricing || {}),
            interestType: 'PER_DAY',
            gstApplicable: merged.pricing?.gstApplicable !== false,
            processingFeePercent: resolvedPfPercent ?? merged.pricing?.processingFeePercent ?? null,
            interestPerDay: resolvedInterestPerDay ?? merged.pricing?.interestPerDay ?? null
        };
    }

    const overrideTenure = payload.tenureDays ?? payload.maxTenureDays ?? payload.tenure ?? brePassRow?.metadata?.tenureDays ?? brePassRow?.metadata?.maxTenureDays ?? brePassRow?.metadata?.tenure;
    if (overrideTenure != null) {
        const rawTenureNum = Number(overrideTenure);
        if (Number.isFinite(rawTenureNum) && rawTenureNum > 0) {
            merged.tenureDays = Math.round(rawTenureNum);
            merged.maxTenureDays = Math.round(rawTenureNum);
            merged.crmTenureOverride = true;
        }
    }

    return {
        ...merged,
        brePassDecisionOverrideApplied: true
    };
}

function applyBrePassToDecision(decision = {}, brePassRow = null, { fallbackAmount = 0 } = {}) {
    if (!brePassRow) return decision;

    const passMode = normalizeBrePassMode(brePassRow.pass_mode);
    const existingAmount = Number(decision?.amount || decision?.offeredAmount || 0);
    const remarks = String(brePassRow.remarks || '').trim();
    let nextDecision = { ...(decision || {}) };

    if (passMode === BRE_PASS_MODES.FULL_APPROVE) {
        nextDecision = {
            ...nextDecision,
            approved: true,
            amount: existingAmount > 0 ? existingAmount : 0,
            offeredAmount: existingAmount > 0 ? existingAmount : 0,
            decisionStatus: 'APPROVED',
            ruleCode: 'BRE_PASS',
            reason: remarks || 'BRE bypass applied from bre_pass table',
            displayReason: remarks || 'Your offer was approved through a BRE bypass override.'
        };
    } else if (passMode === BRE_PASS_MODES.DECLINE_OVERRIDE) {
        nextDecision = {
            ...nextDecision,
            approved: false,
            amount: 0,
            offeredAmount: 0,
            decisionStatus: 'DECLINED',
            ruleCode: 'BRE_PASS_DECLINE',
            reason: remarks || 'BRE decline override applied from bre_pass table',
            displayReason: remarks || 'Your offer was declined through a BRE override.'
        };
    }

    nextDecision = applyBrePassDecisionOverridePayload(nextDecision, brePassRow);

    // A manual pass may lift the offer above the BRE's own amount only by a bounded share of it
    // (globalPolicies.brePass.maxUpliftOverAutoPct). existingAmount is the automatic amount, before the pass.
    let brePassCap = null;
    if (passMode === BRE_PASS_MODES.FULL_APPROVE) {
        const passCap = capManualPassAmount({
            passAmount: Number(nextDecision?.amount ?? nextDecision?.offeredAmount ?? 0),
            autoAmount: existingAmount,
            policy: FINNCUBE_RULE_SCHEMA_V3?.globalPolicies?.brePass,
            nearest: FINNCUBE_RULE_SCHEMA_V3?.globalPolicies?.roundingPolicy?.nearest || 1000
        });
        if (passCap.capped) {
            nextDecision = {
                ...nextDecision,
                amount: passCap.amount,
                offeredAmount: passCap.amount,
                ...(passCap.amount > 0 ? {} : { approved: false, decisionStatus: 'DECLINED' })
            };
        }
        if (passCap.capped || passCap.reason) {
            brePassCap = {
                capped: passCap.capped,
                autoAmount: passCap.autoAmount,
                requestedAmount: passCap.requestedAmount,
                ceiling: passCap.ceiling,
                reason: passCap.reason
            };
        }
    }

    return {
        ...nextDecision,
        ...(brePassCap ? { brePassCap } : {}),
        brePassApplied: true,
        brePassId: brePassRow.id || null,
        brePassMode: passMode,
        brePassSource: {
            userId: brePassRow.user_id || null,
            mobileNumber: brePassRow.mobile_number || null,
            panNumber: brePassRow.pan_number || null,
            createdBy: brePassRow.created_by || null,
            approvedBy: brePassRow.approved_by || null,
            referenceId: brePassRow.reference_id || null,
            expiresAt: brePassRow.expires_at || null,
            validFrom: brePassRow.valid_from || null,
            priority: Number(brePassRow.priority || 0)
        }
    };
}

function summarizeUnderwritingSignals(snapshot = {}) {
    if (!snapshot || typeof snapshot !== 'object') return '';
    const parts = [];
    const score = Number(snapshot.cibilScore ?? snapshot.creditScore);
    if (Number.isFinite(score) && score > 0) parts.push(`score ${score}`);
    const salaryAmount = Number(snapshot.monthlySalary ?? snapshot.totalSalary);
    if (Number.isFinite(salaryAmount) && salaryAmount > 0) {
        parts.push(`salary Rs.${salaryAmount.toLocaleString('en-IN')}`);
    }
    if (snapshot.salarySource) parts.push(`salary source ${snapshot.salarySource}`);
    if (Number.isFinite(Number(snapshot.recentPersonalLoanAmountLast3Months))) {
        parts.push(`recent PL Rs.${Number(snapshot.recentPersonalLoanAmountLast3Months).toLocaleString('en-IN')}`);
    }
    if (Number.isFinite(Number(snapshot.totalBorrowingLast24Months))) {
        parts.push(`24M borrowing Rs.${Number(snapshot.totalBorrowingLast24Months).toLocaleString('en-IN')}`);
    }
    if (Number.isFinite(Number(snapshot.maxDpdLast3Months))) parts.push(`max DPD ${Number(snapshot.maxDpdLast3Months)}`);
    if (Number.isFinite(Number(snapshot.overdueAmountLast6Months))) {
        parts.push(`6M overdue Rs.${Number(snapshot.overdueAmountLast6Months).toLocaleString('en-IN')}`);
    }
    if (Number.isFinite(Number(snapshot.aaBounceCountLast1Month))) parts.push(`AA bounce 1M ${Number(snapshot.aaBounceCountLast1Month)}`);
    if (Number.isFinite(Number(snapshot.aaBounceCountLast3Months))) parts.push(`AA bounce 3M ${Number(snapshot.aaBounceCountLast3Months)}`);
    return parts.join(', ');
}

function buildDecisionExplanation({ decision = {}, underwritingSnapshot = null, creditScore = null, salaryAmount = null, salarySource = null, salaryDetectionMode = null } = {}) {
    const normalizedDecision = decision && typeof decision === 'object' ? decision : {};
    const amount = Number(normalizedDecision?.offeredAmount ?? normalizedDecision?.amount ?? 0);
    const approved = Boolean(normalizedDecision?.approved) && amount > 0;
    const segmentCode = String(normalizedDecision?.segmentCode || normalizedDecision?.segment || '').trim() || 'UNMATCHED';
    const ruleCode = String(normalizedDecision?.ruleCode || '').trim() || 'UNKNOWN_RULE';
    const method = String(normalizedDecision?.checks?.amountCalculation || '').trim() || 'RULE_EVALUATION';
    const score = Number(creditScore ?? underwritingSnapshot?.cibilScore ?? underwritingSnapshot?.creditScore);
    const resolvedSalary = Number(salaryAmount ?? underwritingSnapshot?.monthlySalary ?? underwritingSnapshot?.totalSalary);
    const resolvedSalarySource = String(salarySource || underwritingSnapshot?.salarySource || '').trim() || null;
    const resolvedSalaryDetectionMode = String(salaryDetectionMode || underwritingSnapshot?.salaryDetectionMode || '').trim() || null;
    const signalSummary = summarizeUnderwritingSignals({
        ...(underwritingSnapshot || {}),
        cibilScore: Number.isFinite(score) ? score : underwritingSnapshot?.cibilScore,
        monthlySalary: Number.isFinite(resolvedSalary) ? resolvedSalary : underwritingSnapshot?.monthlySalary,
        totalSalary: Number.isFinite(resolvedSalary) ? resolvedSalary : underwritingSnapshot?.totalSalary,
        salarySource: resolvedSalarySource || underwritingSnapshot?.salarySource || null
    });

    const title = approved
        ? `Offer approved under ${segmentCode}`
        : `Offer ${String(normalizedDecision?.decisionStatus || 'DECLINED').toUpperCase()} under ${segmentCode}`;

    const lines = [];
    lines.push(approved
        ? `Approved for Rs.${amount.toLocaleString('en-IN')} under rule ${ruleCode}.`
        : `Declined under rule ${ruleCode}.`);
    lines.push(Number.isFinite(score) && score > 0
        ? `Credit score: ${score}.`
        : 'Credit score was unavailable.');
    if (Number.isFinite(resolvedSalary) && resolvedSalary > 0) {
        const salaryVia = [resolvedSalarySource, resolvedSalaryDetectionMode].filter(Boolean).join(' / ');
        lines.push(`Salary checked at Rs.${resolvedSalary.toLocaleString('en-IN')}${salaryVia ? ` via ${salaryVia}` : ''}.`);
    } else {
        lines.push('No verified salary amount was available.');
    }
    if (signalSummary) {
        lines.push(`Signals: ${signalSummary}.`);
    }

    return {
        title,
        text: lines.join(' '),
        method,
        signalSummary: signalSummary || null
    };
}

function normalizeFinalOfferDecision(decision = {}, context = {}) {
    const normalized = { ...(decision || {}) };
    const rawAmount = Number(normalized?.amount ?? normalized?.offeredAmount ?? 0);
    const amount = Number.isFinite(rawAmount) && rawAmount > 0 ? Math.min(rawAmount, GLOBAL_MAX_LOAN_AMOUNT) : 0;
    const explicitlyApproved = normalized?.approved === true || String(normalized?.decisionStatus || '').trim().toUpperCase() === 'APPROVED';
    const approved = explicitlyApproved && amount > 0;
    const decisionStatus = approved
        ? 'APPROVED'
        : (String(normalized?.decisionStatus || '').trim().toUpperCase() || 'DECLINED');
    const underwritingSnapshot = context?.underwritingSnapshot || null;
    const manualSalaryAccountMessage = String(underwritingSnapshot?.manualSalaryAccountMessage || '').trim() || null;
    const explanation = buildDecisionExplanation({
        decision: {
            ...normalized,
            approved,
            amount: approved ? amount : 0,
            offeredAmount: approved ? amount : 0,
            decisionStatus
        },
        ...context
    });

    return {
        ...normalized,
        approved,
        isEligible: approved,
        amount: approved ? amount : 0,
        offeredAmount: approved ? amount : 0,
        decisionStatus,
        decisionExplanationTitle: explanation.title,
        decisionExplanation: explanation.text,
        decisionMethod: explanation.method,
        decisionSignalSummary: explanation.signalSummary,
        manualSalaryAccountMessage,
        fallbackFromAaToCrif: Boolean(underwritingSnapshot?.fallbackFromAaToCrif),
        maxAllowedLoanAmount: GLOBAL_MAX_LOAN_AMOUNT
    };
}

async function noteBrePassUsage(brePassRow = null) {
    const brePassId = Number(brePassRow?.id || 0);
    if (!brePassId) return;

    await db.execute(
        `UPDATE bre_pass
         SET used_count = used_count + 1,
             last_used_at = NOW()
         WHERE id = ?`,
        [brePassId]
    );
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

async function ensureRuntimeFeatureSettingsTable() {
    await db.execute(`
        CREATE TABLE IF NOT EXISTS runtime_feature_settings (
            setting_key VARCHAR(100) PRIMARY KEY,
            setting_value VARCHAR(255) NOT NULL,
            value_type ENUM('number','string','boolean') NOT NULL DEFAULT 'boolean',
            description VARCHAR(500) NULL,
            updated_by VARCHAR(100) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )
    `);

    for (const [settingKey, definition] of Object.entries(RUNTIME_FEATURE_SETTING_DEFINITIONS)) {
        await db.execute(
            `INSERT INTO runtime_feature_settings (setting_key, setting_value, value_type, description, updated_by)
             VALUES (?, ?, ?, ?, 'system_seed')
             ON DUPLICATE KEY UPDATE
                value_type = VALUES(value_type),
                description = VALUES(description)`,
            [settingKey, String(definition.defaultValue), definition.valueType, definition.description]
        );
    }
}

function normalizeRuntimeFeatureSettingValue(settingKey, rawValue) {
    const definition = RUNTIME_FEATURE_SETTING_DEFINITIONS[settingKey];
    if (!definition) {
        throw new Error(`Unsupported runtime feature setting: ${settingKey}`);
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

async function getRuntimeFeatureConfigFromDb() {
    const rows = await db.query(
        `SELECT setting_key, setting_value
         FROM runtime_feature_settings
         WHERE setting_key IN (?)`,
        [Object.keys(RUNTIME_FEATURE_SETTING_DEFINITIONS)]
    );

    const config = {};
    for (const [settingKey, definition] of Object.entries(RUNTIME_FEATURE_SETTING_DEFINITIONS)) {
        config[settingKey] = definition.defaultValue;
    }

    for (const row of rows) {
        const key = String(row.setting_key || '').trim();
        const definition = RUNTIME_FEATURE_SETTING_DEFINITIONS[key];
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

// One row per attempt to move money for a loan, under the exact reference sent to the bank.
// The bank can answer with an ambiguous error (ICICI 501 "do status check after sometime")
// after it has already paid; such attempts stay AMBIGUOUS until a status inquiry resolves them,
// and mark-disbursed refuses to start a new transfer for the loan while one is unresolved.
async function ensureBankTransferAttemptsTable() {
    await db.execute(`
        CREATE TABLE IF NOT EXISTS bank_transfer_attempts (
            id INT AUTO_INCREMENT PRIMARY KEY,
            loan_id VARCHAR(64) NOT NULL,
            provider VARCHAR(32) NULL,
            transfer_reference VARCHAR(120) NOT NULL,
            amount DECIMAL(12, 2) NULL,
            status VARCHAR(16) NOT NULL,
            provider_reference VARCHAR(64) NULL,
            provider_status_code VARCHAR(32) NULL,
            provider_message VARCHAR(255) NULL,
            error_message VARCHAR(255) NULL,
            http_status INT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            resolved_at DATETIME NULL,
            INDEX idx_bank_transfer_attempts_loan (loan_id, created_at),
            INDEX idx_bank_transfer_attempts_reference (transfer_reference)
        )
    `);
}

async function ensureOfferDecisionAuditLogsTable() {
    await db.execute(`
        CREATE TABLE IF NOT EXISTS offer_decision_audit_logs (
            id BIGINT PRIMARY KEY AUTO_INCREMENT,
            user_id INT NULL,
            mobile_number VARCHAR(20) NULL,
            pan_number VARCHAR(20) NULL,
            source_context VARCHAR(100) NOT NULL,
            engine_version VARCHAR(50) NULL,
            approved TINYINT(1) NOT NULL DEFAULT 0,
            offered_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
            decision_status VARCHAR(50) NULL,
            rule_code VARCHAR(100) NULL,
            reason VARCHAR(500) NULL,
            decision_basis_summary TEXT NULL,
            decision_explanation_title VARCHAR(255) NULL,
            decision_explanation_text TEXT NULL,
            decision_method VARCHAR(150) NULL,
            decision_signal_summary TEXT NULL,
            segment_code VARCHAR(100) NULL,
            product_code VARCHAR(150) NULL,
            credit_score INT NULL,
            salary_amount DECIMAL(12,2) NULL,
            salary_source VARCHAR(100) NULL,
            salary_detection_mode VARCHAR(150) NULL,
            underwriting_snapshot JSON NULL,
            decision_payload JSON NULL,
            shadow_decision_payload JSON NULL,
            metadata JSON NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_offer_decision_audit_mobile_created (mobile_number, created_at),
            INDEX idx_offer_decision_audit_user_created (user_id, created_at),
            INDEX idx_offer_decision_audit_context_created (source_context, created_at)
        )
    `);
}

async function ensureSpinWheelRedemptionsTable() {
    await db.execute(`
        CREATE TABLE IF NOT EXISTS spin_wheel_redemptions (
            id BIGINT PRIMARY KEY AUTO_INCREMENT,
            user_id INT NULL,
            mobile_number VARCHAR(20) NULL,
            pan_number VARCHAR(20) NULL,
            loan_id VARCHAR(32) NULL,
            discount_percent DECIMAL(5,2) NOT NULL,
            applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            UNIQUE KEY uniq_spin_wheel_redemptions_loan_id (loan_id),
            INDEX idx_spin_wheel_redemptions_mobile (mobile_number),
            INDEX idx_spin_wheel_redemptions_pan (pan_number)
        )
    `);
}

function safeJsonStringify(value) {
    if (value == null) return null;
    try {
        return JSON.stringify(value);
    } catch (_error) {
        return null;
    }
}

function formatAuditAmount(value) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? `Rs.${numeric.toLocaleString('en-IN')}` : 'unknown';
}

function buildOfferDecisionBasisSummary(payload = {}) {
    const sourceContext = String(payload.sourceContext || 'unknown').trim();
    const engineVersion = String(payload.engineVersion || 'unknown').trim();
    const ruleCode = String(payload.ruleCode || 'unknown').trim();
    const decisionStatus = String(payload.decisionStatus || (payload.approved ? 'APPROVED' : 'DECLINED')).trim();
    const reason = String(payload.reason || '').trim();
    const offeredAmount = formatAuditAmount(payload.offeredAmount);

    const score = Number(payload.creditScore);
    const salaryAmount = payload.salaryAmount == null ? null : Number(payload.salaryAmount);
    const salarySource = String(payload.salarySource || '').trim();
    const salaryDetectionMode = String(payload.salaryDetectionMode || '').trim();
    const segmentCode = String(payload.segmentCode || '').trim();
    const productCode = String(payload.productCode || '').trim();
    if (payload.salaryAmount != null) {
        const salaryVia = [salarySource || 'unknown', salaryDetectionMode || 'unknown'].filter(Boolean).join(' / ');
        const salaryText = `Salary checked at ${formatAuditAmount(salaryAmount)}${salaryVia ? ` (${salaryVia})` : ''}.`;
        return [
            `From ${sourceContext} on ${engineVersion}, the decision ended as ${decisionStatus} with offer ${offeredAmount} under rule ${ruleCode}.`,
            reason ? `Reason: ${reason}.` : '',
            Number.isFinite(score) ? `Credit score: ${score}.` : 'Credit score was unavailable or not usable.',
            salaryText,
            segmentCode || productCode ? `Segment/product: ${segmentCode || 'n/a'} / ${productCode || 'n/a'}.` : ''
        ].filter(Boolean).join(' ');
    }

    const metadata = payload.metadata && typeof payload.metadata === 'object' ? payload.metadata : null;
    const extraNotes = [];
    if (metadata?.fallbackFromEngine) {
        extraNotes.push(`fallback from ${metadata.fallbackFromEngine}`);
    }
    if (Array.isArray(metadata?.finncubeMissingFields) && metadata.finncubeMissingFields.length) {
        extraNotes.push(`missing fields: ${metadata.finncubeMissingFields.join(', ')}`);
    }
    if (metadata?.bureauStatus) {
        extraNotes.push(`bureau status ${metadata.bureauStatus}`);
    }

    return [
        `From ${sourceContext} on ${engineVersion}, the decision ended as ${decisionStatus} with offer ${offeredAmount} under rule ${ruleCode}.`,
        reason ? `Reason: ${reason}.` : '',
        Number.isFinite(score) ? `Credit score: ${score}.` : 'Credit score was unavailable or not usable.',
        'No verified salary amount was attached to this stored decision.',
        segmentCode || productCode ? `Segment/product: ${segmentCode || 'n/a'} / ${productCode || 'n/a'}.` : '',
        extraNotes.length ? `Notes: ${extraNotes.join('; ')}.` : ''
    ].filter(Boolean).join(' ');
}

function normalizeAuditComparableString(value) {
    return String(value ?? '').trim().toUpperCase();
}

function normalizeAuditComparableNumber(value) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? Number(numeric.toFixed(2)) : null;
}

function buildOfferDecisionIdentityWhere(payload = {}) {
    const clauses = [];
    const params = [];
    if (payload.userId) {
        clauses.push('user_id = ?');
        params.push(payload.userId);
    }
    const mobile = String(payload.mobileNumber || '').replace(/\D/g, '').slice(-10);
    if (mobile) {
        clauses.push('RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(mobile_number, \'\'), \'+\', \'\'), \'-\', \'\'), \' \', \'\'), \'.\', \'\'), 10) = ?');
        params.push(mobile);
    }
    const pan = normalizeAuditComparableString(payload.panNumber);
    if (pan) {
        clauses.push('UPPER(COALESCE(pan_number, \'\')) = ?');
        params.push(pan);
    }
    return { whereSql: clauses.length ? `(${clauses.join(' OR ')})` : '', params };
}

function isSameMaterialOfferDecision(latest = {}, payload = {}) {
    const offeredAmount = normalizeAuditComparableNumber(payload.offeredAmount || 0);
    const latestAmount = normalizeAuditComparableNumber(latest.offered_amount || 0);
    return (
        Number(latest.approved ? 1 : 0) === Number(payload.approved ? 1 : 0)
        && latestAmount === offeredAmount
        && normalizeAuditComparableString(latest.decision_status) === normalizeAuditComparableString(payload.decisionStatus)
        && normalizeAuditComparableString(latest.rule_code) === normalizeAuditComparableString(payload.ruleCode)
        && normalizeAuditComparableString(latest.segment_code) === normalizeAuditComparableString(payload.segmentCode)
        && normalizeAuditComparableString(latest.product_code) === normalizeAuditComparableString(payload.productCode)
        && normalizeAuditComparableNumber(latest.credit_score) === normalizeAuditComparableNumber(payload.creditScore)
        && normalizeAuditComparableNumber(latest.salary_amount) === normalizeAuditComparableNumber(payload.salaryAmount)
        && normalizeAuditComparableString(latest.salary_source) === normalizeAuditComparableString(payload.salarySource)
        && normalizeAuditComparableString(latest.salary_detection_mode) === normalizeAuditComparableString(payload.salaryDetectionMode)
        && normalizeAuditComparableString(latest.engine_version) === normalizeAuditComparableString(payload.engineVersion)
    );
}

async function findLatestMaterialOfferDecision(payload = {}) {
    const identity = buildOfferDecisionIdentityWhere(payload);
    if (!identity.whereSql) return null;
    const rows = await db.query(
        `SELECT id, approved, offered_amount, decision_status, rule_code, segment_code, product_code,
                credit_score, salary_amount, salary_source, salary_detection_mode, engine_version,
                source_context, created_at
         FROM offer_decision_audit_logs
         WHERE ${identity.whereSql}
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        identity.params
    );
    return rows[0] || null;
}

async function insertOfferDecisionAuditLog(payload = {}) {
    const offeredAmount = Number(payload.offeredAmount || 0);
    const creditScore = payload.creditScore == null ? null : Number(payload.creditScore);
    const salaryAmount = payload.salaryAmount == null ? null : Number(payload.salaryAmount);
    const materialPayload = {
        ...payload,
        offeredAmount,
        creditScore,
        salaryAmount
    };
    const latestMaterialDecision = await findLatestMaterialOfferDecision(materialPayload);
    if (latestMaterialDecision && isSameMaterialOfferDecision(latestMaterialDecision, materialPayload)) {
        return { inserted: false, skipped: true, duplicateOf: latestMaterialDecision.id };
    }
    const decisionBasisSummary = String(payload.decisionBasisSummary || '').trim() || buildOfferDecisionBasisSummary(payload);
    const explanation = buildDecisionExplanation({
        decision: payload.decisionPayload || {
            approved: payload.approved,
            amount: payload.offeredAmount,
            offeredAmount: payload.offeredAmount,
            decisionStatus: payload.decisionStatus,
            ruleCode: payload.ruleCode,
            segmentCode: payload.segmentCode,
            checks: {
                amountCalculation: payload.metadata?.amountCalculation || null
            }
        },
        underwritingSnapshot: payload.underwritingSnapshot || null,
        creditScore,
        salaryAmount,
        salarySource: payload.salarySource || null,
        salaryDetectionMode: payload.salaryDetectionMode || null
    });

    const result = await db.execute(
        `INSERT INTO offer_decision_audit_logs (
            user_id,
            mobile_number,
            pan_number,
            source_context,
            engine_version,
            approved,
            offered_amount,
            decision_status,
            rule_code,
            reason,
            decision_basis_summary,
            decision_explanation_title,
            decision_explanation_text,
            decision_method,
            decision_signal_summary,
            segment_code,
            product_code,
            credit_score,
            salary_amount,
            salary_source,
            salary_detection_mode,
            underwriting_snapshot,
            decision_payload,
            shadow_decision_payload,
            metadata
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            payload.userId || null,
            payload.mobileNumber || null,
            payload.panNumber || null,
            payload.sourceContext || 'unknown',
            payload.engineVersion || null,
            payload.approved ? 1 : 0,
            Number.isFinite(offeredAmount) ? offeredAmount : 0,
            payload.decisionStatus || null,
            payload.ruleCode || null,
            payload.reason || null,
            decisionBasisSummary,
            explanation.title,
            explanation.text,
            explanation.method,
            explanation.signalSummary,
            payload.segmentCode || null,
            payload.productCode || null,
            Number.isFinite(creditScore) ? creditScore : null,
            Number.isFinite(salaryAmount) ? salaryAmount : null,
            payload.salarySource || null,
            payload.salaryDetectionMode || null,
            safeJsonStringify(payload.underwritingSnapshot || null),
            safeJsonStringify(payload.decisionPayload || null),
            safeJsonStringify(payload.shadowDecisionPayload || null),
            safeJsonStringify(payload.metadata || null)
        ]
    );
    return { inserted: true, id: result?.insertId || null };
}

// Reads the most recent successfully-parsed manual salary slip upload for a user, shaped to
// match buildAaCompositeSignal's return value so it can stand in for aaSignals unchanged.
// manual_salary_verifications is created and written by kiosk-backend's admin upload endpoint
// (same livekiosk DB both services share) -- the try/catch covers environments where that
// migration hasn't run yet, treating a missing table the same as "no manual slip on file".
async function getManualSalarySlipSignal({ userId }) {
    if (!userId) return null;
    try {
        const rows = await db.query(
            `SELECT salary_amount, employer_name, pay_period, created_at
             FROM manual_salary_verifications
             WHERE user_id = ? AND extraction_status = 'SUCCESS' AND salary_amount IS NOT NULL
             ORDER BY created_at DESC, id DESC
             LIMIT 1`,
            [userId]
        );
        const row = rows?.[0];
        const amount = Number(row?.salary_amount);
        if (!row || !(amount > 0)) return null;
        return {
            monthlySalary: amount,
            totalSalary: amount,
            salarySource: 'MANUAL_SALARY_SLIP',
            salaryDetectionMode: 'MANUAL_UPLOAD_VERIFIED',
            salaryCreditCountLast3Months: null,
            salaryCreditCountLastWindowMonths: null,
            salaryWindowMonths: null,
            matchedMonthCount: null,
            inferredEmployerName: row.employer_name || null,
            latestSalaryAmount: amount,
            latestSalaryDate: row.pay_period || row.created_at || null,
            latestSalaryNarration: row.employer_name ? `Salary slip — ${row.employer_name}` : 'Manually uploaded salary slip',
            confidence: 'HIGH'
        };
    } catch (error) {
        console.error('Manual Salary Slip Signal Lookup Error:', error.message);
        return null;
    }
}

async function recomputeOfferDecisionFromAaWebhook(payload = {}) {
    const sourceContext = String(payload.sourceContext || 'aa_processed_data_webhook').trim() || 'aa_processed_data_webhook';
    const mobileFromCustomer = String(payload.customerId || '').includes('@')
        ? String(payload.customerId).split('@')[0].trim()
        : '';
    const mobileNumber = String(payload.mobileNumber || mobileFromCustomer || '').trim();
    const panNumber = String(payload.panNumber || '').trim().toUpperCase();

    if (!mobileNumber && !panNumber) {
        return { success: false, reason: 'missing_identifier' };
    }

    const userRows = await db.query(
        `SELECT id, mobile_number, pan_number, full_name, dob
         FROM users
         WHERE mobile_number = ? OR UPPER(COALESCE(pan_number, '')) = ?
         ORDER BY id DESC
         LIMIT 1`,
        [mobileNumber || '', panNumber || '']
    );
    const user = userRows[0] || null;
    const resolvedMobile = String(user?.mobile_number || mobileNumber || '').trim();
    const resolvedPan = String(user?.pan_number || panNumber || '').trim().toUpperCase();

    if (!resolvedMobile) {
        return { success: false, reason: 'user_not_found' };
    }

    const creditRows = await db.query(
        `SELECT inquiry_ref_no, bureau_status, credit_score, applicant_name, report_generated_at, parsed_summary, response_payload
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
        [user?.id || null, resolvedPan || '']
    );
    const latestCreditReport = creditRows[0] || null;
    const parsedCreditSummary = parseJsonObject(latestCreditReport?.parsed_summary) || {};
    const breInput = latestCreditReport
        ? {
            creditScore: latestCreditReport?.credit_score ?? parsedCreditSummary?.creditScore ?? null,
            ...parsedCreditSummary,
            bureauStatus: latestCreditReport?.bureau_status || parsedCreditSummary?.bureauStatus || null,
            inquiryRefNo: latestCreditReport?.inquiry_ref_no || parsedCreditSummary?.inquiryRefNo || null,
            applicantName: latestCreditReport?.applicant_name || parsedCreditSummary?.applicantName || null,
            reportGeneratedAt: latestCreditReport?.report_generated_at || null,
            dateOfBirth: user?.dob || null,
            // Raw tradelines (with month-by-month history) for the payday repayment signals.
            rawTradelines: extractRawTradelines(latestCreditReport?.response_payload),
            // Why the pull has no score. New pulls store it in the summary; older ones are read from the payload.
            notScoredCode: parsedCreditSummary?.notScoredCode || extractCrifScoreStatus(latestCreditReport?.response_payload).notScoredCode
        }
        : { dateOfBirth: user?.dob || null };

    const latestCamsProfile = await getLatestCamsSalaryProfile({
        mobileNumber: resolvedMobile,
        panNumber: resolvedPan,
        queryWebhookDb,
        parseJsonObject
    });

    // An admin-verified salary slip outranks anything inferred from bank credits -- a human
    // read the actual payslip, so it doesn't need corroborating the way an AA narration guess
    // does. Table lives in the shared livekiosk DB (kiosk-backend owns writes to it); the
    // try/catch below is only for environments where kiosk-backend hasn't created it yet.
    const manualSalarySignal = await getManualSalarySlipSignal({ userId: user?.id || null });

    const liveAaSignals = await getRecentCamsSalarySignal({
        mobileNumber: resolvedMobile,
        panNumber: resolvedPan,
        latestCamsProfile,
        queryWebhookDb,
        getLatestCamsSalaryProfile: async () => latestCamsProfile,
        parseJsonObject,
        hint: {
            ...(await getUserSalaryHint(resolvedMobile)),
            customerName: user?.full_name || null
        }
    });
    // A manual salary slip only carries salary-specific fields (no aaBounceCountLast1Month,
    // no averageEligibleAaCreditsLast6Months, etc.) -- replacing liveAaSignals wholesale with
    // it (the old `manualSalarySignal || liveAaSignals`) made those fields vanish, so rules
    // like PR_007A ("no bounce in 1 month") saw a missing field and returned a spurious
    // INSUFFICIENT_DATA instead of evaluating against the real (zero) bounce count. Merge
    // instead: the manual slip's salary fields win, live AA signals still supply the rest.
    // Same fix already applied once in supportRoutes.js for the equivalent replacement bug.
    const aaSignals = manualSalarySignal
        ? { ...(liveAaSignals || {}), ...manualSalarySignal }
        : liveAaSignals;
    const aaSalaryAmount = Number(aaSignals?.monthlySalary || aaSignals?.totalSalary || 0);
    // No salary is still an answer. This used to return here WITHOUT writing a decision, so a
    // decline recorded before the AA data landed ("No bank transactions were received", written
    // 2s before a 3,403-transaction batch arrived) stayed as the customer's current decision
    // forever. The no-salary decision is now recorded below, once the snapshot is built, so the
    // latest row always reflects the data that is actually on file.
    const salaryMissing = !(aaSalaryAmount > 0);

    const crifSignals = deriveCrifUnderwritingSignals(breInput);
    // The customer's own repayment history feeds the v3 exposure ladder and PRIOR_LOAN_DPD_30.
    // A lookup failure leaves those fields null, which the schema treats as "first loan".
    let loanHistorySignals = null;
    try {
        loanHistorySignals = await getCustomerLoanHistorySignals({ db, userId: user?.id || null, mobileNumber: resolvedMobile });
    } catch (error) {
        console.error('[BRE] loan history lookup failed:', error.message);
    }
    const underwritingSnapshot = buildFinncubeUnderwritingSnapshot({
        creditReport: breInput,
        extra: {
            ...crifSignals,
            ...(aaSignals || {}),
            ...(loanHistorySignals || {}),
            hasProvidedAaAccount: Boolean(latestCamsProfile)
        }
    });
    const breConfig = await getBreRuleConfigFromDb();
    const brePassRow = await findActiveBrePass({
        userId: user?.id || null,
        mobileNumber: resolvedMobile,
        panNumber: resolvedPan || null,
        sourceContext,
        engineVersion: ACTIVE_BRE_ENGINE_VERSION
    });
    const {
        underwritingSnapshot: effectiveUnderwritingSnapshot,
        appliedOverrides: brePassFeatureOverrides
    } = applyBrePassToUnderwritingSnapshot(underwritingSnapshot, brePassRow);

    if (salaryMissing) {
        // Same decision the customer app records when it loads with AA data but no salary
        // (supportRoutes.js): the salary-not-found reason, overlaid on what BRE v3 decides from the
        // bureau (small CRIF ticket, or HOLD_INCOME_PROOF) instead of a flat decline.
        const salaryRejectionReason = aaSignals?.salaryRejectionReason || null;
        const salaryRejectionMessage = buildSalaryRejectionMessage(salaryRejectionReason, aaSignals?.aaDataCoverage || null);
        const failure = {
            success: false,
            reason: 'aa_salary_not_ready',
            salaryRejectionReason,
            salaryRejectionMessage,
            aaDataCoverage: aaSignals?.aaDataCoverage || null,
            message: `Salary not detected${salaryRejectionReason ? ` (${salaryRejectionReason})` : ''}: ${salaryRejectionMessage || 'no verified salary credits in the linked account.'}`
        };
        try {
            const salaryNotFoundDecision = buildAaSalaryNotFoundDecision({ sourceContext, aaSignals });
            let rawDecision = salaryNotFoundDecision;
            let rawShadow = null;
            let engineVersionUsed = ACTIVE_BRE_ENGINE_VERSION;
            if (ACTIVE_BRE_ENGINE_VERSION === ENGINE_VERSIONS.FINNCUBE_V3) {
                const evaluated = evaluateEligibilityDecision({
                    creditReport: breInput,
                    legacyConfig: breConfig || undefined,
                    underwritingSnapshot: effectiveUnderwritingSnapshot,
                    fallbackToLegacyOnInsufficientData: false
                });
                rawShadow = evaluated.shadowDecision || null;
                engineVersionUsed = evaluated.activeEngineVersion || engineVersionUsed;
                const engineDecision = evaluated.decision || null;
                if (engineDecision?.approved) {
                    rawDecision = engineDecision;
                } else if (engineDecision) {
                    rawDecision = {
                        ...engineDecision,
                        salaryRejectionReason: salaryNotFoundDecision.salaryRejectionReason,
                        salaryRejectionMessage: salaryNotFoundDecision.salaryRejectionMessage,
                        aaNewestTransactionDate: salaryNotFoundDecision.aaNewestTransactionDate,
                        decisionExplanationTitle: salaryNotFoundDecision.decisionExplanationTitle,
                        decisionMethod: salaryNotFoundDecision.decisionMethod,
                        decisionSignalSummary: salaryNotFoundDecision.decisionSignalSummary,
                        reason: salaryNotFoundDecision.salaryRejectionMessage || engineDecision.reason,
                        displayReason: salaryNotFoundDecision.salaryRejectionMessage || engineDecision.displayReason || engineDecision.reason
                    };
                }
            }
            const noSalaryDecision = normalizeFinalOfferDecision(applyBrePassToDecision(rawDecision, brePassRow), {
                underwritingSnapshot: effectiveUnderwritingSnapshot,
                creditScore: latestCreditReport?.credit_score ?? null,
                salaryAmount: null,
                salarySource: null,
                salaryDetectionMode: null
            });
            await insertOfferDecisionAuditLog({
                userId: user?.id || null,
                mobileNumber: resolvedMobile,
                panNumber: resolvedPan || null,
                sourceContext,
                engineVersion: noSalaryDecision?.engineVersion || engineVersionUsed || null,
                approved: Boolean(noSalaryDecision?.approved),
                offeredAmount: Number(noSalaryDecision?.offeredAmount || noSalaryDecision?.amount || 0),
                decisionStatus: noSalaryDecision?.decisionStatus || null,
                ruleCode: noSalaryDecision?.ruleCode || null,
                reason: noSalaryDecision?.reason || null,
                segmentCode: noSalaryDecision?.segment || noSalaryDecision?.segmentCode || null,
                productCode: noSalaryDecision?.product || noSalaryDecision?.productCode || null,
                creditScore: latestCreditReport?.credit_score ?? null,
                salaryAmount: null,
                salarySource: null,
                salaryDetectionMode: null,
                underwritingSnapshot: effectiveUnderwritingSnapshot,
                decisionPayload: noSalaryDecision,
                shadowDecisionPayload: rawShadow,
                metadata: {
                    trigger: 'AA_PROCESSED_DATA_WEBHOOK_NO_SALARY',
                    customerId: payload.customerId || null,
                    consentId: payload.consentId || null,
                    batchId: payload.batchId || null,
                    salaryRejectionReason,
                    activeEngineVersion: engineVersionUsed || null
                }
            });
            return {
                ...failure,
                decisionRecorded: true,
                decisionStatus: noSalaryDecision?.decisionStatus || null,
                ruleCode: noSalaryDecision?.ruleCode || null
            };
        } catch (error) {
            console.error('[BRE] could not record no-salary decision:', error.message);
            return { ...failure, decisionRecorded: false };
        }
    }

    const { decision, shadowDecision, activeEngineVersion } = evaluateEligibilityDecision({
        creditReport: breInput,
        legacyConfig: breConfig || undefined,
        underwritingSnapshot: effectiveUnderwritingSnapshot,
        fallbackToLegacyOnInsufficientData: false
    });
    const offerDecision = normalizeFinalOfferDecision(applyBrePassToDecision(decision, brePassRow), {
        underwritingSnapshot: effectiveUnderwritingSnapshot,
        creditScore: latestCreditReport?.credit_score ?? null,
        salaryAmount: aaSignals?.monthlySalary ?? effectiveUnderwritingSnapshot?.monthlySalary ?? effectiveUnderwritingSnapshot?.totalSalary ?? null,
        salarySource: aaSignals?.salarySource || effectiveUnderwritingSnapshot?.salarySource || null,
        salaryDetectionMode: aaSignals?.salaryDetectionMode || effectiveUnderwritingSnapshot?.salaryDetectionMode || null
    });

    if (brePassRow) {
        await noteBrePassUsage(brePassRow);
    }

    await insertOfferDecisionAuditLog({
        userId: user?.id || null,
        mobileNumber: resolvedMobile,
        panNumber: resolvedPan || null,
        sourceContext,
        engineVersion: offerDecision?.engineVersion || activeEngineVersion || null,
        approved: Boolean(offerDecision?.approved),
        offeredAmount: Number(offerDecision?.offeredAmount || offerDecision?.amount || 0),
        decisionStatus: offerDecision?.decisionStatus || null,
        ruleCode: offerDecision?.ruleCode || null,
        reason: offerDecision?.reason || null,
        segmentCode: offerDecision?.segment || offerDecision?.segmentCode || null,
        productCode: offerDecision?.product || offerDecision?.productCode || null,
        creditScore: latestCreditReport?.credit_score ?? null,
        salaryAmount: aaSignals?.monthlySalary ?? effectiveUnderwritingSnapshot?.salaryAmount ?? null,
        salarySource: aaSignals?.salarySource || effectiveUnderwritingSnapshot?.salarySource || null,
        salaryDetectionMode: aaSignals?.salaryDetectionMode || null,
        underwritingSnapshot: effectiveUnderwritingSnapshot,
        decisionPayload: offerDecision,
        shadowDecisionPayload: shadowDecision || null,
        metadata: {
            trigger: 'AA_PROCESSED_DATA_WEBHOOK',
            customerId: payload.customerId || null,
            consentId: payload.consentId || null,
            batchId: payload.batchId || null,
            activeEngineVersion: activeEngineVersion || null,
            brePassApplied: Boolean(brePassRow),
            brePassId: brePassRow?.id || null,
            brePassMode: brePassRow?.pass_mode || null,
            brePassFeatureOverridesApplied: Object.keys(brePassFeatureOverrides || {}).length > 0,
            brePassFeatureOverrideFields: Object.keys(brePassFeatureOverrides || {})
        }
    });

    return {
        success: true,
        mobileNumber: resolvedMobile,
        panNumber: resolvedPan || null,
        decisionStatus: offerDecision?.decisionStatus || null,
        ruleCode: offerDecision?.ruleCode || null,
        approved: Boolean(offerDecision?.approved),
        offeredAmount: Number(offerDecision?.offeredAmount || offerDecision?.amount || 0)
    };
}

// Read-only admin view of salary detection for one customer. It runs the same engine with the
// same inputs the BRE uses (declared employer and band, account holder's name, AA fetch date as
// the reference date) over the same batch, and adds what a reviewer needs on top: every candidate
// payer, the per-credit verdicts and the full statement. Nothing here writes to the database.
async function buildAdminSalaryAnalysis({ mobileNumber, panNumber, batchId = null, includeTransactions = true } = {}) {
    const mobile = String(mobileNumber || '').trim();
    const pan = String(panNumber || '').trim().toUpperCase();
    if (!mobile && !pan) {
        return { success: false, reason: 'missing_identifier', message: 'mobileNumber or panNumber is required' };
    }

    const userRows = await db.query(
        `SELECT id, mobile_number, pan_number, full_name
         FROM users
         WHERE (? <> '' AND mobile_number = ?) OR (? <> '' AND UPPER(COALESCE(pan_number, '')) = ?)
         ORDER BY id DESC
         LIMIT 1`,
        [mobile, mobile, pan, pan]
    );
    const user = userRows[0] || null;
    const resolvedMobile = String(user?.mobile_number || mobile || '').trim();
    const resolvedPan = String(user?.pan_number || pan || '').trim().toUpperCase();
    const customer = {
        userId: user?.id || null,
        mobileNumber: resolvedMobile || null,
        panNumber: resolvedPan || null,
        fullName: user?.full_name || null
    };
    const rawHint = await getUserSalaryHint(resolvedMobile);
    const hint = {
        companyName: rawHint?.hintCompanyName || null,
        salaryBracket: rawHint?.hintSalaryBracket?.label || null,
        salaryBracketRange: rawHint?.hintSalaryBracket || null
    };
    const manualSalary = await getManualSalarySlipSignal({ userId: user?.id || null });
    const policy = {
        minPayEvents: 2,
        minPayEventsForIndividualPayer: 3,
        recencyDays: SALARY_RECENCY_DAYS,
        minCreditAmount: MIN_SALARY_CREDIT_AMOUNT,
        lookbackMonths: MAX_SALARY_LOOKBACK_MONTHS,
        upiNeverSalary: true
    };

    const batchRows = await queryWebhookDb(
        `SELECT id, created_at, customer_id, pan, fip_name, purpose, source, total_accounts, total_transactions, consent_id
         FROM cams_processed_data_batches
         WHERE (? <> '' AND (customer_id LIKE CONCAT(?, '@%') OR customer_id = ?))
            OR (? <> '' AND UPPER(COALESCE(pan, '')) = ?)
         ORDER BY created_at DESC, id DESC
         LIMIT 12`,
        [resolvedMobile, resolvedMobile, resolvedMobile, resolvedPan, resolvedPan]
    );
    const batchIds = batchRows.map((row) => Number(row.id)).filter(Boolean);
    const accountRows = batchIds.length
        ? await queryWebhookDb(
            `SELECT id, batch_id, entity_index, acc_type, account_number_masked, bank_name, current_balance, end_date
             FROM cams_processed_accounts
             WHERE batch_id IN (${batchIds.map(() => '?').join(',')})
             ORDER BY batch_id DESC, entity_index ASC`,
            batchIds
        )
        : [];
    const batches = batchRows.map((row) => ({
        id: Number(row.id),
        createdAt: row.created_at,
        customerId: row.customer_id || null,
        pan: row.pan || null,
        purpose: row.purpose || null,
        source: row.source || null,
        fipName: row.fip_name || null,
        consentId: row.consent_id || null,
        totalTransactions: Number(row.total_transactions || 0),
        accounts: accountRows
            .filter((account) => Number(account.batch_id) === Number(row.id))
            .map((account) => ({
                id: Number(account.id),
                accType: account.acc_type || null,
                accountNumberMasked: account.account_number_masked || null,
                bankName: account.bank_name || null,
                currentBalance: account.current_balance != null ? Number(account.current_balance) : null,
                endDate: account.end_date || null
            }))
    }));

    const base = { success: true, customer, hint, manualSalary, policy, batches };
    if (!batches.length) {
        return {
            ...base,
            batch: null,
            salary: null,
            breWillUse: manualSalary ? { source: 'MANUAL_SALARY_SLIP', monthlySalary: manualSalary.monthlySalary, salaryDetectionMode: manualSalary.salaryDetectionMode } : null,
            rejectionReason: 'NO_TRANSACTIONS',
            rejectionMessage: buildSalaryRejectionMessage('NO_TRANSACTIONS'),
            dataCoverage: null,
            candidates: [],
            otherRecurringIncome: [],
            staleSalary: null,
            exclusionCounts: {},
            transactions: [],
            transactionCount: 0
        };
    }

    // The BRE reads the batch behind the latest salary profile; analyse the same one unless the
    // reviewer asked for a specific batch.
    const profileRows = await queryWebhookDb(
        `SELECT batch_id
         FROM cams_salary_profiles
         WHERE (? <> '' AND mobile_number = ?) OR (? <> '' AND pan_number = ?)
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        [resolvedMobile, resolvedMobile, resolvedPan, resolvedPan]
    ).catch(() => []);
    const profileBatchId = Number(profileRows?.[0]?.batch_id) || null;
    const requestedBatchId = Number(batchId) || null;
    const targetBatch = batches.find((row) => row.id === requestedBatchId)
        || batches.find((row) => row.id === profileBatchId)
        || batches[0];

    const txnRows = await queryWebhookDb(
        `SELECT t.id, t.account_id, t.txn_id, t.reference_id, t.transaction_timestamp, t.txn_type, t.amount, t.classification,
                t.counter_party, t.narration, t.purpose, t.txn_mode, t.instrument, t.current_balance, t.category_name
         FROM cams_processed_transactions t
         INNER JOIN cams_processed_accounts a ON a.id = t.account_id
         WHERE a.batch_id = ?
         ORDER BY t.transaction_timestamp DESC, t.id DESC`,
        [targetBatch.id]
    );
    const transactions = txnRows.map((row) => ({
        id: row.id,
        accountId: row.account_id,
        txnId: row.txn_id || null,
        referenceId: row.reference_id || null,
        transactionTimestamp: row.transaction_timestamp,
        txnType: row.txn_type || null,
        amount: row.amount != null ? Number(row.amount) : null,
        classification: row.classification || null,
        counterParty: row.counter_party || null,
        narration: row.narration || null,
        purpose: row.purpose || null,
        txnMode: row.txn_mode || null,
        instrument: row.instrument || null,
        currentBalance: row.current_balance != null ? Number(row.current_balance) : null,
        categoryName: row.category_name || null
    }));

    const detailed = analyzeAaSalaryDetailed(transactions, {
        hintCompanyName: hint.companyName,
        hintSalaryBracket: hint.salaryBracketRange,
        customerName: user?.full_name || null,
        referenceDate: targetBatch.createdAt,
        includeTransactionVerdicts: true
    });
    const verdictByIndex = new Map((detailed.transactionVerdicts || []).map((verdict) => [verdict.index, verdict]));
    const annotated = transactions.map((txn, index) => {
        const verdict = verdictByIndex.get(index) || null;
        return {
            ...txn,
            salaryVerdict: verdict
                ? {
                    status: verdict.status,
                    exclusion: verdict.exclusion || null,
                    payer: verdict.payer || null,
                    evidenceLevel: verdict.evidenceLevel || null,
                    candidateStatus: verdict.candidateStatus || null
                }
                : null
        };
    });
    const breWillUse = manualSalary
        ? { source: 'MANUAL_SALARY_SLIP', monthlySalary: manualSalary.monthlySalary, salaryDetectionMode: manualSalary.salaryDetectionMode }
        : (detailed.salary
            ? { source: 'ACCOUNT_AGGREGATOR', monthlySalary: detailed.salary.monthlySalary, salaryDetectionMode: detailed.salary.salaryDetectionMode }
            : null);

    return {
        ...base,
        batch: targetBatch,
        salary: detailed.salary,
        breWillUse,
        rejectionReason: detailed.rejectionReason,
        rejectionMessage: detailed.rejectionReason ? buildSalaryRejectionMessage(detailed.rejectionReason, detailed.dataCoverage) : null,
        dataCoverage: detailed.dataCoverage,
        candidates: detailed.candidates,
        otherRecurringIncome: detailed.otherRecurringIncome,
        staleSalary: detailed.staleSalary,
        exclusionCounts: detailed.exclusionCounts,
        transactions: includeTransactions ? annotated : [],
        transactionCount: transactions.length
    };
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
        CREATE TABLE IF NOT EXISTS admins (
            id INT AUTO_INCREMENT PRIMARY KEY,
            username VARCHAR(50) UNIQUE NOT NULL,
            password_hash VARCHAR(255) NOT NULL,
            mobile_number VARCHAR(15) UNIQUE NOT NULL,
            role ENUM('SUPER_ADMIN', 'SUPPORT_ADMIN', 'VIEW_ONLY') DEFAULT 'VIEW_ONLY',
            permissions JSON NULL,
            is_active BOOLEAN DEFAULT TRUE,
            expires_at DATETIME NULL,
            session_version INT NOT NULL DEFAULT 1,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);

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
    await ensureIndexOnCurrentDatabase('admin_audit_logs', 'idx_admin_audit_created_at', '`created_at`');
    await ensureIndexOnCurrentDatabase('admin_audit_logs', 'idx_admin_audit_action', '`action`');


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
    await safeMigrationExecute('ALTER TABLE otps ADD COLUMN usage_count INT NOT NULL DEFAULT 0');
}

async function ensureKioskHeartbeatColumns() {
    await ensureTableColumn('kiosks', 'last_seen_at', 'DATETIME NULL');
    await ensureTableColumn('kiosks', 'last_heartbeat_at', 'DATETIME NULL');
    await ensureTableColumn('kiosks', 'last_heartbeat_ip', 'VARCHAR(64) NULL');
    await ensureTableColumn('kiosks', 'last_client_mobile', 'VARCHAR(20) NULL');
    await ensureTableColumn('kiosks', 'last_client_name', 'VARCHAR(200) NULL');
    await ensureTableColumn('kiosks', 'last_client_login_at', 'DATETIME NULL');
    await ensureTableColumn('loan_journeys', 'initiated_at_kiosk_id', 'INT NULL');
    await ensureTableColumn('kiosks', 'device_version', 'VARCHAR(50) NULL');
    // Location provenance — without these a 5m GPS fix and a stale/manual entry are indistinguishable
    // once written to `coordinates`. Same columns kiosk-backend's admin app already added to this
    // shared table; ensured here too so this app's own migration run creates them if it starts first.
    await ensureTableColumn('kiosks', 'location_accuracy_m', 'INT NULL');
    await ensureTableColumn('kiosks', 'location_source', 'VARCHAR(20) NULL');
    await ensureTableColumn('kiosks', 'location_captured_at', 'DATETIME NULL');
    // Per-heartbeat GPS fix (optional — the client omits these if geolocation isn't available).
    // Discrete columns rather than inside `payload` JSON so the rolling-window location query can
    // filter/sort on them directly instead of scanning+JSON_EXTRACTing every row.
    await ensureTableColumn('kiosk_heartbeats', 'gps_lat', 'DOUBLE NULL');
    await ensureTableColumn('kiosk_heartbeats', 'gps_lng', 'DOUBLE NULL');
    await ensureTableColumn('kiosk_heartbeats', 'gps_accuracy_m', 'INT NULL');
}

const KIOSK_MAX_LOCATION_ACCURACY_M = 150;
const KIOSK_COORDINATE_PRECISION = 6;
// How many recent GPS-bearing heartbeats feed the rolling location estimate. Bounds memory/query
// cost and lets a genuine relocation take effect once enough fresh readings replace the old ones,
// instead of the average being permanently anchored to wherever the kiosk used to sit.
const KIOSK_LOCATION_ROLLING_WINDOW = 20;
// A fix farther than this from the group median is a GPS glitch (reflection, cold-start jump),
// not real drift — genuine movement shows up as *all* recent fixes clustering at the new spot.
const KIOSK_LOCATION_OUTLIER_DISTANCE_M = 2000;

const kioskLocationMedian = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

const kioskLocationHaversineMeters = (lat1, lng1, lat2, lng2) => {
    const R = 6371000;
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
};

// Resolves one confident kiosk location out of several independent GPS fixes collected over recent
// heartbeats. A naive "just use the latest ping" breaks two ways: a single bad/reflected fix can
// jump the kiosk hundreds of km away, and a coarse (low-accuracy) fix would count just as much as a
// tight one. This fixes both:
//   1. Take the median lat/lng across all candidate fixes — medians resist a handful of outliers.
//   2. Drop any fix farther than KIOSK_LOCATION_OUTLIER_DISTANCE_M from that median.
//   3. Combine what's left with inverse-variance weighting (weight = 1 / accuracy^2) — the
//      statistically optimal way to combine independent Gaussian-error measurements, so a 5m fix
//      counts far more than a 100m fix instead of equally.
function resolveKioskLocationFromReadings(readings) {
    const valid = (readings || [])
        .map((r) => ({
            lat: Number(r.lat),
            lng: Number(r.lng),
            accuracyM: Number(r.accuracyM)
        }))
        .filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lng)
            && Number.isFinite(r.accuracyM) && r.accuracyM > 0
            && r.accuracyM <= KIOSK_MAX_LOCATION_ACCURACY_M);

    if (!valid.length) return null;

    const medianLat = kioskLocationMedian(valid.map((r) => r.lat));
    const medianLng = kioskLocationMedian(valid.map((r) => r.lng));
    const inliers = valid.filter((r) => kioskLocationHaversineMeters(r.lat, r.lng, medianLat, medianLng) <= KIOSK_LOCATION_OUTLIER_DISTANCE_M);
    // With very few readings (e.g. exactly 2 that disagree), the median sits *between* them, so
    // both can end up "far" from it and inliers comes back empty — falling back to the full valid
    // set here would readmit the very outlier this filter exists to catch. Safer to report no
    // resolvable location this round (caller keeps the kiosk's last known-good location) than to
    // average in two contradictory fixes with no way to tell which one is right. Once a third
    // reading agrees with either side, the median naturally shifts onto the majority cluster and
    // this resolves normally again.
    if (!inliers.length) return null;
    const pool = inliers;

    let sumWeight = 0;
    let sumLat = 0;
    let sumLng = 0;
    for (const r of pool) {
        const weight = 1 / (r.accuracyM * r.accuracyM);
        sumWeight += weight;
        sumLat += r.lat * weight;
        sumLng += r.lng * weight;
    }

    return {
        latitude: sumLat / sumWeight,
        longitude: sumLng / sumWeight,
        accuracyM: Math.max(1, Math.round(Math.sqrt(1 / sumWeight))),
        sampleCount: pool.length
    };
}

// Reverse-geocodes via the free OSM Nominatim API — same provider kioskPing.js already used, but
// that helper only ever read city/area out of the response and dropped `address.state` entirely,
// which is why every kiosk's `state` column has been NULL. Fixed here to read state too.
async function reverseGeocodeKioskLocation(lat, lng) {
    try {
        const res = await fetch(
            `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=json`,
            { headers: { 'Accept-Language': 'en' } }
        );
        const geo = await res.json();
        const addr = geo?.address || {};
        return {
            city: addr.city || addr.town || addr.village || addr.county || '',
            state: addr.state || '',
            area: addr.suburb || addr.neighbourhood || addr.road || ''
        };
    } catch (_error) {
        return { city: '', state: '', area: '' };
    }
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

async function verifyPanWithSignzyPanFetchV3(pan, mobile) {
    if (!SIGNZY_PAN_EXTENSIVE_URL || !SIGNZY_PAN_EXTENSIVE_AUTH_TOKEN) {
        throw new Error('Signzy PAN Extensive is not configured');
    }

    const clientRefNum = `${mobile || 'client'}-${Date.now()}`;
    const response = await fetch(SIGNZY_PAN_EXTENSIVE_URL, {
        method: 'POST',
        headers: {
            Authorization: SIGNZY_PAN_EXTENSIVE_AUTH_TOKEN,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            panNumber: pan,
            getStatusInfo: SIGNZY_PAN_EXTENSIVE_GET_STATUS_INFO
        })
    });

    const rawText = await response.text();
    let responseJson = {};
    try {
        responseJson = rawText ? JSON.parse(rawText) : {};
    } catch (_error) {
        responseJson = { raw: rawText };
    }

    if (!response.ok) {
        const message = extractProviderErrorMessage(responseJson, `Signzy PAN Extensive failed with status ${response.status}`);
        const err = new Error(message);
        err.statusCode = response.status;
        err.payload = responseJson;
        throw err;
    }

    const result = responseJson?.result && typeof responseJson.result === 'object'
        ? responseJson.result
        : responseJson && typeof responseJson === 'object'
            ? responseJson
            : {};
    const normalizedResult = {
        pan: normalizePan(result.number || result.pan || pan),
        name: String(result.name || result.fullName || '').trim() || null,
        fullname: String(result.name || result.fullName || '').trim() || null,
        first_name: String(result.firstName || result.first_name || '').trim() || null,
        middle_name: String(result.middleName || result.middle_name || '').trim() || null,
        last_name: String(result.lastName || result.last_name || '').trim() || null,
        title: String(result.title || '').trim() || null,
        pan_type: String(result.typeOfHolder || result.panType || result.category || '').trim() || null,
        is_individual: typeof result.isIndividual === 'boolean' ? result.isIndividual : null,
        is_valid: typeof result.isValid === 'boolean' ? result.isValid : null,
        pan_status: String(result.panStatus || '').trim() || null,
        pan_status_code: String(result.panStatusCode || '').trim() || null,
        aadhaar_linked: typeof result.aadhaarLinked === 'boolean'
            ? result.aadhaarLinked
            : result.aadhaarSeedingStatusCode === 'Y'
            ? true
            : result.aadhaarSeedingStatusCode === 'R'
                ? false
                : null,
        aadhaar_seeding_status: String(result.aadhaarSeedingStatus || '').trim() || null,
        aadhaar_seeding_status_code: String(result.aadhaarSeedingStatusCode || '').trim() || null,
        masked_aadhaar_number: String(result.maskedAadhaarNumber || '').trim() || null,
        individual_tax_compliance_status: String(result.individualTaxComplianceStatus || '').trim() || null,
        last_updated_on: String(result.lastUpdatedOn || '').trim() || null,
        update_timestamp: result.updatetTimestamp ?? null,
        gender: String(result.gender || '').trim() || null,
        dob: String(result.dateOfBirth || result.dob || '').trim() || null,
        mobile: normalizeMobileForComparison(mobile) || null,
        email: String(result.emailId || result.email || '').trim() || null,
        address_json: result.address || result.address_json || {},
        address: result.address || result.address_json || {},
        rawResult: result
    };

    const responseJsonWithResult = {
        ...(responseJson && typeof responseJson === 'object' ? responseJson : {}),
        result: normalizedResult
    };

    return {
        isValid: Boolean(result.isValid),
        responseJson: responseJsonWithResult,
        normalizedResult,
        clientRefNum
    };
}

async function getSavedPanVerification(pan, userId = null, mobile = null) {
    if (!pan) return null;

    const cacheHours = Number.isFinite(DIGITAP_PAN_CACHE_HOURS) ? DIGITAP_PAN_CACHE_HOURS : 15 * 24;
    const cutoff = new Date(Date.now() - (cacheHours * 60 * 60 * 1000));

    const rows = await db.query(
        `SELECT *
         FROM pan_details
         WHERE pan = ?
           AND api_result_code = 101
           AND (
               (? IS NOT NULL AND user_id = ?)
               OR (? IS NOT NULL AND mobile_number = ?)
               OR (? IS NULL AND ? IS NULL)
           )
           AND verified_at >= ?
         ORDER BY verified_at DESC, id DESC
         LIMIT 1`,
        [pan, userId, userId, mobile, mobile, userId, mobile, cutoff]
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

async function savePanVerificationToDb({
    userId = null,
    mobile = null,
    panNumber,
    panVerification,
    sourceMobile = null
}) {
    const normalizedPan = normalizePan(panNumber || panVerification?.responseJson?.result?.pan || '')
    if (!normalizedPan || !panVerification?.responseJson) return null

    const result = panVerification.responseJson?.result || {}
    const addressJson = result.address_json || result.address || {}
    const apiResultCodeRaw = panVerification.responseJson?.result_code
        ?? panVerification.responseJson?.http_response_code
        ?? null
    const apiResultCode = apiResultCodeRaw === null || typeof apiResultCodeRaw === 'undefined' || apiResultCodeRaw === ''
        ? null
        : Number(apiResultCodeRaw)
    const requestId = panVerification.responseJson?.request_id || null
    const clientRefNum = panVerification.responseJson?.client_ref_num || panVerification.clientRefNum || null
    const normalizedMobile = normalizeMobileForComparison(mobile || sourceMobile || result.mobile || result.mobileNumber || '')
    const existingRows = await db.query(
        `SELECT id
         FROM pan_details
         WHERE (? IS NOT NULL AND user_id = ?)
            OR pan = ?
         ORDER BY verified_at DESC, id DESC
         LIMIT 1`,
        [Number.isFinite(userId) ? userId : null, Number.isFinite(userId) ? userId : null, normalizedPan]
    )
    const existingRow = existingRows[0] || null

    const values = [
        Number.isFinite(userId) ? userId : null,
        normalizedMobile || String(mobile || sourceMobile || '').trim(),
        normalizedPan,
        result.pan_type || result.typeOfHolder || result.panType || null,
        result.fullname || result.name || null,
        result.first_name || result.firstName || null,
        result.middle_name || result.middleName || null,
        result.last_name || result.lastName || null,
        result.gender || null,
        result.aadhaar_number || result.maskedAadhaarNumber || null,
        typeof result.aadhaar_linked === 'boolean' ? result.aadhaar_linked : result.aadhaarLinked === true ? true : result.aadhaarLinked === false ? false : null,
        result.dob || result.dateOfBirth || null,
        result.mobile || result.mobileNumber || null,
        result.email || result.emailId || null,
        JSON.stringify(addressJson || {}),
        Number.isFinite(apiResultCode) ? apiResultCode : null,
        requestId,
        clientRefNum,
        JSON.stringify(panVerification.responseJson)
    ]

    if (existingRow?.id) {
        await db.execute(
            `UPDATE pan_details
             SET user_id = ?,
                 mobile_number = ?,
                 pan = ?,
                 pan_type = ?,
                 fullname = ?,
                 first_name = ?,
                 middle_name = ?,
                 last_name = ?,
                 gender = ?,
                 aadhaar_number = ?,
                 aadhaar_linked = ?,
                 dob = ?,
                 mobile = ?,
                 email = ?,
                 address_json = ?,
                 api_result_code = ?,
                 request_id = ?,
                 client_ref_num = ?,
                 response_payload = ?,
                 verified_at = NOW()
             WHERE id = ?`,
            [...values, existingRow.id]
        )
    } else {
        await db.execute(
            `INSERT INTO pan_details
             (user_id, mobile_number, pan, pan_type, fullname, first_name, middle_name, last_name, gender, aadhaar_number, aadhaar_linked, dob, mobile, email, address_json, api_result_code, request_id, client_ref_num, response_payload, verified_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
            values
        )
    }

    return {
        pan: normalizedPan,
        userId: Number.isFinite(userId) ? userId : null,
        mobile_number: normalizedMobile || String(mobile || sourceMobile || '').trim(),
        responseJson: panVerification.responseJson
    }
}

function normalizeMobileForComparison(value) {
    const digits = String(value || '').replace(/\D/g, '');
    if (!digits) return '';
    return digits.length > 10 ? digits.slice(-10) : digits;
}

const PAN_MOBILE_MISMATCH_MESSAGE = 'This mobile number is not associated with the given PAN number.';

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
                    ...(dobDt ? {
                        DOB: {
                            'DOB-DT': dobDt
                        }
                    } : {}),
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
ensureBackendConsoleLogsTable().catch((err) => {
    backendConsoleLogsTableReady = false;
    console.error('Backend Console Logs Table Init Error:', err.message);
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
ensureUserReferenceHintsTable().catch((err) => {
    console.error('User Reference Hints Table Init Error:', err.message);
});

ensureNocDocumentsTable().catch((err) => {
    console.error('Failed to ensure noc_documents table:', err.message);
});

ensureSanctionLetterDocumentsTable().catch((err) => {
    console.error('Sanction Letter Documents Table Init Error:', err.message);
});
ensureSanctionLetterLinksTable()
    .then(() => backfillSanctionLetterHtmlTable())
    .then(() => backfillSanctionLetterLinksTable())
    .catch((err) => {
        console.error('Sanction Letter Links Table Init Error:', err.message);
    });
ensureLoanApplicationProgressTable().catch((err) => {
    console.error('Loan Application Progress Table Init Error:', err.message);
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
ensureAccountAggregatorTable().catch((err) => {
    console.error('Account Aggregator Table Init Error:', err.message);
});
ensurePayuWebhookEventsTable().catch((err) => {
    console.error('PayU Webhook Events Table Init Error:', err.message);
});
schedulePayuWebhookEventPurge();
ensureCamsWebhookEventsTable().catch((err) => {
    console.error('CAMS Webhook Events Table Init Error:', err.message);
});
ensureCamsProcessedDataTables().catch((err) => {
    console.error('CAMS Processed Data Tables Init Error:', err.message);
});
ensurePaymentTransactionsTable().catch((err) => {
    console.error('Payment Transactions Table Init Error:', err.message);
});
const loanLedgerEntriesInit = ensureLoanLedgerEntriesTable();
loanLedgerEntriesInit
    .then(() => backfillLoanLedgerEntriesTable())
    .catch((err) => {
        console.error('Loan Ledger Entries Table Init Error:', err.message);
        console.error('Loan Ledger Entries Backfill Error:', err.message);
    });
ensureBrePassTable().catch((err) => {
    console.error('BRE Pass Table Init Error:', err.message);
});
ensureBreRuleSettingsTable().catch((err) => {
    console.error('BRE Rule Settings Table Init Error:', err.message);
});
ensureRuntimeFeatureSettingsTable().catch((err) => {
    console.error('Runtime Feature Settings Table Init Error:', err.message);
});
ensureOfferDecisionAuditLogsTable().catch((err) => {
    console.error('Offer Decision Audit Logs Table Init Error:', err.message);
});
ensureBankTransferAttemptsTable().catch((err) => {
    console.error('Bank Transfer Attempts Table Init Error:', err.message);
});
ensureSpinWheelRedemptionsTable().catch((err) => {
    console.error('Spin Wheel Redemptions Table Init Error:', err.message);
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
ensurePanBlacklistTable(db).catch((err) => {
    console.error('PAN Blacklist Table Init Error:', err.message);
});

setInterval(() => {
    processSanctionEmailRetryJobs().catch((error) => {
        console.error('[SANCTION_EMAIL_RETRY] Unhandled interval error', error.message);
    });
}, SANCTION_EMAIL_RETRY_POLL_MS);
processSanctionEmailRetryJobs().catch((error) => {
    console.error('[SANCTION_EMAIL_RETRY] Initial run error', error.message);
});
if (HUBBLE_VOUCHER_ENABLED) {
    setInterval(() => {
        processVoucherOrderPollingJobs().catch((error) => {
            console.error('[HUBBLE_VOUCHER] Unhandled polling interval error', error.message);
        });
    }, HUBBLE_ORDER_STATUS_POLL_MS);
    processVoucherOrderPollingJobs().catch((error) => {
        console.error('[HUBBLE_VOUCHER] Initial polling error', error.message);
    });
}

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

const USER_AUTH_PROTECTED_API_PATHS = new Set([
    '/api/loan-progress',
    '/api/loan-progress/save',
    '/api/loan-progress/clear',
    '/api/aa-status',
    '/api/repayments',
    '/api/create-payment',
    '/api/verify-bank-account',
    '/api/penny-drop',
    '/api/digilocker/eaadhaar',
    '/api/digilocker/status',
    '/api/digilocker/create-url',
    '/api/moneyone/check-profile',
    '/api/moneyone/consent',
    '/api/moneyone/fi-request',
    '/api/moneyone/fi-request-status',
    '/api/moneyone/fi-data',
    '/api/moneyone/session-status',
    '/api/loan-journey/initiate',
    '/api/loan-journey/send-sanction-email',
    '/api/loan-journey/send-voucher',
    '/api/loan-journey/mark-disbursed',
    '/api/loan-journey/borrower-signature',
    '/api/admin/recompute-offer-decision',
    '/api/admin/salary-analysis',
    '/api/salary-slip/status',
    '/api/salary-slip/upload',
    '/api/face-match/selfie-vs-aadhaar'
]);

const resolveRequestMobileCandidate = (req) => String(
    req.body?.mobile
    || req.body?.mobileNumber
    || req.query?.mobile
    || req.query?.mobileNumber
    || ''
).trim();

app.use((req, res, next) => {
    if (!req.path.startsWith('/api/')) return next();
    if (!USER_AUTH_PROTECTED_API_PATHS.has(req.path)) return next();

    const accessToken = userAccessTokenService.extractBearerToken(req.headers.authorization);
    if (!accessToken) {
        return res.status(401).json({ success: false, message: 'Missing bearer token' });
    }

    const verification = userAccessTokenService.verifyToken(accessToken);
    if (!verification.valid) {
        return res.status(401).json({
            success: false,
            message: verification.message || 'Invalid bearer token',
            code: verification.code || 'TOKEN_INVALID'
        });
    }

    const tokenMobile = String(verification?.payload?.mobile || '').trim();
    const requestMobile = resolveRequestMobileCandidate(req);
    if (requestMobile && tokenMobile && requestMobile !== tokenMobile) {
        return res.status(403).json({
            success: false,
            message: 'Access token mobile does not match request mobile',
            code: 'TOKEN_MOBILE_MISMATCH'
        });
    }

    req.userAccessToken = verification.payload;
    return next();
});

// Kiosk setup remains disabled in this client app build.
app.use('/api/kiosk/setup', (_req, res) => {
    res.status(410).json({ success: false, message: 'Kiosk setup API is disabled in this client app' });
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


const smsService = createSmsService({
    env: process.env,
    sendHttpRequest,
    execFile,
    maskMobile,
    maskEmail
});
const {
    buildSmsProviderConfig,
    getOtpSmsConfig,
    isSmsSuccess,
    dispatchSms,
    logOtpEvent
} = smsService;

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

const esignService = createEsignService({
    db,
    fs,
    sendHttpRequest,
    parseInteger,
    getClientIp,
    config: {
        SIGNZY_DOC_SIGNER_AUTH_TOKEN,
        SIGNZY_DOC_SIGNER_LOGO_URL,
        SIGNZY_DOC_SIGNER_SIGNER_NAME,
        SIGNZY_DOC_SIGNER_SIGNER_DESIGNATION,
        SIGNZY_DOC_SIGNER_PAGE_NO,
        SIGNZY_DOC_SIGNER_SIGNATURE_POSITION,
        SIGNZY_DOC_SIGNER_HEIGHT,
        SIGNZY_DOC_SIGNER_WIDTH,
        SIGNZY_DOC_SIGNER_X,
        SIGNZY_DOC_SIGNER_Y,
        SIGNZY_DOC_SIGNER_SIGNATURE_OPTION,
        SIGNZY_DOC_SIGNER_FILE_TTL,
        SIGNZY_DOC_SIGNER_REASON,
        SIGNZY_DOC_SIGNER_LOCATION,
        SIGNZY_DOC_SIGNER_CERTIFICATE_TYPE,
        SIGNZY_DOC_SIGNER_URL,
        SIGNZY_UPLOAD_DOC_SIGN_CONFIG_URL,
        SIGNZY_ONBOARDINGS_EXECUTE_URL,
        SIGNZY_ONBOARDING_AUTH_TOKEN,
        SIGNZY_ONBOARDING_MERCHANT_ID,
        SIGNZY_ONBOARDING_CALLBACK_SECRET
    }
});
const {
    createSignzyDocSignCertificate,
    signPdfViaSignzy,
    signSanctionLetterPdfViaSignzy,
    createAadhaarEsignUrlViaSignzy,
    fetchAadhaarEsignDataViaSignzy,
    insertEsignLog
} = esignService;

const emailService = createEmailService({
    env: process.env,
    nodemailer,
    path,
    fs,
    crypto,
    sendHttpRequest,
    getConfiguredRateLimitNumber,
    maskEmail,
    EMAIL_REGEX,
    HUBBLE_EMAIL_FROM_NAME,
    createSanctionLetterPdf,
    signSanctionLetterPdfViaSignzy,
    cleanupTemporaryFiles,
    escapeHtml,
    toCurrency,
    uploadDir,
    getConfiguredPublicBaseUrl
});
const {
    sendEmailOtp,
    sendSanctionEmail,
    sendVoucherEmail
} = emailService;

registerEligibilityRoutes(app, {
    db,
    fetchImpl: fetch,
    normalizePan,
    verifyPanWithDigitap,
    savePanVerificationToDb,
    fetchAndStoreCrifCreditReportService,
    CRIF_API_URL,
    CRIF_CUSTOMER_ID,
    CRIF_PRODUCT_TYPE,
    CRIF_PRODUCT_VER,
    CRIF_PASSWORD,
    CRIF_USER_ID,
    CRIF_CACHE_HOURS,
    buildCrifRequestPayload,
    sanitizeCrifResponsePayloadForStorage,
    detectAndDecodeEmbeddedReport,
    findFirstNumericByKey,
    normalizeMobileForComparison,
    parseNumberLike,
    getBreRuleConfigFromDb,
    getLatestCamsSalaryProfile,
    queryWebhookDb,
    parseJsonObject,
    buildCamsProcessedDataModel,
    buildCamsSalaryProfile,
    ACTIVE_BRE_ENGINE_VERSION,
    getRecentCamsSalarySignal,
    getUserSalaryHint,
    deriveCrifUnderwritingSignals,
    buildFinncubeUnderwritingSnapshot,
    buildSanctionLetterContent,
    findActiveBrePass,
    applyBrePassToUnderwritingSnapshot,
    applyBrePassToDecision,
    normalizeFinalOfferDecision,
    noteBrePassUsage,
    evaluateEligibilityDecision,
    PRE_APPROVED_LOAN_AMOUNT,
    insertOfferDecisionAuditLog
});

// Selfie-vs-Aadhaar matching shared by the kiosk endpoint, loan initiation (server-side safety
// net) and the KYC retry job. FACE_MATCH_AUTO_CLEAR_THRESHOLD: similarity at which a held loan is
// cleared without a reviewer (default 80; never below FACE_MATCH_SIMILARITY_THRESHOLD).
const FACE_MATCH_AUTO_CLEAR_THRESHOLD = Math.min(99, Math.max(FACE_MATCH_SIMILARITY_THRESHOLD, Number(process.env.FACE_MATCH_AUTO_CLEAR_THRESHOLD || 80) || 80));
const faceMatchService = createFaceMatchService({
    db,
    s3,
    s3Enabled,
    s3Bucket: process.env.AWS_S3_BUCKET || '',
    findLatestEAadhaarVerification,
    insertFaceMatchLog,
    loadImageBufferFromStoredUrl,
    resolveInternalImageUrlParts,
    sanitizeUploadPathSegment,
    normalizeMobileForComparison,
    callAwsRekognitionCompareFaces,
    promoteSelfieToPermanentStorage,
    similarityThreshold: FACE_MATCH_SIMILARITY_THRESHOLD,
    autoClearThreshold: FACE_MATCH_AUTO_CLEAR_THRESHOLD,
    enabled: FACE_MATCH_ENABLED,
    logger: console
});

registerLoanRoutes(app, {
    db,
    faceMatchService,
    promoteSelfieToPermanentStorage,
    formatPayuAmount,
    buildPayuHash,
    verifyPayuResponseHash,
    upsertPaymentTransaction,
    PAYU_KEY,
    PAYU_SALT,
    PAYU_PAYMENT_URL,
    PAYU_CALLBACK_BASE_URL,
    PAYU_SUCCESS_REDIRECT_URL,
    PAYU_FAILURE_REDIRECT_URL,
    resolveKioskId,
    EMAIL_REGEX,
    normalizePan,
    DEFAULT_PENAL_INTEREST_RATE,
    createLoanReferenceId,
    fetchEAadhaarFromSignzy,
    parseEAadhaarResult,
    upsertEAadhaarVerification,
    buildLoanFinancials,
    buildSanctionLetterContent,
    createSanctionLetterPdf,
    upsertSanctionLetterLinks,
    attemptSanctionEmailForLoan,
    scheduleSanctionEmailRetry,
    createAadhaarEsignUrlViaSignzy,
    fetchAadhaarEsignDataViaSignzy,
    getVoucherOrderByLoanId,
    normalizeVoucherOrderStatus,
    fetchHubbleProductById,
    placeHubbleVoucherOrder,
    HUBBLE_VOUCHER_ENABLED,
    buildSanctionLetterDownloadUrl,
    buildSanctionLetterViewUrl,
    verifySanctionLetterDownloadToken,
    buildSanctionLetterSmsMessage,
    buildSmsProviderConfig,
    dispatchSms,
    isSmsSuccess,
    getConfiguredPublicBaseUrl,
    cleanupTemporaryFiles,
    insertGeneralWebhookLog,
    insertPayuWebhookEvent,
    insertEsignLog,
    SIGNZY_ONBOARDING_CALLBACK_SECRET,
    appendLoanLedgerEntry,
    normalizeMobileForComparison
});

registerWebhookRoutes(app, {
    createRequestTrackingId,
    normalizeVoucherOrderStatus,
    getVoucherOrderByHubbleOrderId,
    verifyAndLogHubbleWebhook,
    fetchHubbleOrderByReference,
    syncVoucherOrderFromHubble,
    updateVoucherOrderState,
    upsertHubbleBrandUpdate,
    insertHubbleWalletAlert,
    getMoneyoneWebhookVerification,
    normalizeMoneyoneEventPayload,
    logWebhookAttempt,
    insertMoneyoneWebhookLog,
    findMoneyoneSessionForWebhook,
    insertMoneyoneConsentLog,
    updateMoneyoneSessionById,
    upsertMoneyoneSession,
    getGeneralWebhookVerification,
    getCamsWebhookVerification,
    normalizeCamsWebhookPayload,
    isRequestFromAllowedIp,
    parseIpAllowlist,
    isLikelyCamsWebhookPayload,
    CAMS_GENERAL_INGEST_IP_ALLOWLIST,
    WEBHOOK_SECRET,
    insertGeneralWebhookLog,
    insertCamsWebhookEventLog,
    insertAccountAggregatorLog,
    syncMoneyoneSessionFromCamsWebhook,
    ingestCamsPushData,
    ingestCamsProcessedData,
    reprocessGeneralWebhookLogIntoCamsProcessedData,
    reprocessAllGeneralWebhookLogsIntoCamsProcessedData,
    logAaEvent,
    recomputeOfferDecisionFromAaWebhook,
    buildAdminSalaryAnalysis
});

registerBankVerificationRoutes(app, {
    db,
    fetchImpl: fetch,
    SIGNZY_BANK_VERIFICATION_URL,
    SIGNZY_PENNY_DROP_URL,
    SIGNZY_BANK_VERIFICATION_AUTH_TOKEN,
    SIGNZY_PENNY_DROP_AUTH_TOKEN,
    logBankVerificationEvent,
    logBankVerificationDetails,
    insertBankVerificationLog,
    insertPennyDropLog,
    getUserByMobile,
    validateAccountAgainstCamsProfile,
    getLast4Digits,
    queryWebhookDb,
    parseJsonObject,
    buildCamsProcessedDataModel,
    buildCamsSalaryProfile,
    isPanNameMatchingAccountHolder
});

registerEsignRoutes(app, {
    createSignzyDocSignCertificate,
    signPdfViaSignzy,
    createAadhaarEsignUrlViaSignzy,
    fetchAadhaarEsignDataViaSignzy,
    insertEsignLog,
    SIGNZY_DOC_SIGNER_SIGNER_NAME,
    SIGNZY_DOC_SIGNER_SIGNER_DESIGNATION
});

registerDigilockerRoutes(app, {
    db,
    fetchEAadhaarFromSignzy,
    parseEAadhaarResult,
    hasMeaningfulEAadhaarData,
    upsertEAadhaarVerification,
    findLatestDigilockerSession,
    mapEAadhaarRowToResponse,
    isDigilockerAuthorizationPendingError,
    createDigilockerUrlViaSignzy,
    saveDigilockerSession,
    buildSmsProviderConfig,
    dispatchSms,
    isSmsSuccess,
    buildDigilockerSmsMessage,
    verifyUserAccessToken: userAccessTokenService.verifyToken,
    extractBearerToken: userAccessTokenService.extractBearerToken
});

registerMoneyoneRoutes(app, {
    db,
    crypto,
    isFinduitProviderActive,
    authenticateFinduit,
    callFinduitApi,
    callMoneyoneApi,
    MONEYONE_ACCOUNT_AGGREGATOR_LIST_PATH,
    MONEYONE_FIP_LIST_PATH,
    MONEYONE_CHECK_PROFILE_PATH,
    MONEYONE_CONSENT_REQUEST_PATH,
    MONEYONE_FI_REQUEST_PATH,
    MONEYONE_FI_REQUEST_STATUS_PATH,
    MONEYONE_FI_DATA_PATH,
    MONEYONE_PRODUCT_ID,
    FINDUIT_FIU_ID,
    FINDUIT_FIP_ID,
    FINDUIT_BASE_URL,
    FINDUIT_REDIRECT_AA_PATH,
    FINDUIT_USE_CASE_ID,
    FINDUIT_USER_ID,
    FINDUIT_CONSENT_DEFAULT_FETCH_TYPE,
    FINDUIT_CONSENT_DEFAULT_MONTHS,
    FINDUIT_CONSENT_DEFAULT_FREQUENCY_UNIT,
    FINDUIT_CONSENT_DEFAULT_FREQUENCY_VALUE,
    FINDUIT_GET_CONSENT_DATA_PATH,
    FINDUIT_FETCH_PERIODIC_DATA_PATH,
    MONEYONE_BASE_URL,
    maskMobile,
    maskEmail,
    parseJsonObject,
    buildDefaultFinduitConsentWindow,
    findMoneyoneSessionForWebhook,
    shouldReuseFinduitSession,
    buildCamsConsentCallbackUrl,
    extractFinduitRedirectUrl,
    extractFinduitSessionId,
    extractFinduitConsentId,
    extractFinduitStatus,
    extractProviderErrorMessage,
    normalizeMoneyoneEventPayload,
    extractMoneyoneRedirectUrl,
    insertMoneyoneConsentLog,
    upsertMoneyoneSession,
    extractFinduitFiItems,
    getStoredFinduitFiItems,
    queryWebhookDb,
    buildCamsProcessedDataModel,
    buildCamsSalaryProfile,
    analyzeMoneyoneFiData,
    insertMoneyoneFiDataLog,
    logAaEvent
});

registerVoucherRoutes(app, {
    fetchHubbleProducts,
    fetchHubbleProductById,
    fetchHubbleWalletBalance
});

registerPanBlacklistRoutes(app, {
    db
});

registerAuthRoutes(app, {
    db,
    fetchImpl: fetch,
    resolveKioskId,
    getClientIp,
    logOtpEvent,
    hitRateLimit,
    getConfiguredRateLimitNumber,
    buildSmsProviderConfig,
    getOtpSmsConfig,
    dispatchSms,
    isSmsSuccess,
    ALLOW_MOCK_OTP,
    normalizePan,
    EMAIL_REGEX,
    PAN_REGEX,
    sendEmailOtp,
    getLockState,
    noteAuthFailure,
    clearAuthFailures,
    normalizeMobileForComparison,
    PAN_MOBILE_MISMATCH_MESSAGE,
    getSavedPanVerification,
    savePanVerificationToDb,
    extractPanLinkedMobile,
    verifyPanWithDigitap,
    buildVerifiedFullName,
    updateUserRecordSafely,
    fetchAndStoreCrifCreditReportService,
    CRIF_API_URL,
    CRIF_CUSTOMER_ID,
    CRIF_PRODUCT_TYPE,
    CRIF_PRODUCT_VER,
    CRIF_PASSWORD,
    CRIF_USER_ID,
    CRIF_CACHE_HOURS,
    buildCrifRequestPayload,
    sanitizeCrifResponsePayloadForStorage,
    detectAndDecodeEmbeddedReport,
    findFirstNumericByKey,
    parseNumberLike,
    getBreRuleConfigFromDb,
    getLatestCamsSalaryProfile,
    queryWebhookDb,
    parseJsonObject,
    buildCamsProcessedDataModel,
    buildCamsSalaryProfile,
    ACTIVE_BRE_ENGINE_VERSION,
    getRecentCamsSalarySignal,
    deriveCrifUnderwritingSignals,
    buildFinncubeUnderwritingSnapshot,
    evaluateEligibilityDecision,
    findActiveBrePass,
    applyBrePassToUnderwritingSnapshot,
    applyBrePassToDecision,
    normalizeFinalOfferDecision,
    noteBrePassUsage,
    evaluateOfferFromCreditReport,
    PRE_APPROVED_LOAN_AMOUNT,
    DIGITAP_PAN_CACHE_HOURS,
    insertOfferDecisionAuditLog,
    getFriendlyDecisionReason,
    issueUserAccessToken: userAccessTokenService.issueToken,
    buildSanctionLetterViewUrl,
    buildSanctionLetterDownloadUrl
});

registerSupportRoutes(app, {
    db,
    getLatestCamsSalaryProfile,
    queryWebhookDb,
    parseJsonObject,
    buildCamsProcessedDataModel,
    buildCamsSalaryProfile,
    ACTIVE_BRE_ENGINE_VERSION,
    getCustomerLoanHistorySignals,
    getLatestCamsPushDataRecord,
    getSimpleAaStatus,
    SIMPLE_AA_STATUS,
    GENERAL_WEBHOOK_DB_NAME,
    mapEAadhaarRowToResponse,
    isWithinLast24Hours,
    getBreRuleConfigFromDb,
    getRecentCamsSalarySignal,
    deriveCrifUnderwritingSignals,
    buildFinncubeUnderwritingSnapshot,
    findActiveBrePass,
    applyBrePassToUnderwritingSnapshot,
    applyBrePassToDecision,
    normalizeFinalOfferDecision,
    noteBrePassUsage,
    evaluateEligibilityDecision,
    PRE_APPROVED_LOAN_AMOUNT,
    logAaEvent,
    getRuntimeFeatureConfigFromDb,
    insertOfferDecisionAuditLog,
    verifyUserAccessToken: userAccessTokenService.verifyToken,
    extractBearerToken: userAccessTokenService.extractBearerToken,
    buildSanctionLetterViewUrl,
    buildSanctionLetterDownloadUrl,
    buildSanctionLetterContent
});

registerMediaRoutes(app, {
    path,
    s3Enabled,
    s3,
    localUpload,
    upload,
    uploadDir,
    port,
    buildStoredFileUrl,
    db,
    FACE_MATCH_ENABLED,
    FACE_MATCH_SIMILARITY_THRESHOLD,
    findLatestEAadhaarVerification,
    insertFaceMatchLog,
    loadImageBufferFromStoredUrl,
    resolveInternalImageUrlParts,
    sanitizeUploadPathSegment,
    normalizeMobileForComparison,
    callAwsRekognitionCompareFaces,
    promoteSelfieToPermanentStorage,
    faceMatchService
});

registerAdminRoutes(app, {
    db,
    faceMatchService,
    processEnv: process.env,
    upsertPaymentTransaction,
    formatPayuAmount,
    verifyPayuResponseHash,
    createApprovalRequest,
    logAudit,
    validateApproval,
    getPaginationQuery,
    safeLikeValue,
    buildPagedResponse,
    toCsv,
    normalizeKioskIdInput,
    resolveKioskId,
    parseInteger,
    runtimeMetrics,
    buildSmsProviderConfig,
    dispatchSms,
    hitRateLimit: rateLimitService.hitRateLimit,
    getLockState: rateLimitService.getLockState,
    noteAuthFailure: rateLimitService.noteAuthFailure,
    clearAuthFailures: rateLimitService.clearAuthFailures,
    getConfiguredRateLimitNumber: rateLimitService.getConfiguredRateLimitNumber,
    getBreRuleConfigFromDb,
    BRE_SETTING_DEFINITIONS,
    normalizeBreSettingValue,
    getRuntimeFeatureConfigFromDb,
    RUNTIME_FEATURE_SETTING_DEFINITIONS,
    normalizeRuntimeFeatureSettingValue,
    refreshRateLimitSettingsCache,
    RATE_LIMIT_SETTING_DEFINITIONS,
    normalizeRateLimitSettingValue,
    ADMIN_DB_NAME,
    issueAdminAccessToken: adminAccessTokenService.issueToken,
    verifyAdminAccessToken: adminAccessTokenService.verifyToken,
    extractBearerToken: adminAccessTokenService.extractBearerToken,
    appendLoanLedgerEntry,
    resolveKioskLocationFromReadings,
    reverseGeocodeKioskLocation,
    KIOSK_COORDINATE_PRECISION,
    KIOSK_MAX_LOCATION_ACCURACY_M,
    KIOSK_LOCATION_ROLLING_WINDOW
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
        // Clears KYC holds whose face match never ran once a selfie and an Aadhaar photo exist.
        // FACE_MATCH_RETRY_ENABLED=false switches it off; FACE_MATCH_RETRY_INTERVAL_MINUTES tunes it.
        if (String(process.env.FACE_MATCH_RETRY_ENABLED || 'true').trim().toLowerCase() !== 'false' && FACE_MATCH_ENABLED) {
            faceMatchService.startRetryScheduler({
                intervalMs: Math.max(1, Number(process.env.FACE_MATCH_RETRY_INTERVAL_MINUTES || 10) || 10) * 60 * 1000
            });
        }
        console.log(`[SYSTEM] daily file logging enabled at ${getLogFilePathForToday()}`);
        console.log(`[AA] dedicated logging enabled at ${getAaLogFilePathForToday()}`);
        console.log('[OTP] event logging enabled');
});
}

module.exports = app;
