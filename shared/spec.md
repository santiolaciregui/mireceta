# US-017 — Match conversation text to the WhatsApp dispatch
Date: 2026-11-17. Authorized: user requests all cases.

Use the existing Express/Mongoose/React application and its existing file locations (not the generic skill output/NestJS scaffold). No new dependencies or infrastructure. Preserve unrelated working changes and all historical messages. No commits or deployment in this task.

For every existing patient conversation dispatch (staff chat, legacy order chat, first recipe emission, updated recipe notification, resend, rejection, and automated audio replies), persist the actual successful WhatsApp text. The shared adapter must report direct text or render the exact final Meta template name/language with the parameters actually sent, including header/body/footer/button labels. Resolve templates through the configured WABA and credential, bounded timeout, exact language/name, no invented local fallback text. If unavailable, preserve send success and display an explicit template-content-unavailable marker. Failed sends must not be described as successfully sent. Do not add authentication codes or staff alerts to patient conversations. Generic notifications still record the actual dispatch content in their notification log.

Keep existing attachment handling, sender attribution, tenant boundaries, delivery channels, and local chat behavior without WhatsApp. Avoid duplicated messages. Await emission dispatch before composing the persisted snapshot. Do not depend on a later read of a mutable Meta template to render historical conversations.

Tests: mocked Meta retrieval with positional/named parameters, header/footer/buttons, exact language after retries, direct-text fallback, missing WABA/permissions/timeouts/malformed or missing components; conversation persistence for all existing dispatch paths, no duplicate snapshots, failure and email-only behavior. Run existing unit suite, TypeScript and build. Record limitations honestly; no live messages or patient-data changes.

Configuration: expose the existing optional WABA businessAccountId credential in notification settings and document WHATSAPP_BUSINESS_ACCOUNT_ID. Missing ID or template-read permission produces an explicit unavailable marker; never blocks a successful send.
