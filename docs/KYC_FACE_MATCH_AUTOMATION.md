# KYC face match: server-side check, auto-clear and retry (17 Oct 2026)

## What was wrong

- Every loan created from the build served at web.finncube.com (an older fork without the
  face-match call) reached the KYC review queue as "face match never completed": 21 of 22 held
  loans had no `face_match_logs` row at all and no kiosk id. The server only ever compared faces
  when the client asked it to.
- The e-Aadhaar lookup took the newest row even when it had no photo, so "Aadhaar image missing"
  holds appeared for customers whose earlier row of the same Aadhaar carried the photo.
- Only a matched selfie was promoted to the customer's profile, so held loans had no selfie for a
  reviewer to look at either.

## What runs now

`backend/services/faceMatchService.js` owns the comparison; three callers share it.

| Caller | When | Outcome |
|---|---|---|
| `POST /api/face-match/selfie-vs-aadhaar` (kiosk) | selfie step | unchanged responses |
| `POST /api/loan-journey/initiate` | every loan | reuses a MATCHED row from the last 24 h, else compares the selfie on the request itself; no client can skip it |
| Retry scheduler (every `FACE_MATCH_RETRY_INTERVAL_MINUTES`, default 10) and `POST /api/admin/kyc-face-match/retry` | loans held as `FACE_MATCH_NOT_CONFIRMED` | compares with the profile photo, the newest logged selfie or the newest `temp/<mobile>/` upload |

Decisions:

- MATCHED with similarity ≥ `FACE_MATCH_AUTO_CLEAR_THRESHOLD` (default 80) and no other open
  reason → `kyc_review_status = CLEARED`, `kyc_review_reason = FACE_MATCH_AUTO_CLEARED`,
  `kyc_reviewed_by = auto-face-match`; `face_match_score` / `face_verified_at` filled on the journey.
- MATCHED below the auto-clear bar → stays with the reviewer, score visible.
- MISMATCH → stays held, reason relabelled `FACE_MISMATCH`.
- No selfie, no Aadhaar photo, provider error → unchanged; every attempt is logged in
  `face_match_logs` with `request_payload.source` = `kiosk`, `loan-initiate` or `kyc-retry`.
- The Aadhaar row used is the newest one of the same Aadhaar (last 4 digits) that has a photo.

Env (backend): `FACE_MATCH_ENABLED`, `FACE_MATCH_SIMILARITY_THRESHOLD` (50), `FACE_MATCH_AUTO_CLEAR_THRESHOLD` (80),
`FACE_MATCH_RETRY_ENABLED` (true), `FACE_MATCH_RETRY_INTERVAL_MINUTES` (10).

Tests: `node scripts/test-face-match-service.js`.

## Still to do

- Serve the current build at web.finncube.com (or redirect it to app.finncube.com). Until then
  loans from that origin arrive without a kiosk id and without a kiosk-side face match; the
  server-side check now covers them, but only if the request carries a selfie URL.
- Admin panel (kiosk-backend): a "Re-run face match" button calling the admin retry route, and
  showing the selfie / Aadhaar photo from the latest `face_match_logs` row.
