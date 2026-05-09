# Codex Project Memory

Last reviewed: 2026-05-09

This is the working flow map for the kiosk app. It is based on the current code paths in `backend/server.js`, the route modules, and `src/LoanApplication.js`.

## What the app does

- Registers a user.
- Verifies PAN and fetches CRIF.
- Starts AA / Moneyone / Finduit consent and FI fetch.
- Detects salary from AA/CAMS transaction history.
- Builds a current offer from bureau + salary inputs.
- Moves the user through bank verification, loan journey, sanction, eSign, and disbursal.
- Stores audit rows for admins.

## Main entry points

- `backend/server.js`
- `backend/routes/authRoutes.js`
- `backend/routes/eligibilityRoutes.js`
- `backend/routes/supportRoutes.js`
- `backend/routes/moneyoneRoutes.js`
- `backend/routes/webhookRoutes.js`
- `backend/routes/bankVerificationRoutes.js`
- `backend/routes/loanRoutes.js`
- `backend/routes/esignRoutes.js`
- `backend/routes/digilockerRoutes.js`
- `backend/routes/adminRoutes.js`
- `backend/businessRules/eligibilityRuleEngine.js`
- `backend/businessRules/salaryRuleEngine.js`
- `backend/services/underwritingSignals.js`
- `backend/services/camsProfileService.js`
- `src/LoanApplication.js`
- `src/AdminDashboard.js`

## Important tables

- `users`
- `pan_details`
- `credit_bureau_checks`
- `credit_bureau_reports`
- `moneyone_sessions`
- `cams_processed_transactions`
- `cams_salary_profiles`
- `offer_decision_audit_logs`
- `loan_applications`
- `loan_journeys`
- `penny_drop_logs`
- `esign_logs`
- `bank_verification_logs`

## End-to-end user journey

### 1. Registration / login

Primary routes:

- `POST /api/signup`
- `POST /api/send-otp`
- `POST /api/login`
- `POST /api/trouble-login`

What happens:

- The user registers or logs in.
- PAN and mobile are linked to a user row.
- The login flow fetches or refreshes bureau data.
- A first current offer may be built from bureau + any already available AA data.
- Every offer decision is written to `offer_decision_audit_logs`.

Key files:

- `backend/routes/authRoutes.js`
- `src/LoanApplication.js`

### 2. PAN and CRIF / bureau check

Primary routes:

- `POST /api/check-eligibility`
- `GET /api/credit-bureau-report/:id`

What happens:

- PAN is validated and blacklisted PANs are rejected.
- CRIF bureau report is fetched or reused from cache.
- Bureau signals are converted into underwriting inputs.
- The eligibility engine evaluates the current offer.

Important:

- `SP_001` means verified income is below the minimum salary threshold.
- `SP_004` means salary could not be verified from AA or CRIF income records.
- `AA_PENDING` means AA has not completed yet and the journey should wait.

Key files:

- `backend/routes/eligibilityRoutes.js`
- `backend/businessRules/eligibilityRuleEngine.js`

### 3. AA consent and FI fetch

Primary routes:

- `GET /api/moneyone/account-aggregators`
- `GET /api/moneyone/fips`
- `POST /api/moneyone/check-profile`
- `POST /api/moneyone/consent`
- `POST /api/moneyone/fi-request`
- `POST /api/moneyone/fi-request-status`
- `POST /api/moneyone/fi-data`
- `GET /api/moneyone/session-status`

What happens:

- The app creates an AA consent session.
- The session state is stored in `moneyone_sessions`.
- FI data is fetched from Moneyone or Finduit.
- The session status is polled until FI data arrives.
- The webhook layer also ingests AA/CAMS payloads asynchronously.

Key files:

- `backend/routes/moneyoneRoutes.js`
- `backend/routes/webhookRoutes.js`
- `backend/services/camsProfileService.js`

### 4. Salary detection from AA / CAMS

What happens:

- Webhook payloads are parsed into processed transactions.
- Salary transactions are detected from narration, source name, company-like patterns, and cadence.
- The salary profile is written to `cams_salary_profiles`.
- Salary fields are normalized in both camelCase and snake_case.

Important salary outputs:

- `salaryAmount` / `salary_amount`
- `salaryCreditCount` / `salary_credit_count`
- `latestSalaryAmount` / `latest_salary_amount`
- `latestSalaryDate` / `latest_salary_date`
- `latestSalaryNarration` / `latest_salary_narration`

Key files:

- `backend/server.js`
- `backend/businessRules/salaryRuleEngine.js`
- `backend/services/underwritingSignals.js`

### 5. Current offer build

Current offer is assembled in three main places:

- `backend/routes/authRoutes.js`
- `backend/routes/eligibilityRoutes.js`
- `backend/routes/supportRoutes.js`

How it works:

- The system loads bureau data.
- It loads the latest AA salary signal if available.
- It builds an underwriting snapshot.
- It runs the Finncube eligibility engine.
- It normalizes the decision into the `currentOffer` object.
- It stores an audit row in `offer_decision_audit_logs`.

Current contract:

- If AA is not ready, the safe behavior is to keep the user waiting.
- If AA salary is available and verified, the decision can be finalized.
- If salary is verified but below threshold, decline happens with `SP_001`.
- If salary cannot be verified after AA, decline happens with `SP_004`.

Key files:

- `backend/businessRules/eligibilityRuleEngine.js`
- `backend/routes/supportRoutes.js`
- `backend/routes/authRoutes.js`
- `backend/routes/eligibilityRoutes.js`

### 6. Frontend journey

Main file:

- `src/LoanApplication.js`

What the frontend does:

- Shows the account-aggregator journey.
- Polls for AA / salary completion.
- Refreshes user data and current offer.
- Moves the user to the next step when the offer is ready.
- Displays fallback messages when AA is still pending or salary is missing.

Important frontend states:

- `accountFetchBlocked`
- `accountFetchComplete`
- `selectedOffer`
- `currentOffer`
- `aaStatus`

### 7. Bank account verification

Primary routes:

- `POST /api/verify-bank-account`
- `POST /api/penny-drop`

What happens:

- The beneficiary account number and IFSC are verified.
- The KYC name is resolved from PAN / bureau / user records.
- Penny drop validation can confirm the account.
- Bank verification results are stored and audited.

Key files:

- `backend/routes/bankVerificationRoutes.js`

### 8. Loan journey creation and step progression

Primary routes:

- `POST /api/loan-journey/initiate`
- `POST /api/loan-journey/borrower-signature`
- `POST /api/loan-journey/send-sanction-email`
- `POST /api/loan-journey/aadhaar-esign/start`
- `POST /api/loan-journey/aadhaar-esign/status`
- `POST /api/loan-journey/send-voucher`
- `POST /api/loan-journey/mark-disbursed`
- `GET /api/loan-journey/sanction-letter/:loanId/view`
- `GET /api/loan-journey/sanction-letter/:loanId/download`

What happens:

- A loan journey row is created or reused.
- The sanction letter is prepared.
- Borrower signature capture can be used instead of OTP Aadhaar eSign.
- Hubble voucher can be generated if enabled.
- The loan can then be marked disbursed.

Important:

- Aadhaar OTP eSign endpoints are now disabled / replaced by borrower signature capture in the current code.

Key files:

- `backend/routes/loanRoutes.js`
- `backend/routes/esignRoutes.js`
- `backend/routes/digilockerRoutes.js`

### 9. Admin review

Primary route:

- `GET /api/admin/offer-decision-audit-logs`

What happens:

- Admin sees the decision time, identity, decision, offer, score, salary, rule trace, and reason.
- `metadata` is now included so the admin view can show the client-facing message too.

Key files:

- `backend/routes/adminRoutes.js`
- `src/AdminDashboard.js`

## Safe mental model

### Before AA

- Do not treat bureau-only data as the final salary signal.
- If AA has not completed, the journey should wait instead of exiting early.

### After AA

- Build the underwriting snapshot from AA salary + CRIF.
- Run the eligibility engine.
- Store the decision in `offer_decision_audit_logs`.
- Return `currentOffer`.

### Offer outcomes

- `APPROVED`: user can move forward.
- `DECLINED` with `SP_001`: salary is too low.
- `DECLINED` with `SP_004`: salary could not be verified.
- `PENDING` / `AA_PENDING`: AA is still incomplete and the user should wait.

## What must stay consistent

- `authRoutes`, `eligibilityRoutes`, and `supportRoutes` must agree on the current offer shape.
- `LoanApplication.js` must not convert pending AA into a logout.
- Salary fields must be accepted in both camelCase and snake_case.
- Audit logs should carry `metadata` so support can see what the client actually saw.

## Known fragile spots

- Premature CRIF fallback can create a false decline before AA returns.
- Missing metadata in admin rows makes the audit table look like salary was zero.
- Over-broad salary-employer matching can create false positives.
- AA timing can differ from frontend polling, so pending state handling matters.

## First files to inspect when something breaks

1. `backend/routes/supportRoutes.js`
2. `backend/routes/authRoutes.js`
3. `backend/routes/eligibilityRoutes.js`
4. `backend/routes/moneyoneRoutes.js`
5. `backend/routes/webhookRoutes.js`
6. `backend/businessRules/eligibilityRuleEngine.js`
7. `backend/businessRules/salaryRuleEngine.js`
8. `backend/services/underwritingSignals.js`
9. `src/LoanApplication.js`
10. `src/AdminDashboard.js`

