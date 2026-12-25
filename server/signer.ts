import { AutopilotConfig, CapitalState } from './types.ts';

export interface SignerStatus {
  mode: 'ISOLATED_POLICY_GUARD';
  tradingWalletConfigured: boolean;
  tradingWalletPubkeyMasked: string | null;
  encryptedKeyRefConfigured: boolean;
  treasuryWalletExposed: false;
  browserPrivateKeysAllowed: false;
  revoked: boolean;
  dailySpendingLimitUsd: number;
  dailyNotionalUsedUsd: number;
  mainnetSigningAllowed: false;
  reason: string;
}

/**
 * Isolated Automation Signer Policy Guard.
 * - Never reads or stores private keys in browser code or logs.
 * - Never accesses treasury or admin wallets.
 * - Enforces spending limits and emergency revocation.
 * - Strictly refuses mainnet signing while MAINNET_EXECUTION_LOCK=true.
 */
export function getSignerStatus(
  config: AutopilotConfig,
  capital: CapitalState
): SignerStatus {
  const pubkey = (process.env.TRADING_SIGNER_PUBKEY ?? '').trim();
  const keyRef = (process.env.ENCRYPTED_SIGNER_KEYREF ?? '').trim();
  const masked =
    pubkey.length >= 10 ? `${pubkey.slice(0, 4)}…${pubkey.slice(-4)}` : null;

  return {
    mode: 'ISOLATED_POLICY_GUARD',
    tradingWalletConfigured: Boolean(pubkey),
    tradingWalletPubkeyMasked: masked,
    encryptedKeyRefConfigured: Boolean(keyRef),
    treasuryWalletExposed: false,
    browserPrivateKeysAllowed: false,
    revoked: config.signerRevoked,
    dailySpendingLimitUsd: config.risk.dailySpendingLimitUsd,
    dailyNotionalUsedUsd: Number(capital.dailyNotionalUsedUsd.toFixed(2)),
    mainnetSigningAllowed: false,
    reason: config.signerRevoked
      ? 'Emergency signer revocation is active.'
      : !pubkey || !keyRef
      ? 'MAINNET_EXECUTION_LOCK is active and no dedicated KMS/HSM signer key reference is provisioned.'
      : 'MAINNET_EXECUTION_LOCK is active pending independent signer review and owner approval.',
  };
}

export function assertCanSignMainnet(
  config: AutopilotConfig,
  notionalUsd: number,
  dailyUsedUsd: number
): { allowed: false; reason: string } {
  // Always blocked by master release gate lock
  if (config.signerRevoked) {
    return {
      allowed: false,
      reason: 'BLOCKED: Isolated signer authority is revoked.',
    };
  }
  if (dailyUsedUsd + notionalUsd > config.risk.dailySpendingLimitUsd) {
    return {
      allowed: false,
      reason: 'BLOCKED: Request exceeds isolated signer daily spending limit.',
    };
  }
  return {
    allowed: false,
    reason:
      'BLOCKED: MAINNET_EXECUTION_LOCK is active. All real-order requests are blocked until all 12 release gates are verified and explicit owner approval is granted.',
  };
}
