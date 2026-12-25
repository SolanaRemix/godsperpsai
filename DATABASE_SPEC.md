# DATABASE_SPEC.md — Durable State & WAL Schema

Current runtime persistence uses an atomic file-backed write-ahead state store (`data/gods-perps-state.json`) implemented in `server/store.ts` via write-to-temp-file + `fs.renameSync`. On restart, the store reloads safely, forces `mainnetLock = true`, rolls daily UTC loss/notional buckets, increments `worker.restartCount`, reconciles open positions, and appends a recovery audit entry.

## Core Entities
- **`config` (`AutopilotConfig`)**: `status`, `requestedMode`, `directionMode`, `selectedAssets`, `useGeminiAnalysis`, `killSwitchActive`, `signerRevoked`, and nested `risk` (`RiskConfig`).
- **`capital` (`CapitalState`)**: `initialCapitalUsd`, `availableCollateralUsd`, `lockedCollateralUsd`, `realizedProfitTotalUsd`, `realizedProfitTodayUsd`, `unrealizedPnlUsd`, `totalFeesPaidUsd`, `peakEquityUsd`, `currentDrawdownPct`, `consecutiveLosses`, `cooldownUntil`, `dailyNotionalUsedUsd`.
- **`positions[]` (`Position`)**: `id`, `idempotencyKey`, `mode`, `asset`, `side`, `status`, `entryPrice`, `markPrice`, `sizeUsd`, `collateralUsd`, `leverage`, `liquidationPrice`, `stopLossPrice`, `takeProfitPrice`, `openFeeUsd`, `accumulatedBorrowFeeUsd`, `unrealizedPnlUsd`, `realizedPnlUsd`, `positionPda`, `openTxSignature` (`null` in paper mode), `onChainVerified`, `lifecycleState`.
- **`decisions[]` (`AIDecision`)**: Hybrid AI / deterministic decisions with full indicator rationale, risk verdict, rejection reasons, fees, liquidation estimate, and max permitted size.
- **`compoundingHistory[]` (`CompoundingEntry`)**: Strictly records positive verified realized profit splits (`reinvestedUsd` vs `reservedUsd`), never unrealized equity.
- **`auditLog[]` (`AuditEvent`)**: Append-only SHA-256 hash-chained log (`seq`, `prevHash`, `hash`, `category`, `severity`, `asset`, `message`, `data`).
- **`idempotencyKeys[]`**: Persistent processed order keys preventing duplicate execution across restarts.
- **`releaseGates[]`**: All 12 mandatory Mainnet Release Gates.

## Production Migration Note
For multi-region high-availability mainnet deployment, migrate the `PersistedState` collections directly to PostgreSQL (append-only `audit_events` trigger + unique index on `idempotency_key` + transactional row locks on `capital_state`).
