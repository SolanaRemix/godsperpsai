
---

## V1.4 Account Security & Timed Automation Endpoints

All authentication routes are protected by sliding-window rate limiting (returning `HTTP 429` with `Retry-After` when exceeded).

### Account Security
- `POST /api/auth/claim-owner` — First-run bootstrap defaulting to `gxqstudio@gmail.com` (strong password required, never hardcoded; locks permanently after claim).
- `POST /api/auth/register` — Self-service `USER` registration with optional `email` (blocks reserved `gxqstudio@gmail.com`).
- `POST /api/auth/password/change` — Authenticated password rotation; increments `tokenVersion` to immediately invalidate all older sessions and returns a fresh Bearer token.
- `POST /api/auth/sessions/revoke-all` — Authenticated global session revocation (`tokenVersion++`).
- `POST /api/auth/password/reset-request` — Issues a 15-minute single-use SHA-256-hashed reset token (`LOCAL_DEV_PREVIEW` in non-production, `SMTP_REQUIRED` in production).
- `POST /api/auth/password/reset-confirm` — Consumes reset token, updates password, and increments `tokenVersion`.
- `POST /api/auth/email/request-verification` — Issues a 6-digit SHA-256-hashed email verification code.
- `POST /api/auth/email/verify` — Marks account email verified on matching code.

### Timed Automation Sessions (1h / 4h / 8h / 24h)
- `POST /api/automation/session/start` — Body: `{ durationHours: 1 | 4 | 8 | 24, directionMode: 'LONG' | 'SHORT' | 'BOTH', expirationPolicy: 'CLOSE_AT_EXPIRATION' | 'STOP_NEW_ENTRIES_MANAGE_OPEN', maxNotionalUsd?: number (<=10000), maxLeverage?: number (<=5) }`.
- `POST /api/automation/session/stop` — Manually ends the active timed automation session and pauses new entries.
- `PATCH /api/automation/session/policy` — Updates the active session expiration policy safely in flight.
- `GET /api/state` — Now includes `automationSession` (`id`, `durationHours`, `directionMode`, `expirationPolicy`, `status`, `startedAt`, `expiresAt`, `tradeCount`, `sessionPnlUsd`) and `auth.defaultOwnerEmail`.
