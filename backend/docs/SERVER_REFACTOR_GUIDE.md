# Server Refactor Guide

`backend/server.js` is currently about 14k lines, so splitting it should be done feature-by-feature instead of with one big rewrite.

## What Was Extracted First
- `backend/services/underwritingSignals.js`
- `backend/services/camsProfileService.js`
- `backend/services/crifService.js`
- `backend/services/bankVerificationService.js`
- `backend/routes/eligibilityRoutes.js`
- `backend/routes/loanRoutes.js`
- `backend/routes/webhookRoutes.js`
- `backend/routes/bankVerificationRoutes.js`
- `backend/routes/esignRoutes.js`
- `backend/routes/digilockerRoutes.js`
- `backend/routes/moneyoneRoutes.js`
- `backend/routes/voucherRoutes.js`
- `backend/routes/authRoutes.js`
- `backend/routes/adminRoutes.js`
- `backend/routes/supportRoutes.js`
- `backend/routes/mediaRoutes.js`
- `backend/services/rateLimitService.js`
- `backend/services/webhookSecurityService.js`
- `backend/services/providerClientService.js`
- `backend/services/smsService.js`
- `backend/services/emailService.js`
- `backend/services/esignService.js`

This service contains:
- CAMS salary inference from recent credits
- employer-pattern heuristics
- CRIF-to-underwriting field mapping

Reason for choosing this slice first:
- it is cohesive
- it has low route-surface impact
- it is already used by `/api/check-eligibility`
- it is easy to test without touching unrelated payment, auth, or webhook flows

## Safe Refactor Order
1. `services/underwritingSignals.js`
2. `services/camsProfileService.js`
3. `services/crifService.js`
4. `services/bankVerificationService.js`
5. `routes/eligibilityRoutes.js`
6. `routes/loanRoutes.js`
7. `routes/webhookRoutes.js`

## Refactor Rule
For each extraction:
- move one cohesive feature only
- keep existing request/response contracts unchanged
- inject DB/helpers when coupling is high
- run syntax validation after every move
- add a short file header explaining the feature purpose

## Feature Description Pattern
Every extracted file should begin with:
- what the feature does
- what inputs it expects
- what outputs it returns
- whether it is read-only, mutating, or route-facing

## Current Recommendation
Continue with:
- provider client extraction
- webhook security extraction
- SMS and email helper extraction

Do not start by splitting all routes at once. That would be higher risk than value.
