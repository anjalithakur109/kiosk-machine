# Remember

- The sanction-letter HTML is the source of truth for the customer-facing view.
- The PDF link should use `/api/loan-journey/sanction-letter/:loanId/download?token=...`.
- The HTML preview link should use `/api/loan-journey/sanction-letter/:loanId/view?token=...`.
- The PDF renderer depends on the Electron shell being started with the app.
- Aadhaar OTP eSign is currently optional in the journey and must never block the user from continuing to penny-drop/disbursement.
- If eSign fails, the journey should continue and the eSign can be completed later.
- Keep `New User` style placeholders out of stored customer names when PAN/CRIF data exists.
- Do not reintroduce plain-text fallback PDFs for sanctions if the HTML renderer is available.
