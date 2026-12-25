
---

## V1.4 Wallet Acceptance Addendum

- Confirmed zero Turnkey/Privy imports or env references across `server/`, `src/`, `server.ts`, and `.env.example`.
- Confirmed inline & enlarged scannable QR code rendering in `SmartWalletView.tsx` backed by pure ISO/IEC 18004 encoder (`src/lib/qr.ts`).
- Confirmed explicit custodial disclosure displayed in both Wallet Overview banner and Wallet Security panel.
- Confirmed `$10,000` explicit trading capital allocation cap (rejecting `$12,000+`) in Suite 16.2 and migration `006_v1_4_production_completion.sql`.


---

## V1.5 Wallet Custody Disclosure Evidence
- Verified via test `18.4`: `SmartWalletService.getUserWalletDashboard()` explicitly returns `custodyDisclosure.custodyModel = 'SERVER_ENCRYPTED_CUSTODIAL_VAULT'`, `pureSelfCustody = false`, `automatedTradingRestrictedFromWithdrawals = true`, and `userRecoveryExportSupported = true` on DEVNET/MAINNET (and `PAPER_SIMULATED` in PAPER mode).
- Automated trading authority remains strictly prohibited from withdrawals, transfers, or policy changes.
