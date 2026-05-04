# Fintech Cloud API Reference

Last updated: 2026-03-14  
Source of truth: `backend/server.js`

## Base URLs
- Local backend: `http://localhost:5001`
- Vercel backend: same host as deployed app (no port)

## Notes
- All examples below use local URL (`http://localhost:5001`).
- `admin` and `kiosk/setup` routes are currently intercepted by disable middleware in this build (`410 Gone`).
- CAMS consent callback data is also persisted into the `account_aggregator` table through `/api/webhooks/cams-consent-callback`.
- "Minimal response" means the smallest success/error shape you can expect.

---

## 1) Core Public APIs

### GET `/`
Purpose: API liveness root.
```bash
curl -X GET "http://localhost:5001/"
```
Minimal response:
```json
{"status":"ok","message":"Fintech Cloud API"}
```

### GET `/api/health`
Purpose: Backend + DB health.
```bash
curl -X GET "http://localhost:5001/api/health"
```
Minimal response:
```json
{"backend":"ok","db":"ok","status":"ok","database":"livekiosk"}
```

### POST `/api/record-lead`
Purpose: Save/update lead by mobile.
```bash
curl -X POST "http://localhost:5001/api/record-lead" \
  -H "Content-Type: application/json" \
  -d '{"mobile":"9999999999","pan":"ABCDE1234F","kioskId":"KIOSK-01"}'
```
Minimal response:
```json
{"success":true,"message":"Lead recorded"}
```

### GET `/api/user-data?mobile=...`
Purpose: Fetch user profile + PAN + bureau summary + bank suggestion.
```bash
curl -X GET "http://localhost:5001/api/user-data?mobile=9999999999"
```
Minimal response:
```json
{"success":true,"user":{"id":1,"mobile_number":"9999999999"}}
```

### POST `/api/signup`
Purpose: Create user.
```bash
curl -X POST "http://localhost:5001/api/signup" \
  -H "Content-Type: application/json" \
  -d '{"name":"Ravi","mobile":"9999999999","email":"ravi@example.com","panNumber":"ABCDE1234F","kioskId":"KIOSK-01","location":"Patna"}'
```
Minimal response:
```json
{"message":"User registered successfully","userId":123}
```

### POST `/api/send-otp`
Purpose: Send SMS OTP to mobile.
```bash
curl -X POST "http://localhost:5001/api/send-otp" \
  -H "Content-Type: application/json" \
  -d '{"mobile":"9999999999","purpose":"login"}'
```
Minimal response:
```json
{"success":true,"message":"OTP sent successfully"}
```

### POST `/api/send-email-otp`
Purpose: Send OTP to email.
```bash
curl -X POST "http://localhost:5001/api/send-email-otp" \
  -H "Content-Type: application/json" \
  -d '{"email":"ravi@example.com"}'
```
Minimal response:
```json
{"success":true,"message":"Email OTP sent successfully"}
```

### POST `/api/verify-email-otp`
Purpose: Verify email OTP.
```bash
curl -X POST "http://localhost:5001/api/verify-email-otp" \
  -H "Content-Type: application/json" \
  -d '{"email":"ravi@example.com","otp":"1234"}'
```
Minimal response:
```json
{"success":true,"message":"Email verified successfully"}
```

### POST `/api/login`
Purpose: Verify mobile OTP, create/update user, PAN check, CRIF check.
```bash
curl -X POST "http://localhost:5001/api/login" \
  -H "Content-Type: application/json" \
  -d '{"mobile":"9999999999","otp":"1234","pan":"ABCDE1234F","location":"Patna"}'
```
Minimal response:
```json
{"success":true,"user":{"id":1,"mobile_number":"9999999999"}}
```

### Signzy PAN Fetch V3
Purpose: PAN-only fetch used by the login path when the user enters PAN directly.

Configured via backend env:
- `SIGNZY_PAN_FETCH_V3_URL`
- `SIGNZY_PAN_FETCH_V3_AUTH_TOKEN`
- `SIGNZY_PAN_FETCH_V3_RETURN_INDIVIDUAL_TAX_COMPLIANCE_INFO`
- `SIGNZY_PAN_FETCH_V3_CONSENT`

Request shape used by the backend:
```json
{
  "number": "ABCDE1234F",
  "returnIndividualTaxComplianceInfo": "false",
  "consent": "Y"
}
```

The backend uses the returned holder name and PAN status to continue the login and bureau flow without requiring DOB.

### POST `/api/check-eligibility`
Purpose: Trigger CRIF check and return score + offer decision.
```bash
curl -X POST "http://localhost:5001/api/check-eligibility" \
  -H "Content-Type: application/json" \
  -d '{"userId":1,"pan":"ABCDE1234F","mobile":"9999999999","aadhaar":"NA"}'
```
Minimal response:
```json
{"success":true,"isEligible":true,"offeredAmount":50000}
```

### GET `/api/credit-bureau-report/:id`
Purpose: View/download decoded CRIF report (`html`/`pdf`).
```bash
curl -X GET "http://localhost:5001/api/credit-bureau-report/2"
```
Minimal response on missing:
```json
{"success":false,"message":"Credit bureau report not found"}
```

### POST `/api/loan-journey/initiate`
Purpose: Create loan journey + sanction letter HTML + summary payload.
```bash
curl -X POST "http://localhost:5001/api/loan-journey/initiate" \
  -H "Content-Type: application/json" \
  -d '{"userId":1,"mobile":"9999999999","email":"ravi@example.com","panNumber":"ABCDE1234F","aadhaar":"123412341234","requestedAmount":50000,"bankName":"IDFC First Bank","ifscCode":"HDFC0001234","accountNumber":"123456789012","customerName":"Ravi"}'
```
Minimal response:
```json
{"success":true,"loanId":"FC202603141234560001","stage":"SUMMARY_READY"}
```

### POST `/api/verify-bank-account`
Purpose: Name + account + IFSC verification (Signzy path).
```bash
curl -X POST "http://localhost:5001/api/verify-bank-account" \
  -H "Content-Type: application/json" \
  -d '{"mobile":"9999999999","beneficiaryName":"RAVI","beneficiaryAccount":"123456789012","beneficiaryIFSC":"HDFC0001234"}'
```
Minimal response:
```json
{"success":true,"verificationStatus":"SUCCESS"}
```

### POST `/api/penny-drop`
Purpose: Penny-drop verification and log.
```bash
curl -X POST "http://localhost:5001/api/penny-drop" \
  -H "Content-Type: application/json" \
  -d '{"userId":1,"mobile":"9999999999","panNumber":"ABCDE1234F","beneficiaryName":"RAVI","beneficiaryAccount":"123456789012","beneficiaryIFSC":"HDFC0001234","email":"ravi@example.com"}'
```
Minimal response:
```json
{"success":true,"pennyDropStatus":"SUCCESS"}
```
If the same client already had a successful penny drop in the last 15 days, the API returns success and skips the external call:
```json
{"success":true,"pennyDropStatus":"VALID","alreadyCompleted":true,"skippedProviderCall":true}
```

### POST `/api/loan-journey/send-sanction-email`
Purpose: Send sanction letter email (with retry scheduling on failure).
```bash
curl -X POST "http://localhost:5001/api/loan-journey/send-sanction-email" \
  -H "Content-Type: application/json" \
  -d '{"loanId":"FC202603141234560001"}'
```
Optional eSign flow:
- If `SIGNZY_DOC_SIGNER_AUTH_TOKEN`, `SIGNZY_DOC_SIGNER_LOGO_URL`, `SIGNZY_DOC_SIGNER_SIGNER_NAME`, and `SIGNZY_DOC_SIGNER_SIGNER_DESIGNATION` are configured in backend env, the generated sanction PDF is first sent to Signzy Doc Signer.
- On success, the signed PDF URL returned by Signzy is attached in SMTP mode and added as a download link in the email body.
- On Signzy failure or missing config, the existing unsigned PDF attachment flow is used.

Minimal response (success):
```json
{"success":true,"message":"Sanction letter sent to client email"}
```
Minimal response (retry scheduled):
```json
{"success":false,"retryScheduled":true,"retryStatus":"PENDING"}
```

### POST `/api/esign/certificate`
Purpose: Create a Signzy DocSigner certificate configuration and return `certificateId`.
```bash
curl -X POST "http://localhost:5001/api/esign/certificate" \
  -H "Content-Type: application/json" \
  -d '{"signerName":"Your Company Name","signerDesignation":"Authorized Signatory","certificateType":"ORG","reason":"Loan Agreement Signing","location":"Delhi"}'
```
Minimal response:
```json
{"success":true,"certificateId":"64f8c2b12345abcd6789"}
```

### POST `/api/esign`
Purpose: Send a PDF URL or base64 PDF to Signzy DocSigner and get the signed PDF URL.
```bash
curl -X POST "http://localhost:5001/api/esign" \
  -H "Content-Type: application/json" \
  -d '{"pdf":"<BASE64_OR_URL>","signatureOptions":"docSignerClass3","logoUrl":"https://yourdomain.com/logo.png","signerName":"Your Company Name","signerDesignation":"Authorized Signatory","certificateType":"ORG","reason":"Loan Agreement","location":"Delhi","signatures":[{"pageNo":[1],"signaturePosition":["BOTTOMRIGHT"],"height":70,"width":130}]}'
```
Minimal response:
```json
{"success":true,"signedPdf":"https://signed-file-url"}
```
Notes:
- `certificateId` is optional on `/api/esign`.
- If `certificateId` is omitted, the backend generates one through Signzy using `signerName` and `signerDesignation` from the request, or from backend env defaults.

### POST `/api/apply-loan`
Purpose: Persist final loan application.
```bash
curl -X POST "http://localhost:5001/api/apply-loan" \
  -H "Content-Type: application/json" \
  -d '{"userId":1,"kioskId":"KIOSK-01","loanAmount":50000,"interestRate":14.5,"tenureMonths":12,"bankName":"IDFC First Bank"}'
```
Minimal response:
```json
{"success":true,"applicationId":456}
```

### POST `/api/admin/payments/replay-payu`
Purpose: Replay a PayU-style webhook payload and mark the related loan payment as paid.
Headers:
- `Authorization: Bearer <admin-token>`

```bash
curl -X POST "http://localhost:5001/api/admin/payments/replay-payu" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <admin-token>" \
  -d '{
    "performedBy": "admin@example.com",
    "payload": {
      "status": "SUCCESS",
      "txnid": "PAY123456789",
      "mihpayid": "9876543210",
      "amount": "500.00",
      "udf1": "LOAN123",
      "udf2": "1",
      "udf3": "9999999999",
      "email": "user@example.com",
      "firstname": "Ravi",
      "productinfo": "Loan Repayment LOAN123"
    }
  }'
```
Minimal response:
```json
{"success":true,"message":"Payment marked as paid","loanId":"LOAN123","txnid":"PAY123456789","status":"SUCCESS","verified":false}
```
Notes:
- `payload` can be the full PayU webhook body.
- `loanId` and `txnid` are required either at the top level or inside `payload` as `udf1` / `txnid`.
- If `hash` is provided, the backend verifies it before recording the payment.

### POST `/api/upload-document`
Purpose: Upload document to S3/local.
```bash
curl -X POST "http://localhost:5001/api/upload-document" \
  -F "applicationId=456" \
  -F "documentType=LIVE_PHOTO" \
  -F "userId=1" \
  -F "mobile=9999999999" \
  -F "document=@/path/to/file.png"
```
Minimal response:
```json
{"success":true,"url":"http://localhost:5001/api/uploads/1710400000000-file.png"}
```

### GET `/api/view-image?key=...`
Purpose: Proxy S3 object read.
```bash
curl -X GET "http://localhost:5001/api/view-image?key=users/9999999999/LIVE_PHOTO/test.png"
```
Minimal response: Binary image stream.

### GET `/api/uploads/:filename`
Purpose: Read locally uploaded file.
```bash
curl -X GET "http://localhost:5001/api/uploads/sample.png"
```
Minimal response: Binary file stream.

---

## 2) Admin / Ops APIs (Defined, but currently disabled by middleware in this build)

Disable middleware references:
- `app.use('/api/admin', ...410...)`
- `app.use('/api/kiosk/setup', ...410...)`

Endpoints currently return:
```json
{"success":false,"message":"Admin APIs are disabled in this client app"}
```

Defined routes:
- `POST /api/admin/login`
- `POST /api/admin/approval/request`
- `POST /api/admin/create`
- `POST /api/admin/update-profile`
- `POST /api/admin/toggle-status`
- `POST /api/admin/reset-password`
- `POST /api/admin/delete`
- `GET /api/admin/otp-leads`
- `GET /api/admin/admins`
- `GET /api/admin/audit-logs`
- `GET /api/admin/audit-logs/export.csv`
- `POST /api/kiosk/setup`
- `GET /api/admin/stats`
- `GET /api/admin/observability`
- `GET /api/admin/clients`
- `GET /api/admin/client/:id/details`
- `POST /api/admin/client/update-controls`
- `GET /api/admin/kiosks`
- `GET /api/admin/applications`
- `POST /api/admin/bulk`
- `GET /api/admin/reports`
- `GET /api/admin/reports/export.csv`

Example cURL (same pattern for all):
```bash
curl -X GET "http://localhost:5001/api/admin/stats"
```

---

## 3) External Provider APIs Used by Backend

These are outbound calls from backend (not client-facing routes).

### CRIF High Mark
- Purpose: Bureau report + score + tradeline/inquiry data.
- URL: `https://hub.crifhighmark.com/Inquiry/doGet.serviceJson/CIRProServiceSynchJson`
- Used by: `fetchAndStoreCrifCreditReport()`
- Key headers:
  - `CUSTOMER-ID`
  - `PRODUCT-TYPE`
  - `PRODUCT-VER`
  - `Content-Type: application/json`
  - `password`
  - `userId`
- Sample cURL:
```bash
curl --location "https://hub.crifhighmark.com/Inquiry/doGet.serviceJson/CIRProServiceSynchJson" \
  --header "CUSTOMER-ID: NBF0005949" \
  --header "PRODUCT-TYPE: CIR PRO V2" \
  --header "PRODUCT-VER: 2.0" \
  --header "Content-Type: application/json" \
  --header "password: <CRIF_PASSWORD>" \
  --header "userId: <CRIF_USER_ID>" \
  --data-raw '{
    "REQUEST-FILE": {
      "HEADER-SEGMENT": {
        "PRODUCT-TYPE": "CIR PRO V2",
        "PRODUCT-VER": "2.0",
        "USER-ID": "<CRIF_USER_ID>",
        "USER-PWD": "<CRIF_PASSWORD>",
        "REQ-MBR": "NB",
        "INQ-DT-TM": "14-03-2026",
        "REQ-VOL-TYPE": "C04",
        "REQ-ACTN-TYPE": "AT01",
        "RES-FRMT": "HTML",
        "RES-FRMT-EMBD": "Y",
        "REQ-SERVICES-TYPE": "CIR"
      },
      "INQUIRY": {
        "APPLICANT-SEGMENT": {
          "APPLICANT-ID": "1",
          "FIRST-NAME": "RAVI",
          "LAST-NAME": "SHEKHAR",
          "DOB": {"DOB-DT": "01-10-1998"},
          "IDS": [{"TYPE": "ID07", "VALUE": "LCAPS6487E"}],
          "PHONES": [{"TYPE": "P03", "VALUE": "8986566181"}],
          "ADDRESSES": [{
            "TYPE": "D05",
            "ADDRESS-TEXT": "GURGAON",
            "CITY": "GURGAON",
            "STATE": "HR",
            "PIN": "122001",
            "COUNTRY": "INDIA"
          }]
        },
        "APPLICATION-SEGMENT": {
          "INQUIRY-UNIQUE-REF-NO": "20260314120000NBF0005949",
          "CREDIT-RPT-TRN-DT-TM": "14-03-2026 12:00:00",
          "CREDIT-INQ-PURPS-TYPE": "CP04",
          "LOAN-TYPE": "A01"
        }
      }
    }
  }'
```
- Minimal success response (example):
```json
{"CIR-REPORT-FILE":{"SCORE":{"BUREAU-SCORE":"755"}}}
```
- Minimal failure response (example):
```json
{"CIR-REPORT-FILE":{"ERRORS":[{"ERROR-CODE":"State","ERROR-DESC":"State must be proper specified"}]}}
```
- Provider documentation: `Integration Document CIR PROV2 -Sync - V2.26.pdf` (project reference doc).

### Digitap PAN
- Purpose: PAN identity verification and address pull.
- Reference guide: `backend/docs/DIGITAP_PAN_INTEGRATION.md`
- URL: `https://svc.digitap.ai/validation/kyc/v1/pan_details`
- Used by: `verifyPanWithDigitap()`
- Key headers:
  - `Authorization: <DIGITAP_PAN_AUTHORIZATION>`
  - `Content-Type: application/json`
- Sample cURL:
```bash
curl --location "https://svc.digitap.ai/validation/kyc/v1/pan_details" \
  --header "Authorization: <DIGITAP_PAN_AUTHORIZATION>" \
  --header "Content-Type: application/json" \
  --data-raw '{
    "client_ref_num":"9999999999-1773313544225",
    "pan":"BRFPS5653E"
  }'
```
- Minimal success response (example):
```json
{"http_response_code":200,"result_code":101,"result":{"pan":"BRFPS5653E","fullname":"RAHUL SHARMA"}}
```
- Minimal failure response (example):
```json
{"http_response_code":200,"result_code":102}
```

### Signzy
- Purpose: Bank account verification + penny drop.
- Bank verification URL env: `SIGNZY_BANK_VERIFICATION_URL`
- Penny drop URL env: `SIGNZY_PENNY_DROP_URL`
- Key header:
  - `Authorization: <SIGNZY_BANK_VERIFICATION_AUTH_TOKEN>`
- Bank verification cURL:
```bash
curl --location "<SIGNZY_BANK_VERIFICATION_URL>" \
  --header "Authorization: <SIGNZY_BANK_VERIFICATION_AUTH_TOKEN>" \
  --header "Content-Type: application/json" \
  --data-raw '{
    "beneficiaryName":"RAVI",
    "beneficiaryAccount":"123456789012",
    "beneficiaryIFSC":"HDFC0001234"
  }'
```
- Penny drop cURL:
```bash
curl --location "<SIGNZY_PENNY_DROP_URL>" \
  --header "Authorization: <SIGNZY_BANK_VERIFICATION_AUTH_TOKEN>" \
  --header "Content-Type: application/json" \
  --data-raw '{
    "beneficiaryName":"RAVI",
    "beneficiaryAccount":"123456789012",
    "beneficiaryIFSC":"HDFC0001234"
  }'
```
- Minimal success response (example):
```json
{"success":true,"result":{"accountStatus":"VALID"}}
```
- Minimal failure response (example):
```json
{"success":false,"message":"Invalid account details"}
```

### SendClean / SMTP
- Purpose: Send OTP email and sanction email.
- Delivery order: SMTP preferred, SendClean API fallback.
- SMTP envs: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`
- SendClean fallback envs: `SENDCLEAN_API_URL` (default used in code: `https://api.us1-mta1.sendclean.net/v1.0/messages/sendMail`), `SENDCLEAN_OWNER_ID`, `SENDCLEAN_TOKEN`, `SENDCLEAN_SMTP_USER_NAME`, `SENDCLEAN_FROM_EMAIL`, `SENDCLEAN_FROM_NAME`
- Sample SendClean cURL:
```bash
curl --location "https://api.us1-mta1.sendclean.net/v1.0/messages/sendMail" \
  --header "Content-Type: application/json" \
  --data-raw '{
    "message":{
      "to":[{"email":"client@example.com","name":"Client","type":"to"}],
      "subject":"OTP Finncube",
      "text":"Your OTP from Finncube is 1234.",
      "html":"<div>Your OTP is <b>1234</b></div>",
      "from_email":"care@finncube.com",
      "from_name":"Finncube"
    },
    "owner_id":"<SENDCLEAN_OWNER_ID>",
    "token":"<SENDCLEAN_TOKEN>",
    "smtp_user_name":"<SENDCLEAN_SMTP_USER_NAME>"
  }'
```
- Minimal success response (example):
```json
{"status":"queued","message":"Mail queued"}
```
- Minimal failure response (example):
```json
{"status":"error","message":"Invalid token"}
```

### SMS Provider
- Purpose: Send mobile OTP SMS.
- URL env: `SMS_PROVIDER_URL` (default in code: `https://bulksmsplans.com/api/send_sms`)
- Method env: `SMS_PROVIDER_METHOD` (`POST`/`GET`)
- Common fields:
  - `api_id`
  - `api_password`
  - `sms_type`
  - `sms_encoding`
  - `sender`
  - `number`
  - `message`
- Sample cURL:
```bash
curl --location "https://bulksmsplans.com/api/send_sms" \
  --header "Content-Type: application/x-www-form-urlencoded" \
  --data-urlencode "api_id=<SMS_API_ID>" \
  --data-urlencode "api_password=<SMS_API_PASSWORD>" \
  --data-urlencode "sms_type=Transactional" \
  --data-urlencode "sms_encoding=text" \
  --data-urlencode "sender=<SMS_SENDER>" \
  --data-urlencode "number=919999999999" \
  --data-urlencode "message=Dear customer your otp for login to Finncube kiosk is 1234"
```
- Minimal success response (provider-dependent example):
```json
{"status":"success"}
```
- Minimal failure response (provider-dependent example):
```json
{"status":"failed","message":"Authentication failed"}
```

---

## 4) Quick Route Map (Method + Path)

```text
GET    /
GET    /api/health
POST   /api/record-lead
GET    /api/user-data
POST   /api/signup
POST   /api/send-otp
POST   /api/send-email-otp
POST   /api/verify-email-otp
POST   /api/login
POST   /api/check-eligibility
GET    /api/credit-bureau-report/:id
POST   /api/loan-journey/initiate
POST   /api/verify-bank-account
POST   /api/penny-drop
POST   /api/loan-journey/send-sanction-email
POST   /api/apply-loan
POST   /api/upload-document
GET    /api/view-image
GET    /api/uploads/:filename
```
