# ACCEPTANCE_EVIDENCE.md

## Verification Scope
Run automated tests locally with `npm test` (`tsx --test tests/engine.test.ts`), TypeScript check with `npm run lint`, and production build with `npm run build`.

## What Is Verified Automatically
- Deterministic risk engine blocks: kill switch, revoked signer, duplicate idempotency key, disabled asset, direction mismatch, stale prices, excess slippage, max open positions, averaging down / reopening before closure, confidence threshold, active cooldown, consecutive loss limit, max drawdown, max daily realized loss, X250 leverage without explicit opt-in, daily spending limit, and unsafe liquidation distance.
- Dynamic leverage caps scale inversely with Jupiter market position-size tiers.
- Anti-martingale sizing decreases collateral after consecutive losses instead of increasing it.
- Compounding history records **only** verified positive realized profits (never unrealized PnL).
- Mainnet lock strictly rejects live-order attempts and logs `MAINNET_BLOCKED` audit events.
- SHA-256 audit hash chain detects single-byte tampering.
- Restart recovery preserves open positions, equity, idempotency keys, and audit continuity while forcing `mainnetLock = true`.
- Secret redaction scrubs API keys and keypair-shaped strings from audit entries.

## What Remains Blocked (Not Claimed Verified)
- Real Solana Mainnet trade execution (strictly blocked by `MAINNET_EXECUTION_LOCK=true`).
- HSM/KMS signing key review and funded canary execution.
- Live on-chain TP/SL trigger order settlement on Jupiter Perpetuals.
- Merging or modifying `SolanaRemix/gods-perps` PR #2 (not accessible in this standalone template workspace).
