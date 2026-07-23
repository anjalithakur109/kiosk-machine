# Multi-Bank Disbursement — Setup 1 (IDFC) + Setup 2 (ICICI)

**Design:** ek simple env switch. `BANK_TRANSFER_PROVIDER=IDFC` ya `ICICI` — bas. Ek waqt pe ek hi bank active. Koi automatic failover nahi (wajah section 4 mein).

**Status:** plumbing ban chuki hai aur test ho chuki hai. ICICI adapter structurally complete hai par **uska wire format abhi unverified hai** — spec pack ke bina likha gaya. Details section 6 mein.

---

## 1. Kaise switch karna hai

```bash
# backend/.env
BANK_TRANSFER_PROVIDER=IDFC     # Setup 1 (aaj live)
# BANK_TRANSFER_PROVIDER=ICICI  # Setup 2
```

Backend restart. Route, DB, UI — kuch nahi badalta.

---

## 2. Code structure

```
backend/services/
  bankTransferService.js              facade — provider chunta hai, API same rakhta hai
  bankTransfer/
    shared.js                         helpers: HTTP, AES, mTLS agent, status mapping, validation
    idfcProvider.js                   Setup 1 — JWT/OAuth2 + AES-CBC (logic unchanged)
    iciciProvider.js                  Setup 2 — Composite Payment + RSA/AES envelope
```

Facade ka exported API **bilkul pehle jaisa** hai, isliye [loanRoutes.js:4066](backend/routes/loanRoutes.js#L4066) aur dono debug scripts bina badle chalte hain:

```js
{ isEnabled, getProvider, getActiveProvider, initiateBankTransfer, fetchTransferStatus,
  generateIdfcJwtAssertion, exchangeBearerToken, encryptRequestPayload, decryptRequestPayload }
```

Har provider same shape deta hai — `key`, `isConfigured()`, `listMissingConfig()`, `ensureConfigured()`, `initiate()`, `fetchStatus()`.

---

## 3. Idempotency reference

`shared.buildDeterministicReference()` ab provider-aware hai, **par IDFC ka hash input jaan-boojh kar purana hi rakha hai**:

```js
const hashInput = prefix === 'IDFC'
  ? `${loanId}|${amount}|${account}|${ifsc}`              // legacy — mat badlo
  : `${prefix}|${loanId}|${amount}|${account}|${ifsc}`
```

Isse pehle se issue ho chuke IDFC references **byte-identical** rehte hain, to bank ka duplicate guard is refactor ke aar-paar kaam karta rehta hai. Verify kiya gaya hai (section 7).

ICICI ko `ICICI-<loanId>-<hash>` milta hai — deterministic, par IDFC se alag.

---

## 4. Failover kyun nahi hai

Jaan-boojh kar chhoda hai. Agar ek transfer bank ko de diya gaya aur uska status `PROCESSING`/`SUSPECTED`/`UNKNOWN` hai, to use doosre bank pe dobara bhejna **double-credit** hai. Aise cases sirf status enquiry se resolve hone chahiye, retry se nahi.

Agar aage chal ke failover chahiye hi, to woh **sirf** in cases mein safe hai: connect/TLS error, token exchange fail, ya request bhejne **se pehle** ka timeout. Uske liye pehle reconciliation job chahiye (section 8).

---

## 5. DB change

`loan_journeys` mein naya column — `bank_transfer_provider VARCHAR(16) NULL`, [server.js:5861](backend/server.js#L5861) pe `ensureTableColumn` se auto-apply hota hai (baaki columns ka wahi pattern).

Zaroori isliye hai: jis din switch karoge, kuch loans `PROCESSING` mein padi hongi. Unka status poochne ke liye pata hona chahiye ki woh txn **kis bank ne** liya tha — aaj ki env value se nahi. `markLoanAsDisbursed` ab ise populate karta hai ([loanRoutes.js:1792](backend/routes/loanRoutes.js#L1792)).

---

## 6. ⚠️ ICICI adapter — enable karne se pehle padho

Adapter [iciciProvider.js](backend/services/bankTransfer/iciciProvider.js) **ICICI spec pack ke bina** likha gaya hai. Envelope aur field names ICICI ke usual Composite Payment shape pe based hain, par **verified nahi hain**.

Sab spec-dependent cheez do functions mein isolated hai:
- `buildCompositePaymentRequest()` — inner business payload ke field names
- `buildRequestEnvelope()` — outer encrypted envelope ke field names

Crypto khud standard hai aur sahi implement hai (AES-256-CBC payload + RSA-encrypted session key). Sirf JSON key names confirm karne hain.

**Safety guard:** `initiate()` tab tak refuse karta hai jab tak `ICICI_SPEC_VERIFIED=true` na ho. Ye isliye ki galat payload = real paisa galat jagah. UAT mein ek successful transfer ke baad hi ye flag on karo.

Env template: [.env.icici.example](backend/.env.icici.example)

---

## 7. Verification jo ho chuki hai

| Check | Result |
|---|---|
| IDFC reference parity (pre vs post refactor, 3 samples) | ✅ byte-identical |
| ICICI reference deterministic + IDFC se alag | ✅ |
| Env switch IDFC ↔ ICICI | ✅ |
| Unknown provider pe clear throw | ✅ |
| IDFC AES encrypt→decrypt round-trip | ✅ |
| IDFC JWT assertion (RS256 + kid) | ✅ |
| Disabled path → `SKIPPED` | ✅ |
| ICICI guard बिना `SPEC_VERIFIED` block karta hai | ✅ |
| ICICI missing-config reporting | ✅ |

**Live bank call jaan-boojh kar nahi ki gayi** — `BANK_TRANSFER_ENABLED=true` hai aur base URL production hai (`ent.api.idfcfirstbank.com`), to `scripts/test-bank-transfer.js` asli ₹1 transfer bhej deta. Woh aap khud chalao jab test karna ho.

---

## 8. Jo abhi bhi pending hai

**Blocking (procurement, code nahi):**
1. **4096-bit CA-signed client certificate** — sabse lamba lead time. Maujooda `*.finncube.com` cert kaam nahi karega: 2048-bit hai, aur uska EKU sirf `TLS Web Server Authentication` hai (client auth chahiye).
2. **Static public IP** + ICICI whitelist form.
3. **ICICI API spec / Postman + UAT creds** — iske bina section 6 ka guard nahi hat sakta.

**Code side:**
4. **`PROCESSING` gap** — [loanRoutes.js:4085](backend/routes/loanRoutes.js#L4085) pe `markLoanAsDisbursed()` 202 response se *pehle* chalta hai, matlab bank ke confirm kiye bina loan `DISBURSED` ho jaata hai. Ye is refactor se pehle se hai aur alag se theek karna chahiye — `PROCESSING` pe stage `DISBURSEMENT_IN_PROGRESS` rahe, final mark reconciliation job kare.
5. **Reconciliation job** — `PENDING/PROCESSING/UNKNOWN` rows ke liye periodic status poll. `fetchTransferStatus()` dono providers pe ready hai, caller nahi hai.
6. **IDFC mTLS paths** — `.env` mein teen paths set hain par teeno files missing hain. Ab startup pe warning aati hai, par decide karo: files daalni hain ya paths hata dene hain.

---

## 9. ICICI se confirm karne wali cheezein

**Wire format (section 6 unblock karne ke liye — highest priority)**
1. Composite Payment request ka exact JSON — envelope aur inner payload dono, sample ke saath.
2. Encryption: RSA padding PKCS#1 v1.5 hai ya OAEP? OAEP hai to hashing algo kya?
3. Response envelope ka structure — encrypted aata hai? key names kya?
4. Idempotency field ka naam, max length, charset. Duplicate bhejne pe kya response?
5. Status/enquiry API — same envelope pattern? Webhook callback milta hai ya sirf polling?

**Security / infra**
6. Certificate: kaunse CAs accepted? CSR format? Renewal process aur downtime?
7. IP whitelist — CIDR range chalega? Change ka TAT?

**Operations**
8. Mode priority kaise pass hote hain — preferred modes ka array, ya ek fixed mode per call?
9. IMPS suspected/unknown ke liye recommended retry timing.
10. Rate limits, NEFT/RTGS cut-off windows, holiday calendar.
11. Failed txn reversal TAT aur reconciliation file format.

**Commercials**
12. ₹25,000 setup — one-time per entity ya per environment (UAT alag)?
13. Failed transaction pe charge lagta hai ya sirf successful pe?
14. Monthly minimum / maintenance charge?

---

## 10. Commercials (shared sheet se)

| Item | Charge |
|---|---|
| One-time setup | ₹25,000 |
| IMPS & UPI — txn ≤ ₹1,000 | ₹1.50 |
| IMPS & UPI — ₹1,000 < txn ≤ ₹25,000 | ₹2.50 |
| IMPS & UPI — txn > ₹25,000 | ₹6.50 |
| NEFT / RTGS | **Free** |
| Penny drop | ₹1.50 |

NEFT/RTGS free hona sabse bada lever hai. Par kiosk disbursement mein customer samne khada hota hai, isliye default IMPS hi rakha hai (`ICICI_DEFAULT_TRANSFER_MODE=IMPS`). Mode per-call override ho sakta hai — `initiateBankTransfer({ transferMode: 'NEFT' })`.

**Comparison abhi adhoora hai:** IDFC ke per-txn charges kahin documented nahi mile. Woh nikalne ke baad hi decide ho sakta hai ki kaunsa bank primary rehna chahiye.

**Penny drop alag decision hai** — aaj Signzy se ho raha hai ([bankVerificationRoutes.js:541](backend/routes/bankVerificationRoutes.js#L541)) 15-din cooldown cache ke saath. ICICI ₹1.50 pe de raha hai; compare karna ho to alag ticket banao, disbursement provider se isko mat milao.
