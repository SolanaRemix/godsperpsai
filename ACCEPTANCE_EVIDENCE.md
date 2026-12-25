
---

## V1.4 Acceptance Evidence (2026-12-25)

1. **Live External Endpoint Verification**:
   - `GET https://perps-api.jup.ag/v1/market-stats?mint=So11111111111111111111111111111111111111112` -> HTTP 200 (live price & volume confirmed).
   - `POST https://api.devnet.solana.com` `getGenesisHash` -> `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG` (Devnet identity verified).
   - `POST https://api.mainnet-beta.solana.com` `getGenesisHash` -> `5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d` (Mainnet identity verified).
2. **Automated Test Suite (`bun run test`)**:
   - Suites 1–17 pass including Suite 17 (`17.1` owner bootstrap `gxqstudio@gmail.com`, email verification, password change/reset with `tokenVersion` revocation, sliding-window `429` rate limits; `17.2` `1h/4h/8h/24h` timed automation sessions and both `STOP_NEW_ENTRIES_MANAGE_OPEN` and `CLOSE_AT_EXPIRATION` policies; `17.3` `DATABASE_URL` parsing, non-destructive migration `006`, 34 expected tables, minimal `.env.example`, and zero Turnkey/Privy references).
3. **Production Build & Typecheck**:
   - `bun install --frozen-lockfile`, `bun run lint` (`tsc --noEmit`), and `bun run build` (`vite build`) verified clean.
4. **Mainnet Safety Gate**:
   - `MAINNET_EXECUTION_LOCK=true` remains active; `POST /api/mainnet/attempt-order` returns `HTTP 403`.
