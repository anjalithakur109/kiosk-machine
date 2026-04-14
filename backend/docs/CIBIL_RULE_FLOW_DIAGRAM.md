# CIBIL Rule Flow Diagram

This diagram is based on the current active rule sources:

- `backend/businessRules/finncubeRuleEngine.v2.json`
- `backend/businessRules/eligibilityRuleEngine.js`

It describes the end-to-end client journey and the score-based decisioning used during `/api/check-eligibility`.

Note:
- `Finncube v2` is the current default engine.
- If v2 returns `INSUFFICIENT_DATA` and `BRE_V2_FALLBACK_TO_LEGACY=true`, the system can fall back to `legacy_v1`.
- Some older docs in the repo describe older thresholds. This diagram follows the active JSON rule schema, not stale prose summaries.

## Data Flow Diagram (DFD)

This DFD is derived from the live `/api/check-eligibility` flow in:

- `backend/routes/eligibilityRoutes.js`
- `backend/businessRules/eligibilityRuleEngine.js`
- `backend/businessRules/finncubeRuleEngine.v2.json`
- `backend/server.js`

### Level 0 Context DFD

```mermaid
flowchart LR
    U[Customer / Frontend] -->|PAN, mobile, aadhaar, userId| P0[/api/check-eligibility]
    P0 -->|eligibility result, offer, underwriting signals| U

    P0 -->|PAN verification request| EXT1[Digitap PAN Service]
    EXT1 -->|PAN verification response| P0

    P0 -->|bureau request| EXT2[CRIF High Mark]
    EXT2 -->|credit report / score / bureau signals| P0

    P0 -->|salary & bank signal queries| EXT3[CAMS / AA Webhook DB]
    EXT3 -->|salary credits / AA signals| P0

    P0 -->|read / write| D1[(PAN Details)]
    P0 -->|read / write| D2[(Credit Bureau Checks)]
    P0 -->|write| D3[(Eligibility Checks)]
    P0 -->|read| D4[(BRE Rule Settings)]
    P0 -->|read| D5[(BRE Pass Overrides)]
    P0 -->|write| D6[(Offer Decision Audit Logs)]
    P0 -->|read| D7[(PAN Blacklist)]
```

### Level 1 Eligibility Decision DFD

```mermaid
flowchart TD
    U[Customer / Frontend] -->|PAN, mobile, aadhaar, userId| P1[1. Capture eligibility request]
    P1 --> P2[2. Validate PAN and blacklist status]
    D7[(PAN Blacklist)] --> P2
    D1[(PAN Details)] --> P2
    P2 -->|PAN lookup if missing locally| EXT1[Digitap PAN Service]
    EXT1 -->|verified PAN profile| P2

    P2 --> P3[3. Fetch bureau report]
    P3 --> D2[(Credit Bureau Checks)]
    P3 -->|cache miss -> bureau inquiry| EXT2[CRIF High Mark]
    EXT2 -->|credit score, tradelines, report| P3
    P3 -->|store bureau result| D2
    P3 -->|store score snapshot| D3[(Eligibility Checks)]

    P3 --> P4[4. Collect AA / salary signals]
    EXT3[CAMS / AA Webhook DB] --> P4

    P4 --> P5[5. Build underwriting snapshot]
    P5 --> P6[6. Read BRE config and active pass overrides]
    D4[(BRE Rule Settings)] --> P6
    D5[(BRE Pass Overrides)] --> P6

    P6 --> P7[7. Evaluate eligibility engine]
    P7 --> P7A[Finncube v2 segment match and mandatory rules]
    P7A --> P7B[Amount policy resolution]
    P7B --> P7C[Normalize final offer decision]

    P7C -->|approved / declined / insufficient data| P8[8. Audit decision]
    P5 --> P8
    P8 --> D6[(Offer Decision Audit Logs)]

    P7C -->|offerRule, offeredAmount, cibil, underwritingSignals| U
```

### DFD Reading Notes

- The main process is the Express route `POST /api/check-eligibility`.
- `Credit Bureau Checks` acts as both a cache and a persistent bureau-report store.
- `Eligibility Checks` stores the basic score snapshot, while `Offer Decision Audit Logs` stores the richer final decision payload.
- `CAMS / AA Webhook DB` is used to derive salary-credit and bounce signals that feed the underwriting snapshot.
- `BRE Pass Overrides` can alter either the underwriting inputs or the final decision before the response is returned.

## Client Journey + Rule Decision Flow

```mermaid
flowchart TD
    A[Client starts journey] --> B[Mobile + PAN verification]
    B --> C[Offer Details shown]
    C --> D[Account Aggregator / bank validation]
    D --> E[Loan Details selected]
    E --> F[Run /api/check-eligibility]

    F --> G{Engine version}
    G -->|finncube_v2| H[Build underwriting snapshot]
    G -->|legacy_v1| Z1[Use legacy score offer rules]

    H --> H1[Derive score + salary + bureau + AA signals]
    H1 --> I{CIBIL segment match}

    I -->|No score / new to credit| NTC
    I -->|510 to 599| SB
    I -->|600 to 700| PR
    I -->|Above 700| SP
    I -->|No segment| R0[Decline: NO_SEGMENT_MATCH]

    NTC[NTC_10K] --> NTC1{Mandatory rules}
    NTC1 -->|AA salary verified AND monthly salary >= 25000| NTC2[Approve fixed 10000]
    NTC1 -->|Fail or missing data| NTC3[Decline / Insufficient Data]

    SB[CIBIL_510_599] --> SB1{Mandatory rules}
    SB1 -->|Income path AA or CRIF fallback| SB2{Salary >= 25000?}
    SB2 -->|Yes| SB3{No settlement/default in last 3 months and overdue <= 5000?}
    SB2 -->|No| SB7[Decline / Insufficient Data]
    SB3 -->|Yes| SB4[Amount = 40% of monthly salary]
    SB4 --> SB5[Cap at 20000]
    SB5 --> SB6[Approve]
    SB3 -->|No| SB7

    PR[CIBIL_600_700] --> PR1{Mandatory rules}
    PR1 -->|Income path AA or CRIF fallback| PR2{Recent PL >= 20000 in last 3 months?}
    PR2 -->|Yes| PR3{Total borrowing in last 24 months >= 50000?}
    PR2 -->|No| PR9[Decline / Insufficient Data]
    PR3 -->|Yes| PR4{Overdue <= 5000, DPD <= 5, no write-off/default/settlement, AA bounce checks pass?}
    PR3 -->|No| PR9
    PR4 -->|Yes| PR5[Evaluate amount methods]
    PR4 -->|No| PR9
    PR5 --> PR5A[AA salary method: 40% of total salary, cap 50000]
    PR5 --> PR5B[Bureau payday average method]
    PR5 --> PR5C[AA small credits average method]
    PR5 --> PR5D[Net surplus income estimate method]
    PR5A --> PR6[Pick lowest positive eligible amount]
    PR5B --> PR6
    PR5C --> PR6
    PR5D --> PR6
    PR6 --> PR7{Any eligible amount found?}
    PR7 -->|Yes| PR8[Approve up to 50000]
    PR7 -->|No| PR9

    SP[CIBIL_GT_700] --> SP1{Mandatory rules}
    SP1 -->|Income path AA or CRIF fallback| SP2{Monthly salary >= 25000?}
    SP2 -->|Yes| SP3{No settlement in last 3 years and salary source is AA or CRIF?}
    SP2 -->|No| SP8[Decline / Insufficient Data]
    SP3 -->|Yes| SP4[Evaluate amount methods]
    SP3 -->|No| SP8
    SP4 --> SP4A[40% of total salary, cap 80000]
    SP4 --> SP4B[Bureau estimated loan amount, cap 80000]
    SP4A --> SP5[Pick lowest positive eligible amount]
    SP4B --> SP5
    SP5 --> SP6{Any eligible amount found?}
    SP6 -->|Yes| SP7[Approve up to 80000]
    SP6 -->|No| SP8

    NTC2 --> J[Offer returned to frontend]
    SB6 --> J
    PR8 --> J
    SP7 --> J
    R0 --> J0[No offer returned]
    NTC3 --> J0
    SB7 --> J0
    PR9 --> J0
    SP8 --> J0

    J --> K[E-Aadhaar verification]
    K --> L[Selfie KYC + face match]
    L --> M[Loan Summary]
    M --> N[Sanction + eSign]
    N --> O[Penny drop]
    O --> P[Disbursement]

    H --> FB{v2 result = INSUFFICIENT_DATA and legacy fallback enabled?}
    FB -->|Yes| Z1
    FB -->|No| I

    Z1 --> Z2{Legacy score path}
    Z2 -->|High tier: large auto/personal loan >= 500000 OR score > 700, plus clean repayment checks| Z3[Offer 50000]
    Z2 -->|Score >= 700| Z4[Offer 40000]
    Z2 -->|650 to 699| Z5[Offer 40000]
    Z2 -->|600 to 649| Z6[Offer 30000]
    Z2 -->|510 to 599 or score unavailable| Z7[Offer 10000]
    Z2 -->|Below 510| Z8[Offer 10000]
    Z2 -->|Age above limit| Z9[Decline]
    Z3 --> J
    Z4 --> J
    Z5 --> J
    Z6 --> J
    Z7 --> J
    Z8 --> J
    Z9 --> J0
```

## Rule Summary By Score Band

| Score band | Segment code | Core gate | Amount logic | Max amount |
|---|---|---|---|---:|
| No score / new to credit | `NTC_10K` | AA salary verified and monthly salary `>= 25000` | Fixed amount | `10000` |
| `510-599` | `CIBIL_510_599` | Salary path valid, salary `>= 25000`, no recent settlement/default, overdue controlled | `40%` of salary, capped | `20000` |
| `600-700` | `CIBIL_600_700` | Income path valid, bureau hygiene checks, bounce checks, repayment quality checks | Lowest eligible amount across 4 methods | `50000` |
| `>700` | `CIBIL_GT_700` | Income path valid, salary `>= 25000`, no settlement in 3 years, valid salary source | Lowest eligible amount across 2 methods | `80000` |

## Important Stage Mapping

The rule engine itself decides the offer at the eligibility stage, but the full client journey continues through these product stages:

1. Mobile and PAN verification
2. Offer Details
3. Account Aggregator
4. Loan Details
5. E-Aadhaar Verification
6. Selfie KYC
7. Loan Summary
8. Sanction / eSign
9. Penny Drop
10. Disbursement

## Practical Reading

- A higher CIBIL score does not automatically approve the client.
- `600-700` and `>700` both still depend on income-path validation and hygiene rules.
- Missing underwriting inputs can produce `INSUFFICIENT_DATA` instead of an approval.
- If fallback is enabled, legacy logic may still approve a client when v2 cannot finish evaluation.
