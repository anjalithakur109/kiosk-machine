# IDFC Disbursement Integration Guide

## Objective
Enable real bank disbursement from the existing loan journey flow, so that when a loan reaches disbursement-ready state and user clicks Disburse, funds are transferred to the borrower bank account (account number + IFSC) through IDFC channels.

Current behavior:
- API endpoint exists: `POST /api/loan-journey/mark-disbursed`
- Current endpoint marks journey as disbursed in internal DB.
- No bank transfer instruction is sent yet.

Code touchpoint:
- `backend/routes/loanRoutes.js` (route handler around `mark-disbursed`)

## Integration Channel Options
IDFC enterprise channels typically come in two forms:
1. API Banking (real-time HTTP APIs, usually preferred for near-instant transfer initiation)
2. H2H (host-to-host file/API based enterprise integration with stricter enterprise controls)

Recommendation:
- Start with API Banking if IDFC provides payout/disbursement APIs for your program.
- Keep H2H as fallback or for bulk disbursement use-cases.

## Security Expectations (including 2048-bit SSL/certificate concern)
Your assumption is directionally correct: enterprise banking integrations generally require strong certificate/key posture.

Expected baseline (to confirm with IDFC implementation team):
1. TLS 1.2+ transport.
2. Certificate/key pair managed securely (often RSA 2048-bit minimum).
3. Optional mTLS (mutual TLS) where client certificate is mandatory.
4. IP whitelisting for outbound calls from your server.
5. Request signing/encryption rules (if bank requires payload-level signature/encryption).
6. Key rotation policy and certificate expiry alerting.

Important:
- Treat `RSA 2048` as minimum default unless IDFC shares stricter requirement.
- Final cipher, cert chain, and auth mode must follow IDFC UAT onboarding pack.

## What to Collect from IDFC Before Development Lock
Ask IDFC for:
1. UAT + Production API specifications (OpenAPI/Postman preferred).
2. Auth mechanism: OAuth2/client credentials, API keys, mTLS, signed headers.
3. Transfer product endpoints for IMPS/NEFT/RTGS (single payout).
4. Required fields:
   - debtor account
   - beneficiary account
   - IFSC
   - beneficiary name
   - amount
   - narration/purpose
   - external reference/idempotency key
5. Response fields:
   - bank reference / RRN / UTR
   - transaction status and code taxonomy
6. Status check API or webhook/callback contract.
7. Cut-off windows, holidays, retry policy, rate limits.
8. Reversal/refund process for failed/timeout scenarios.
9. Certificate generation/submission process and public key exchange.
10. Mandatory compliance documents and approval flow.

## Required Product/Business Preconditions
Before initiating disbursement:
1. Loan stage in allowed state (`SUMMARY_CONFIRMED` or `DISBURSEMENT_READY`).
2. Borrower bank account verified (penny drop/beneficiary validation success).
3. KYC + sanction + consent + eSign completed.
4. Duplicate disbursement guard active (idempotent).
5. Sufficient lender balance/check or funding approval.

## Proposed System Design
### 1) New service layer
Create `backend/services/bankDisbursementService.js`:
- `createDisbursementRequest(...)`
- `initiateDisbursement(...)`
- `fetchDisbursementStatus(...)`
- `mapBankStatusToInternalStatus(...)`
- `persistBankPayload(...)` (masked logs)

### 2) DB tables
Add `loan_disbursement_requests`:
- `id`
- `loan_id`
- `provider` (`IDFC`)
- `idempotency_key` (unique)
- `requested_amount`
- `beneficiary_account_last4`
- `beneficiary_ifsc`
- `status` (`PENDING`,`PROCESSING`,`SUCCESS`,`FAILED`,`UNKNOWN`)
- `provider_txn_id`
- `provider_ref_no`
- `provider_status_code`
- `provider_status_message`
- `request_payload_masked`
- `response_payload_masked`
- `error_message`
- `created_at`,`updated_at`,`completed_at`

Optional audit table:
- `loan_disbursement_status_history` for each status transition.

### 3) API flow change in existing route
In `POST /api/loan-journey/mark-disbursed`:
1. Validate loan + stage + bank details.
2. Build idempotency key (`loanId + amount + date` hash).
3. Create request row with `PENDING`.
4. Call IDFC initiate transfer.
5. Save provider ref/txn/status.
6. If definitive success:
   - call existing `markLoanAsDisbursed(...)`.
7. If processing/unknown:
   - do not mark final disbursed yet;
   - return `processing` response to UI.
8. If failed:
   - return fail reason, keep stage unchanged.

### 4) Reconciliation job
Add scheduled worker every 2-5 minutes:
1. Fetch rows in `PENDING/PROCESSING/UNKNOWN`.
2. Query bank status API.
3. Update status and history.
4. On `SUCCESS`, mark journey disbursed exactly once.

### 5) UI behavior
Disburse button states:
1. `Ready` -> clickable.
2. `Processing` -> disabled with spinner.
3. `Success` -> show disbursed time/reference.
4. `Failed` -> allow retry with fresh idempotency key policy.

## Environment Variables (suggested)
Add to `backend/.env`:
- `IDFC_DISBURSEMENT_ENABLED=false`
- `IDFC_ENV=UAT`
- `IDFC_API_BASE_URL=`
- `IDFC_CLIENT_ID=`
- `IDFC_CLIENT_SECRET=`
- `IDFC_MTLS_CERT_PATH=`
- `IDFC_MTLS_KEY_PATH=`
- `IDFC_MTLS_CA_PATH=`
- `IDFC_DEBIT_ACCOUNT_NO=`
- `IDFC_DEFAULT_TRANSFER_MODE=IMPS`
- `IDFC_HTTP_TIMEOUT_MS=15000`
- `IDFC_STATUS_POLL_INTERVAL_MS=120000`
- `IDFC_MAX_RETRY=2`

If certificate bytes are delivered via secret manager:
- `IDFC_MTLS_CERT_PEM=`
- `IDFC_MTLS_KEY_PEM=`

## Error Handling Matrix
1. Timeout from bank:
   - mark `UNKNOWN`, trigger reconciliation.
2. Hard validation error (IFSC invalid/account invalid):
   - mark `FAILED`, return actionable message.
3. Duplicate reference:
   - treat as idempotent response; fetch status and continue.
4. Network/TLS handshake issue:
   - fail fast, alert ops, do not mark disbursed.

## Compliance and Logging
1. Never log full account number.
2. Mask PII in request/response logs.
3. Keep signed payload hashes for audit.
4. Maintain immutable disbursement audit trail.
5. Add alerting on:
   - repeated failure spikes
   - high unknown/pending aging
   - cert expiry < 30 days

## Rollout Plan
1. Phase 1: Stub integration behind feature flag (`IDFC_DISBURSEMENT_ENABLED=false`).
2. Phase 2: UAT integration with test beneficiaries.
3. Phase 3: Dual-run mode (manual + API logging only, no settlement impact).
4. Phase 4: Controlled production rollout for subset of loans.
5. Phase 5: Full rollout + automated reconciliation.

## Test Cases
1. Valid transfer success path.
2. Bank timeout -> later success via reconciliation.
3. Validation failure (bad IFSC/account).
4. Duplicate request with same idempotency key.
5. Retry behavior after transient failure.
6. Ensure stage is not set to `DISBURSED` before bank success.

## Immediate Next Actions for Your Team
1. Request IDFC UAT onboarding kit + API specs + auth method confirmation.
2. Confirm security controls:
   - TLS mode
   - mTLS requirement
   - RSA 2048 minimum certificate requirement
3. Confirm status callback/polling contract.
4. Share spec with engineering to finalize adapter implementation.

## IDFC Files You Shared: Concrete Findings
Based on the shared files in `/Users/ravi/Downloads/idfcbankintegration` and extracted ZIP docs:

1. Auth is JWT-based OAuth2 (client credentials flow).
2. Request payload must be AES-CBC encrypted with dynamic IV, then Base64 encoded.
3. Two core APIs in direct transfer flow:
   - Payment initiation API
   - Payment status/enquiry API
4. Status reconciliation is mandatory (especially for IMPS suspected/unknown statuses).

### Key Technical Notes from the shared docs
1. JWT token generation:
   - `alg=RS256`
   - header contains `kid` (shared by bank)
   - payload includes `jti`, `sub`, `iss`, `aud`, `exp`
2. OAuth token endpoint examples in docs:
   - UAT auth host mentioned via IDFC OAuth endpoint
3. Generic FT docs indicate:
   - JWT token validity often short (example docs mention ~30 min token usage context)
   - scope is bank-provided (example: payment enquiry scope)
4. Encryption doc indicates:
   - AES/CBC/PKCS5Padding
   - Dynamic 16-byte IV
   - final payload = `Base64(IV + ciphertext)`
   - secret key supplied in hexadecimal (16/24/32-byte decoded key lengths)
5. IMPS processing guide indicates:
   - Clear success when initiation response is success + accepted status
   - Otherwise status enquiry parsing required
   - Suspected/unknown responses need delayed retries and T+1/T+2 follow-up windows

## End-to-End API Sequence (Practical)
1. Generate JWT assertion using your private key (RS256).
2. Exchange JWT for bearer token via OAuth token endpoint.
3. Build transfer payload JSON (beneficiary, account, IFSC, amount, reference).
4. Encrypt payload using AES-CBC dynamic IV contract.
5. Call payment initiation API with required headers:
   - `Authorization: Bearer <token>`
   - `source`
   - `correlationId` (unique per request)
6. Parse immediate response:
   - definitive success -> provisional success
   - anything else -> move to enquiry flow
7. Call payment status API as per timing logic (IMPS suspected cases).
8. Mark internal loan as `DISBURSED` only when bank status is confirmed successful.

## Recommended Security Implementation Details
1. JWT private key:
   - Use RSA 2048-bit minimum (your SSL/key assumption is correct baseline).
2. TLS:
   - enforce TLS 1.2+ for outbound bank calls.
3. Secrets:
   - store JWT private key, AES key, client secret in secret manager (not plain `.env` in production).
4. Logging:
   - never log raw decrypted payload with full account number.
5. Idempotency:
   - use unique external reference/correlation ID per disbursement attempt.

## How to Implement in Your Existing Backend
Use this insertion point:
- `backend/routes/loanRoutes.js` -> `POST /api/loan-journey/mark-disbursed`

Implementation strategy:
1. Before current `markLoanAsDisbursed(...)` call, invoke new `idfcDisbursementService.initiate(...)`.
2. Persist request and bank response in disbursement tables.
3. On confirmed bank success only:
   - execute existing `markLoanAsDisbursed(...)`.
4. On unknown/suspected:
   - keep loan not-finally-disbursed
   - queue status polling job.

## Important Clarification About "SSL 2048"
Usually two different key usages exist:
1. TLS/mTLS certificate keypair (transport)
2. JWT signing keypair (application auth)

In many bank setups both are RSA-based and 2048-bit minimum, but exact requirement must be confirmed from IDFC onboarding email pack. Treat RSA-2048 as minimum default unless bank mandates higher profile.

## Implementation Note for This Codebase
Primary place to integrate:
- `backend/routes/loanRoutes.js` route `POST /api/loan-journey/mark-disbursed`

Keep existing guardrails:
- stage check
- journey completeness check
- duplicate disbursement prevention

Replace current direct-final mark with:
- transfer initiation
- status persistence
- conditional final mark on confirmed success.
