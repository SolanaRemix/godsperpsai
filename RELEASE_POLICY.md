# GODS PERPS AI — Release & Branch Protection Policy

Because this AI Studio workspace is standalone (no `.git` remote connected to `https://github.com/SolanaRemix/godsperpsai`), repository protection settings must be applied directly in GitHub after pushing the verified commit.

## Required Branch Protection Rules (`main`)
1. **Require a pull request before merging** (minimum 1 approving review; dismiss stale reviews on new commits).
2. **Require status checks to pass before merging**:
   - `GODS PERPS AI CI / verify` (runs `bun install --frozen-lockfile`, `bun run lint`, `bun run test`, `bun run build`).
3. **Require branches to be up to date before merging**.
4. **Do not allow bypassing the above settings** (enforce for administrators).
5. **Block force pushes and branch deletions**.

## Release Workflow Policy
- `.github/workflows/release.yml` is strictly manual (`workflow_dispatch`) and refuses to run unless `confirm_mainnet_locked == true`.
- Release tags (`v1.0.x`) certify **Paper Trading & Monitoring** until all 12 release gates in `ACCEPTANCE_EVIDENCE.md` are independently verified and the owner explicitly authorizes Mainnet.
- Never merge automatically; never commit `data/` runtime state, `backups/`, or `.env` files.
