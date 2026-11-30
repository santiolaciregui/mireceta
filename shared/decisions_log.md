# Decisions Log

| Timestamp | Agent | Decision | Notes |
|---|---|---|---|
| 2026-09-08T10:30:00-03:00 | PM | Roadmap + specs completed for Mi Receta alerts | 1 milestone, 1 story; DevOps Required: NO |
| 2026-09-08T11:00:00-03:00 | Developer | Implemented tasks T-001 through T-005 | Reused tenant notification settings; exact Meta template and language; alert lifecycle prevents repeats; included Mercado Pago transitions |
| 2026-09-08T11:20:00-03:00 | QA | Approved US-001 | 7/7 tests passed; 80.74% overall tested-file line coverage; typecheck and production build passed |
| 2026-09-15T14:48:06-03:00 | PM | Added US-002 specification for horizontal mobile loading methods | 1 incremental story; DevOps Required: NO; user-approved mockup |
| 2026-09-15T14:50:00-03:00 | Developer | Implemented tasks T-001 through T-003 for US-002 | Three-column mobile selector with compact labels and preserved desktop layout; lint, build and 26 tests passed |
| 2026-09-15T14:52:00-03:00 | QA | Approved US-002 | Static responsive review, diff check, typecheck, production build and 26/26 existing tests passed; frontend coverage tooling is not configured |
| 2026-09-16T00:00:00-03:00 | PM | Added US-003 specification for PAMI pricing correction | 1 incremental story; DevOps Required: NO; PAMI follows the standard insurance pricing path |
| 2026-09-16T00:10:00-03:00 | Developer | Implemented tasks T-001 through T-004 for US-003 | Removed PAMI-only exemption from backend, checkout and payment views; added pricing regression tests; lint, build and 37 tests passed |
| 2026-09-16T00:20:00-03:00 | QA | Approved US-003 | PAMI, IOMA and explicit bonification tests passed; pricing service line coverage 90.36%; lint, build and static PAMI exemption scan passed |
| 2026-09-16T12:00:00-03:00 | PM | Added US-004 specification for collaborator payment editing | 1 incremental story; DevOps Required: NO; provider operations and receipt replacement are out of scope |
| 2026-09-16T12:20:00-03:00 | Developer | Implemented tasks T-001 through T-005 for US-004 | Added collaborator-only inline editing, backend normalization and audit logging; 45 tests, typecheck and production build passed |
| 2026-09-16T12:35:00-03:00 | QA | Approved US-004 | 45/45 tests passed; payment validation module has 98.92% line coverage; typecheck, build and diff check passed |
| 2026-09-16T12:40:00-03:00 | Cost Controller | Completed US-004 cost review | Estimated cost ~$0.14; budget status green; DevOps not used |
| 2026-09-16T13:00:00-03:00 | PM | Added US-005 specification for a right-side medication cart | 1 incremental story; responsive two-column desktop layout; DevOps Required: NO |
| 2026-09-16T13:15:00-03:00 | Developer | Implemented tasks T-001 through T-003 for US-005 | Desktop two-column layout with sticky cart; mobile guided order is load, review cart, continue; existing handlers and IDs preserved |
| 2026-09-16T13:25:00-03:00 | QA | Approved US-005 | 45/45 tests, coverage, typecheck, production build and diff check passed; authenticated visual QA remains external |
| 2026-09-16T13:30:00-03:00 | Cost Controller | Completed US-005 cost review | Estimated incremental cost ~$0.09; budget status green; DevOps not used |
| 2026-09-16T14:00:00-03:00 | PM | Added US-006 specification for chronological conversation ordering | 1 incremental story; effective activity unifies messages, WhatsApp interaction and request creation; DevOps Required: NO |
| 2026-09-16T14:15:00-03:00 | Developer | Implemented tasks T-001 through T-005 for US-006 | Shared timestamp utility; backend and both inbox modes now sort by effective latest activity; 49 tests, typecheck, build and diff check passed |
| 2026-09-16T14:25:00-03:00 | QA | Approved US-006 | 49/49 tests passed; ordering utility has 100% line/function coverage; typecheck, production build and diff check passed |
| 2026-09-16T14:30:00-03:00 | Cost Controller | Completed US-006 cost review | Estimated incremental cost ~$0.12; budget status green; DevOps not used |
| 2026-09-16T15:00:00-03:00 | PM | Added US-007 specification for chronological order inboxes | 1 incremental story; newest created order first with visible time; DevOps Required: NO |
| 2026-09-16T15:10:00-03:00 | Developer | Implemented tasks T-001 through T-004 for US-007 | Shared immutable inbox ordering and date-time formatting utility; all DoctorDashboard filters reuse the corrected list |
| 2026-09-16T15:20:00-03:00 | QA | Approved US-007 | 54/54 tests passed; order inbox utility has 100% coverage; typecheck, build and diff check passed |
| 2026-09-16T15:25:00-03:00 | Cost Controller | Completed US-007 cost review | Estimated incremental cost ~$0.10; budget status green; DevOps not used |
| 2026-09-17T00:00:00-03:00 | PM | Added US-008 specification for multiple recipes per request | Incremental story with legacy compatibility and per-file downloads; DevOps Required: NO |
| 2026-09-17T00:20:00-03:00 | Developer | Implemented tasks T-001 through T-005 for US-008 | Multiple accumulated uploads, legacy-compatible persistence, indexed public downloads, patient actions and regression tests |
| 2026-09-17T00:35:00-03:00 | QA | Approved US-008 | 77/77 tests, typecheck, production build and diff check passed; new normalization modules have 94-100% line coverage |
| 2026-09-17T00:40:00-03:00 | Cost Controller | Completed US-008 cost review | Estimated cost ~$0.25; budget status green; DevOps not used |
| 2026-09-17T10:20:00-03:00 | PM | Added US-009 specification for resilient Mercado Pago synchronization | Provider-verified, idempotent transitions; existing records remain untouched |
| 2026-09-17T10:24:00-03:00 | DevOps | Added production scheduling configuration for US-009 | Daily Vercel cron plus documented `MP_WEBHOOK_SECRET` and `CRON_SECRET`; no deployment or real secrets |
| 2026-09-17T10:34:00-03:00 | Developer | Implemented tasks T-001 through T-005 for US-009 | Shared reconciliation policy, webhook/return/manual/cron paths, bounded frontend retries and regression tests |
| 2026-09-17T10:40:00-03:00 | QA | Approved US-009 | 88/88 tests passed; reconciliation module 96.47% line coverage; typecheck, build and diff check passed |
| 2026-09-17T10:42:00-03:00 | Cost Controller | Completed US-009 cost review | Estimated cost ~$0.23; budget status green; deployment and live provider verification remain pending |

| 2026-10-14 | Developer / QA | US-010: shared inbox routing and audited payment-to-review transition | 222 tests pass; routing coverage 100%; overall 78.82%; lint/build pass; no live DB/deploy. |

| 2026-10-15 | Developer | US-011: preserve cancellation history and complete patient categories | No production writes, migration or deploy; atomic cancellation; focused tests pass |
| 2026-10-15 | QA/Orchestrator | US-011 validated | 300 tests; lint/build/diff pass; conditional global coverage 79.47%, changed helpers 100%; accepted without unrelated coverage expansion; production unchanged |

| 2026-10-15 | Developer | US-012 T-001/T-002/T-003 | Approved consulta_medica_imagen template with dynamic IMAGE header, es_AR default, strict failure handling; preserve active chat media across summary polling. 314 tests, TypeScript/build/diff checks pass. No production operations. |

| 2026-10-21 | Developer | US-013: persistent order/payment diagnostic traces | Existing auditlogs, sanitized client claims and server evidence, per-form/session/previous-attempt correlation, lightweight ownership checks. 366 tests; line coverage 81.57%; TypeScript/build/diff pass. No production writes/deploy or independent QA. |

| 2026-10-21 | Developer | US-014 exact checkout continuation | Independent small browser journal + Web Locks; exact authenticated request lookup; no similarity reuse; explicit review/new-request actions; checkout ownership/state/provider checks; conditional atomic payment updates preserve concurrent medical changes. Existing historical requests untouched. |
| 2026-10-21 | Local validation | US-014: 393/393 tests; TypeScript/build/diff pass | Tested-file line coverage 82.87%; no independent reviewer, browser QA or deployment. See docs/checkout-continuation.md. |

| 2026-10-29 | PM | US-015: especificación de analítica propia y Excel por períodos | Visitas estimadas, tiempo activo, intento exacto, hechos de negocio, cohortes y cobertura. Solo documentación; sin implementación, cambios de BD ni despliegue. Se conserva project_state.json de US-014. |

| 2026-10-29 | Developer / DevOps | US-015 T-001 through T-007 implemented locally | First-party capture, separate MongoDB collections, scoped tokens/quotas, passive business facts, resumable reconciliation, cohort metrics, admin UI and ExcelJS export. Flags default off; no production operations. |
| 2026-10-29 | Local validation | US-015: 489/489 tests, 85.20% Node overall line coverage, TypeScript/build/diff checks passed | AnalyticsView inspected with synthetic responses on desktop/mobile; real API persistence/provider/cron and independent QA not performed. See docs/web-analytics-validation.md. |

| 2026-11-10 | Developer | US-016 first request promotion implemented and locally validated | Approved plan; existing Express/Mongoose/React stack; atomic Order consumption with partial unique tenant/account index; default off; unsafe historical provider links require review; 541 tests pass; production activation pending. |

| 2026-11-10 | Validation | Added 28 promotion regression tests; 569/569 passing | Actual React summary markup, authenticated API failure paths, admin enable/disable and index failures, claim races, and provider persisted-amount checks. No new dependencies or real payments. |

| 2026-11-10 | Developer | Added configurable inclusive Argentina desde/hasta dates | Backward-compatible start default/preservation; server interval validation, future scheduling, 11 additional tests (580 total), synthetic admin native-input save verified; remains off and undeployed. |

| 2026-11-10 | Deployment | User explicitly authorized public GitHub main push and Vercel production | cfd418a; Vercel success; production frontend matches local asset; health 200 and database connected; promotion config requires authentication (401); no promotion activation, private patient edits or real payments. |

| 2026-11-10 | Deployment | Embedded first-request bonus inside medication fee card; removed separate new-form card | 582 tests pass; 57e6615 deployed successfully in Vercel. No new browser screenshot due runtime initialization failure. |

| 2026-11-17 | PM | US-017: use actual WhatsApp dispatch snapshots across patient chat paths | Existing architecture; no DevOps, dependencies or historical rewrites. |

| 2026-11-17 | Developer | US-017 implemented in existing application: Meta text snapshots, all patient dispatch callers, WABA configuration | 39 new unit tests; 621/621 pass, coverage 87.56%, types/build/diff pass. No independent review, live provider writes, commit or deployment. |
