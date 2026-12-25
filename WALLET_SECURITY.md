
---

## V1.4 Explicit Custodial Disclosure & Ceiling Sync

- **Custodial Disclosure**: Because autonomous trading signs Jupiter Perps transactions on the server by decrypting the `AES-256-GCM` encrypted `TRADING_AUTHORITY` keypair inside the backend runtime, this wallet architecture is **custodial encrypted hot-wallet signing** and must never be misrepresented as trustless hardware self-custody.
- **Capital Allocation Ceiling**: Explicit per-wallet Autopilot allocation ceiling synced to `$10,000` (`MAX_NOTIONAL_USD = 10000`, `MAX_LEVERAGE = 5`, `X250_ENABLED = false`), never exceeding available wallet equity or risk budgets.
- **Deposit Verification**: Inline and modal scannable ISO/IEC 18004 QR codes render each user's isolated `PRIMARY_OWNER` deposit address; deposits require finalized on-chain verification and verified SPL mint/decimals checks.
