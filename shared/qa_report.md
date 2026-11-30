# US-013 — Local validation report
Date: 2026-10-21
Verdict: Local checks pass; no independent QA review performed.

- 366/366 tests passed with npm run test:cov (mocked services/providers, no live database/server).
- Overall tested-file line coverage: 81.57%; orderFlowAudit.ts: 100%; orderFlowTrace.ts: 98.67%.
- TypeScript (npm run lint), production build and git diff --check passed. Build retains the existing large JavaScript chunk warning.
- Verified bounded and redacted contexts, authenticated user/tenant scoping, access-only ownership projection, previous-attempt correlation, storage/transport failure isolation, bounded sync retries, webhook signature rejection evidence and failed payment writes.
- New diagnostics use the existing auditlogs collection; no schema/index migration or historical mutation.
- Runtime deployment, browser lifecycle QA against the deployed application, and actual database persistence remain unverified.
- Generic role skill expectations for NestJS/output/Jest do not apply to this requested existing React/Express repair. Existing npm scripts were used.


# US-014 — Exact checkout continuation: local validation
Date: 2026-10-21
Verdict: Local checks pass; no independent QA reviewer or manual browser validation.

- `npm run test:cov`: 393/393 unit tests pass. Overall tested-file line coverage 82.87%; checkoutAccess.ts 100%; checkoutAttempt.ts 95.45%.
- `npm run lint`, `npm run build`, and `git diff --check` pass. Build retains the existing large JavaScript chunk warning.
- New tests cover durable identity across reload/retry, concurrent callers with a serialized lock, lost creation response, lookup/storage/lock failures, tenant/user isolation, changed data, deliberate new requests, exact-ID lookup access, ownership, payable state boundaries, approved/processing provider payments, provider lookup failure and conditional updates rejecting concurrent clinical/payment changes.
- The browser UI itself is not exercised by these unit tests. Post-deployment sandbox validation is documented in docs/checkout-continuation.md. No production/database/provider writes, real charges, deployment or historical duplicate cancellation were performed in this implementation turn.
- No dependencies or database/schema/index migrations. Scope is the existing React/Express application; generic NestJS/output scaffolding is inapplicable. The prior US-013 report and previous worktree changes were preserved.


# US-017 — WhatsApp template text in conversations
Date: 2026-11-17
Status: implemented and locally validated; not deployed or independently reviewed.

## Behavior
- The WhatsApp adapter returns an immutable text snapshot of the final accepted payload. Direct text and webhook bodies retain their exact text. Templates are read from Meta by the configured WABA and matched by the exact final name and language, including retry outcomes. Header/body/footer text and button labels are rendered with the sent parameters.
- First emissions (IOMA, PAMI, PDFs, external links), updated-file notifications, resends, staff conversations, legacy order messages, rejections and inbound audio replies persist that snapshot. Patient and order copies share one message ID to avoid duplicate display. Existing attachments and sender attribution remain intact. Web-only patient chat keeps its existing behavior.
- The notification log also records the accepted content. No authentication codes or administrative alerts are newly inserted into patient conversations. Historical conversations are not rewritten.
- Missing WABA, denied reads, timeouts, unknown template formats, unmatched language or unresolved parameters yield an explicit template-content-unavailable marker, never a local template copy presented as Meta's text. Template lookup has a three-second timeout and does not turn a successful send into a failure.
- Failed patient dispatches have an explicit failure prefix; mixed-channel resend summaries name only channels that succeeded. Provider acceptance is not evidence of WhatsApp delivery or reading.

## Configuration
In Notifications → Adaptadores → WhatsApp, set **ID de cuenta de WhatsApp Business (WABA)**; alternatively set `WHATSAPP_BUSINESS_ACCOUNT_ID` on the server. The same configured access token must be authorized to read that account's templates (`whatsapp_business_management`). Sending permission alone does not establish template-read permission. The existing phone-number ID remains the sender ID.

Meta reference: https://developers.facebook.com/docs/graph-api/reference/whats-app-business-account/message_templates/

## Validation
- `npm run test:cov`: 621/621 tests passed, zero failures. Overall tested-file line coverage: 87.56%; new WhatsAppMessageText.ts: 100% lines, 94.87% branches.
- `npm run lint`, `npm run build`, and `git diff --check`: passed. Existing large JavaScript bundle warning remains.
- Added 39 mocked unit tests across two files: exact Meta rendering and retries, unavailable/error paths, notification logs, single-copy patient/order persistence, emissions by prescription type, updates, resends, rejection, Mongoose subdocuments, attachments, direct text, email-only and partial channel failures, and inbound audio replies.
- All Meta requests in these tests were simulated. No real WhatsApp messages, production deployment, database writes or historical patient-message changes were performed. The new configuration field was type/build validated; no manual browser visual check or live Meta permission check was performed.
- No new dependencies or infrastructure. Generic skill instructions for NestJS/output/Jest do not apply to this existing React/Express repair. Local validation is not independent QA approval.
