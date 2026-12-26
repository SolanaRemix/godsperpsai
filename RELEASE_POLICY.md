# GODS PERPS AI — Release & Branch Protection Policy

Because this AI Studio workspace is standalone (no `.git` remote connected to `https://github.com/SolanaRemix/godsperpsai`), repository protection settings must be applied directly in GitHub after pushing the verified commit.

## Required Branch Protection Rules (`main`)
1. **Require a pull request before merging** (minimum 1 approving review; dismiss stale reviews on new commits).
2. **Require status checks to pass before merging**:
   - `GODS PERPS AI CI / verify` (runs `bun install --frozen-lockfile`, `bun run lint`, `bun run test`, `bun run build`).
3. **Require branches to be up to date before merging**.
4. **Do not allow bypassing the above settings** (enforce for administrators).
5. **Block force pushes and branch deletions**.

## Release Workflow Policy (PAPER vs Live Authorization)
- `.github/workflows/release.yml` is strictly manual (`workflow_dispatch`) and refuses to run unless `release_type == 'PAPER_CERTIFICATION'` and `confirm_mainnet_locked == true`.
- **PAPER Release Certification** (`v1.5.x` / `1.5.2` tags): verifies `package.json` version alignment, Docker runtime health/readiness (`version: "1.5.2"`, `mainnetLock: true`, `ready: true`), deterministic risk enforcement (`MAX_LEVERAGE = 5`, X250 disabled, `0.25%` / `0.50%` stop-loss-risk-first sizing), Smart Money provider integrity, and Cloud SQL schema readiness.
- **Live Trading Authorization**: completely separate governance gate requiring all release gates in `ACCEPTANCE_EVIDENCE.md`, live Cloud KMS provisioning (`GCP_KMS_KEY_RESOURCE`), external security review, verified dedicated RPC & isolated Devnet execution/reconciliation, and explicit owner authorization.
- Never merge automatically; never commit `data/` runtime state, `backups/`, or real `.env` secret files.
