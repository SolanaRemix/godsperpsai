import crypto from 'node:crypto';
import { NetworkMode } from './types.ts';

export const DEFAULT_SOLANA_DEVNET_RPC_URL = 'https://api.devnet.solana.com';
export const DEFAULT_SOLANA_MAINNET_RPC_URL = 'https://api.mainnet-beta.solana.com';
export const DEFAULT_JUPITER_PERPS_API_ORIGIN = 'https://perps-api.jup.ag';

/**
 * Authoritative Solana cluster genesis hashes used to verify actual RPC network identity
 * before any simulation or transaction submission (prevents cross-cluster misconfiguration).
 */
export const SOLANA_GENESIS_HASHES: Record<'MAINNET' | 'DEVNET', string> = {
  MAINNET: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  DEVNET: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
};

export type EnvItemStatus =
  | 'CONFIGURED'
  | 'PUBLIC_DEFAULT'
  | 'OPTIONAL_UNSET'
  | 'REQUIRED_FOR_LIVE_MISSING'
  | 'INVALID';

export interface EnvConfigItem {
  key: string;
  group: 'CORE' | 'NETWORK' | 'SIGNER' | 'DATABASE' | 'OPTIONAL';
  status: EnvItemStatus;
  requiredFor: string;
  effectiveValueMasked: string | null;
  note: string;
}

export interface ResolvedRpcEndpoint {
  network: 'DEVNET' | 'MAINNET';
  url: string;
  source: 'ENV' | 'PUBLIC_DEFAULT';
  masked: string;
  valid: boolean;
  error: string | null;
}

export interface EnvValidationReport {
  nodeEnv: string;
  port: number;
  activeNetworkRequested: NetworkMode;
  activeNetworkEffective: NetworkMode;
  mainnetExecutionLock: true;
  mainnetUnlockAttempted: boolean;
  jupiterPerpsApiOrigin: string;
  jupiterPerpsApiBase: string;
  solanaMainnetRpc: ResolvedRpcEndpoint;
  solanaDevnetRpc: ResolvedRpcEndpoint;
  geminiConfigured: boolean;
  solanaMainnetRpcConfigured: boolean;
  solanaDevnetRpcConfigured: boolean;
  mainnetWalletConfigured: boolean;
  devnetWalletConfigured: boolean;
  kmsKeyRefConfigured: boolean;
  postgresConfigured: boolean;
  postgresPartialConfig: boolean;
  sqlPort: number;
  sqlPortValid: boolean;
  sqlSsl: boolean;
  ownerPasscodeEnvConfigured: boolean;
  discordConfigured: boolean;
  telegramConfigured: boolean;
  paperReady: boolean;
  items: EnvConfigItem[];
  warnings: string[];
}

export function isNonPlaceholder(val: string | undefined, placeholder?: string): boolean {
  const trimmed = (val ?? '').trim();
  if (!trimmed) return false;
  if (placeholder && trimmed === placeholder) return false;
  return true;
}

export function parseSqlPort(raw: string | undefined): { port: number; valid: boolean; isDefault: boolean } {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return { port: 5432, valid: true, isDefault: true };
  if (!/^\d{1,5}$/.test(trimmed)) return { port: 5432, valid: false, isDefault: false };
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return { port: 5432, valid: false, isDefault: false };
  return { port: n, valid: true, isDefault: false };
}

export function parseSqlSsl(raw: string | undefined): { ssl: boolean; valid: boolean; isDefault: boolean } {
  const trimmed = (raw ?? '').trim().toLowerCase();
  if (!trimmed) return { ssl: false, valid: true, isDefault: true };
  if (trimmed === 'true' || trimmed === '1') return { ssl: true, valid: true, isDefault: false };
  if (trimmed === 'false' || trimmed === '0') return { ssl: false, valid: true, isDefault: false };
  return { ssl: false, valid: false, isDefault: false };
}

export function resolveNetworkRpcUrl(
  network: 'DEVNET' | 'MAINNET',
  overrideUrl?: string
): ResolvedRpcEndpoint {
  const envRaw = (
    overrideUrl !== undefined
      ? overrideUrl
      : network === 'DEVNET'
      ? process.env.SOLANA_DEVNET_RPC_URL
      : process.env.SOLANA_RPC_URL
  )?.trim() ?? '';

  const fallback =
    network === 'DEVNET' ? DEFAULT_SOLANA_DEVNET_RPC_URL : DEFAULT_SOLANA_MAINNET_RPC_URL;

  if (!envRaw) {
    return {
      network,
      url: fallback,
      source: 'PUBLIC_DEFAULT',
      masked: maskUrl(fallback, fallback),
      valid: true,
      error: null,
    };
  }

  try {
    const parsed = new URL(envRaw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return {
        network,
        url: '',
        source: 'ENV',
        masked: 'Invalid URL scheme',
        valid: false,
        error: `${network === 'DEVNET' ? 'SOLANA_DEVNET_RPC_URL' : 'SOLANA_RPC_URL'} must use https:// (or http:// for localhost).`,
      };
    }
    if (
      parsed.protocol === 'http:' &&
      parsed.hostname !== 'localhost' &&
      parsed.hostname !== '127.0.0.1'
    ) {
      return {
        network,
        url: '',
        source: 'ENV',
        masked: 'Insecure HTTP RPC blocked',
        valid: false,
        error: `${network === 'DEVNET' ? 'SOLANA_DEVNET_RPC_URL' : 'SOLANA_RPC_URL'} must use HTTPS for remote endpoints.`,
      };
    }
    return {
      network,
      url: envRaw,
      source: 'ENV',
      masked: maskUrl(envRaw, envRaw),
      valid: true,
      error: null,
    };
  } catch {
    return {
      network,
      url: '',
      source: 'ENV',
      masked: 'Invalid URL format',
      valid: false,
      error: `${network === 'DEVNET' ? 'SOLANA_DEVNET_RPC_URL' : 'SOLANA_RPC_URL'} is not a valid URL.`,
    };
  }
}

export function resolveJupiterPerpsApiBase(override?: string): {
  origin: string;
  base: string;
  source: 'ENV' | 'PUBLIC_DEFAULT';
  valid: boolean;
  error: string | null;
} {
  const raw = (override !== undefined ? override : process.env.JUPITER_PERPS_API_URL)?.trim() ?? '';
  if (!raw) {
    return {
      origin: DEFAULT_JUPITER_PERPS_API_ORIGIN,
      base: `${DEFAULT_JUPITER_PERPS_API_ORIGIN}/v1`,
      source: 'PUBLIC_DEFAULT',
      valid: true,
      error: null,
    };
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') {
      return {
        origin: DEFAULT_JUPITER_PERPS_API_ORIGIN,
        base: `${DEFAULT_JUPITER_PERPS_API_ORIGIN}/v1`,
        source: 'ENV',
        valid: false,
        error: 'JUPITER_PERPS_API_URL must use HTTPS.',
      };
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    const base =
      cleanPath === '/v1' || cleanPath.endsWith('/v1')
        ? `${parsed.origin}${cleanPath}`
        : `${parsed.origin}${cleanPath}/v1`;
    return {
      origin: parsed.origin,
      base,
      source: 'ENV',
      valid: true,
      error: null,
    };
  } catch {
    return {
      origin: DEFAULT_JUPITER_PERPS_API_ORIGIN,
      base: `${DEFAULT_JUPITER_PERPS_API_ORIGIN}/v1`,
      source: 'ENV',
      valid: false,
      error: 'JUPITER_PERPS_API_URL is not a valid URL.',
    };
  }
}

export function resolveActiveNetworkEnv(): {
  requested: NetworkMode;
  effective: NetworkMode;
  invalidRaw: string | null;
} {
  const raw = (process.env.ACTIVE_NETWORK ?? '').trim().toUpperCase();
  if (!raw || raw === 'PAPER') {
    return { requested: 'PAPER', effective: 'PAPER', invalidRaw: null };
  }
  if (raw === 'DEVNET') {
    return { requested: 'DEVNET', effective: 'DEVNET', invalidRaw: null };
  }
  if (raw === 'MAINNET') {
    // MAINNET_EXECUTION_LOCK strictly refuses automatic MAINNET startup
    return { requested: 'MAINNET', effective: 'PAPER', invalidRaw: null };
  }
  return { requested: 'PAPER', effective: 'PAPER', invalidRaw: raw };
}

export function validateEnvironment(): EnvValidationReport {
  const nodeEnv = process.env.NODE_ENV || 'development';
  const port = Number(process.env.PORT || 3000);
  const warnings: string[] = [];

  const activeNet = resolveActiveNetworkEnv();
  const mainnetLockRaw = (process.env.MAINNET_EXECUTION_LOCK ?? '').trim().toLowerCase();
  const mainnetUnlockAttempted = mainnetLockRaw === 'false' || mainnetLockRaw === '0';

  const jupApi = resolveJupiterPerpsApiBase();
  const solanaMainnetRpc = resolveNetworkRpcUrl('MAINNET');
  const solanaDevnetRpc = resolveNetworkRpcUrl('DEVNET');

  const geminiConfigured = isNonPlaceholder(process.env.GEMINI_API_KEY, 'MY_GEMINI_API_KEY');
  const solanaMainnetRpcConfigured = isNonPlaceholder(process.env.SOLANA_RPC_URL);
  const solanaDevnetRpcConfigured = isNonPlaceholder(process.env.SOLANA_DEVNET_RPC_URL);
  const mainnetWalletConfigured = isNonPlaceholder(process.env.TRADING_SIGNER_PUBKEY);
  const devnetWalletConfigured = isNonPlaceholder(process.env.DEVNET_SIGNER_PUBKEY);
  const kmsKeyRefConfigured = isNonPlaceholder(process.env.ENCRYPTED_SIGNER_KEYREF);

  const databaseUrlRaw = (process.env.DATABASE_URL ?? '').trim();
  const databaseUrlValid = /^postgres(ql)?:\/\//i.test(databaseUrlRaw);
  const databaseUrlInvalid = Boolean(databaseUrlRaw) && !databaseUrlValid;
  const sqlHostSet = isNonPlaceholder(process.env.SQL_HOST);
  const sqlUserSet = isNonPlaceholder(process.env.SQL_USER);
  const sqlPassSet = isNonPlaceholder(process.env.SQL_PASSWORD);
  const sqlDbSet = isNonPlaceholder(process.env.SQL_DB_NAME);
  const sqlSetCount = [sqlHostSet, sqlUserSet, sqlPassSet, sqlDbSet].filter(Boolean).length;
  const postgresConfigured = databaseUrlValid || sqlSetCount === 4;
  const postgresPartialConfig = databaseUrlInvalid || (!databaseUrlValid && sqlSetCount > 0 && sqlSetCount < 4);

  const portParsed = parseSqlPort(process.env.SQL_PORT);
  const sslParsed = parseSqlSsl(process.env.SQL_SSL);

  const ownerPasscodeEnvConfigured = isNonPlaceholder(process.env.GODS_OWNER_PASSCODE);
  const discordConfigured = isNonPlaceholder(process.env.DISCORD_WEBHOOK_URL);
  const telegramBotSet = isNonPlaceholder(process.env.TELEGRAM_BOT_TOKEN);
  const telegramChatSet = isNonPlaceholder(process.env.TELEGRAM_CHAT_ID);
  const telegramConfigured = telegramBotSet && telegramChatSet;

  if (mainnetUnlockAttempted) {
    warnings.push(
      'MAINNET_EXECUTION_LOCK=false ignored — lock remains strictly enforced (true) until all 12 release gates pass and explicit owner sign-off is recorded.'
    );
  }
  if (activeNet.requested === 'MAINNET') {
    warnings.push(
      'ACTIVE_NETWORK=MAINNET refused while MAINNET_EXECUTION_LOCK=true — starting safely in PAPER mode.'
    );
  }
  if (activeNet.invalidRaw) {
    warnings.push(`ACTIVE_NETWORK="${activeNet.invalidRaw}" unrecognized — defaulting to PAPER.`);
  }
  if (!jupApi.valid && jupApi.error) {
    warnings.push(`${jupApi.error} Falling back to ${DEFAULT_JUPITER_PERPS_API_ORIGIN}/v1.`);
  }
  if (!solanaMainnetRpc.valid && solanaMainnetRpc.error) {
    warnings.push(solanaMainnetRpc.error);
  }
  if (!solanaDevnetRpc.valid && solanaDevnetRpc.error) {
    warnings.push(solanaDevnetRpc.error);
  }
  if (!geminiConfigured) {
    warnings.push('GEMINI_API_KEY unset (optional) — AI Engine operates in DETERMINISTIC_ONLY mode.');
  }
  if (!solanaDevnetRpcConfigured) {
    warnings.push(`SOLANA_DEVNET_RPC_URL unset — using free public Devnet RPC (${DEFAULT_SOLANA_DEVNET_RPC_URL}) for read-only checks.`);
  }
  if (!solanaMainnetRpcConfigured) {
    warnings.push(`SOLANA_RPC_URL unset — using free public Mainnet RPC (${DEFAULT_SOLANA_MAINNET_RPC_URL}) for read-only checks.`);
  }
  if (!kmsKeyRefConfigured || !mainnetWalletConfigured) {
    warnings.push('KMS/HSM signer or TRADING_SIGNER_PUBKEY unset — not needed for PAPER; required before any live Mainnet execution.');
  }
  if (postgresPartialConfig) {
    warnings.push('Incomplete PostgreSQL SQL_* configuration — set all of SQL_HOST, SQL_USER, SQL_PASSWORD, SQL_DB_NAME or leave all unset to use JSON WAL.');
  } else if (!postgresConfigured) {
    warnings.push('PostgreSQL SQL_* credentials unset (optional for PAPER) — running durable atomic JSON WAL store (data/gods-perps-state.json).');
  }
  if (!portParsed.valid) {
    warnings.push('SQL_PORT is invalid (expected integer 1..65535); defaulting to 5432.');
  }
  if (!sslParsed.valid) {
    warnings.push('SQL_SSL is invalid (expected true/false); defaulting to false.');
  }
  if (!ownerPasscodeEnvConfigured) {
    warnings.push('GODS_OWNER_PASSCODE unset — first-run inline owner setup claim flow is enabled.');
  }
  if (telegramBotSet !== telegramChatSet) {
    warnings.push('Telegram alerting partially configured — set both TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID or leave both unset.');
  }

  const items: EnvConfigItem[] = [
    {
      key: 'MAINNET_EXECUTION_LOCK',
      group: 'CORE',
      status: mainnetUnlockAttempted ? 'INVALID' : 'CONFIGURED',
      requiredFor: 'Safety lock (always enforced)',
      effectiveValueMasked: 'true (immutable lock)',
      note: mainnetUnlockAttempted
        ? 'Override ignored; real Mainnet execution remains locked.'
        : 'Prevents any real-money Mainnet transaction signing or execution.',
    },
    {
      key: 'ACTIVE_NETWORK',
      group: 'CORE',
      status: activeNet.invalidRaw || activeNet.requested === 'MAINNET' ? 'INVALID' : activeNet.effective === 'PAPER' && !process.env.ACTIVE_NETWORK ? 'PUBLIC_DEFAULT' : 'CONFIGURED',
      requiredFor: 'PAPER / DEVNET / MAINNET selector',
      effectiveValueMasked: activeNet.effective,
      note:
        activeNet.requested === 'MAINNET'
          ? 'MAINNET refused while lock is active; staying on PAPER.'
          : 'Server-authoritative active network (defaults to PAPER).',
    },
    {
      key: 'JUPITER_PERPS_API_URL',
      group: 'NETWORK',
      status: !jupApi.valid ? 'INVALID' : jupApi.source === 'ENV' ? 'CONFIGURED' : 'PUBLIC_DEFAULT',
      requiredFor: 'Live market stats, pool info & positions',
      effectiveValueMasked: jupApi.origin,
      note: 'Public Jupiter Perps API (free, no key required).',
    },
    {
      key: 'SOLANA_DEVNET_RPC_URL',
      group: 'NETWORK',
      status: !solanaDevnetRpc.valid ? 'INVALID' : solanaDevnetRpcConfigured ? 'CONFIGURED' : 'PUBLIC_DEFAULT',
      requiredFor: 'DEVNET read-only checks',
      effectiveValueMasked: solanaDevnetRpc.masked,
      note: 'Defaults to free public https://api.devnet.solana.com (cluster genesis validated).',
    },
    {
      key: 'SOLANA_RPC_URL',
      group: 'NETWORK',
      status: !solanaMainnetRpc.valid ? 'INVALID' : solanaMainnetRpcConfigured ? 'CONFIGURED' : 'PUBLIC_DEFAULT',
      requiredFor: 'MAINNET read-only checks (paid RPC recommended for live)',
      effectiveValueMasked: solanaMainnetRpc.masked,
      note: 'Defaults to free public https://api.mainnet-beta.solana.com (cluster genesis validated).',
    },
    {
      key: 'DEVNET_SIGNER_PUBKEY',
      group: 'SIGNER',
      status: devnetWalletConfigured ? 'CONFIGURED' : 'OPTIONAL_UNSET',
      requiredFor: 'DEVNET wallet readback (separate from Mainnet)',
      effectiveValueMasked: maskPubkey(process.env.DEVNET_SIGNER_PUBKEY),
      note: 'Not required for PAPER. Must never match TRADING_SIGNER_PUBKEY.',
    },
    {
      key: 'TRADING_SIGNER_PUBKEY',
      group: 'SIGNER',
      status: mainnetWalletConfigured ? 'CONFIGURED' : 'REQUIRED_FOR_LIVE_MISSING',
      requiredFor: 'Live MAINNET execution only',
      effectiveValueMasked: maskPubkey(process.env.TRADING_SIGNER_PUBKEY),
      note: 'Not required for PAPER. Dedicated isolated wallet pubkey (never treasury).',
    },
    {
      key: 'ENCRYPTED_SIGNER_KEYREF',
      group: 'SIGNER',
      status: kmsKeyRefConfigured ? 'CONFIGURED' : 'REQUIRED_FOR_LIVE_MISSING',
      requiredFor: 'Live MAINNET signing only',
      effectiveValueMasked: kmsKeyRefConfigured ? 'Configured (masked)' : null,
      note: 'Not required for PAPER. Optional KMS/HSM URI (AWS KMS, GCP KMS, HashiCorp Vault, or native-vault:*).',
    },
    {
      key: 'WALLET_MASTER_KEY',
      group: 'SIGNER',
      status: (process.env.WALLET_MASTER_KEY ?? '').trim().length >= 32 ? 'CONFIGURED' : 'OPTIONAL_UNSET',
      requiredFor: 'Native AES-256-GCM Smart Wallet Vault on DEVNET/MAINNET (NOT required for PAPER)',
      effectiveValueMasked: (process.env.WALLET_MASTER_KEY ?? '').trim() ? 'Configured (masked)' : null,
      note: 'Single 32-byte server encryption key (64-char hex or base64). Never auto-generated; never falls back to plaintext.',
    },
    {
      key: 'DATABASE_URL',
      group: 'DATABASE',
      status: postgresConfigured
        ? 'CONFIGURED'
        : postgresPartialConfig
        ? 'INVALID'
        : 'OPTIONAL_UNSET',
      requiredFor: 'Optional for PAPER (JSON WAL used); required for PostgreSQL production',
      effectiveValueMasked: databaseUrlValid
        ? 'DATABASE_URL configured (masked)'
        : postgresConfigured
        ? 'SQL_* configured (4/4)'
        : postgresPartialConfig
        ? databaseUrlInvalid
          ? 'Invalid DATABASE_URL scheme'
          : `Partial SQL_* (${sqlSetCount}/4)`
        : 'JSON_WAL fallback',
      note: postgresPartialConfig
        ? 'Provide a valid postgres:// DATABASE_URL or leave unset to use atomic JSON WAL.'
        : 'Not required for PAPER mode; atomic JSON WAL handles persistence cleanly.',
    },
    {
      key: 'SQL_PORT',
      group: 'DATABASE',
      status: !portParsed.valid ? 'INVALID' : portParsed.isDefault ? 'PUBLIC_DEFAULT' : 'CONFIGURED',
      requiredFor: 'Only when PostgreSQL is configured',
      effectiveValueMasked: String(portParsed.port),
      note: 'Optional; defaults to standard PostgreSQL port 5432.',
    },
    {
      key: 'SQL_SSL',
      group: 'DATABASE',
      status: !sslParsed.valid ? 'INVALID' : sslParsed.isDefault ? 'PUBLIC_DEFAULT' : 'CONFIGURED',
      requiredFor: 'Only when PostgreSQL is configured',
      effectiveValueMasked: String(sslParsed.ssl),
      note: 'Optional; defaults to false (set true for managed/remote TLS PostgreSQL).',
    },
    {
      key: 'GEMINI_API_KEY',
      group: 'OPTIONAL',
      status: geminiConfigured ? 'CONFIGURED' : 'OPTIONAL_UNSET',
      requiredFor: 'Optional hybrid AI commentary',
      effectiveValueMasked: geminiConfigured ? 'Configured (masked)' : null,
      note: 'Optional; PAPER mode runs fully deterministically without Gemini.',
    },
    {
      key: 'DISCORD_WEBHOOK_URL',
      group: 'OPTIONAL',
      status: discordConfigured ? 'CONFIGURED' : 'OPTIONAL_UNSET',
      requiredFor: 'Optional Discord alert webhook',
      effectiveValueMasked: discordConfigured ? 'Configured (masked)' : null,
      note: 'Optional; alerts skip gracefully when unset.',
    },
    {
      key: 'TELEGRAM_BOT_TOKEN / CHAT_ID',
      group: 'OPTIONAL',
      status: telegramConfigured
        ? 'CONFIGURED'
        : telegramBotSet !== telegramChatSet
        ? 'INVALID'
        : 'OPTIONAL_UNSET',
      requiredFor: 'Optional Telegram alert bot',
      effectiveValueMasked: telegramConfigured ? 'Configured (masked)' : telegramBotSet !== telegramChatSet ? 'Partial (1/2)' : null,
      note: 'Optional; both variables required only if enabling Telegram alerts.',
    },
    {
      key: 'GODS_OWNER_PASSCODE',
      group: 'OPTIONAL',
      status: ownerPasscodeEnvConfigured ? 'CONFIGURED' : 'OPTIONAL_UNSET',
      requiredFor: 'Optional pre-seeded Owner login',
      effectiveValueMasked: ownerPasscodeEnvConfigured ? 'Configured (masked)' : 'First-run claim enabled',
      note: 'If unset, inline one-time Owner setup claim flow protects mutation endpoints.',
    },
  ];

  // PAPER works out of the box without paid RPC, wallet, signer, DB, Gemini, or alert credentials
  const paperReady = jupApi.valid;

  return {
    nodeEnv,
    port,
    activeNetworkRequested: activeNet.requested,
    activeNetworkEffective: activeNet.effective,
    mainnetExecutionLock: true,
    mainnetUnlockAttempted,
    jupiterPerpsApiOrigin: jupApi.origin,
    jupiterPerpsApiBase: jupApi.base,
    solanaMainnetRpc,
    solanaDevnetRpc,
    geminiConfigured,
    solanaMainnetRpcConfigured,
    solanaDevnetRpcConfigured,
    mainnetWalletConfigured,
    devnetWalletConfigured,
    kmsKeyRefConfigured,
    postgresConfigured,
    postgresPartialConfig,
    sqlPort: portParsed.port,
    sqlPortValid: portParsed.valid,
    sqlSsl: sslParsed.ssl,
    ownerPasscodeEnvConfigured,
    discordConfigured,
    telegramConfigured,
    paperReady,
    items,
    warnings,
  };
}

export function maskUrl(raw: string | undefined, fallbackLabel: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return fallbackLabel;
  try {
    const u = new URL(trimmed);
    return `${u.protocol}//${u.host}${u.pathname !== '/' ? '/…' : ''}`;
  } catch {
    return 'Invalid URL format';
  }
}

export function maskPubkey(raw: string | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  if (trimmed.length < 10) return null;
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

// Structured JSON logger (never outputs secrets)
export function logStructured(
  level: 'info' | 'warn' | 'error',
  event: string,
  meta?: Record<string, unknown>
): void {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    service: 'gods-perps-ai',
    event,
    ...(meta ?? {}),
  });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

// Lazy ephemeral signing secret fallback if SESSION_SECRET is unset (never stored on disk)
let ephemeralSecret: string | null = null;
export function getSessionSecret(): string {
  const envVal = (process.env.SESSION_SECRET ?? '').trim();
  if (envVal.length >= 16) return envVal;
  if (!ephemeralSecret) {
    ephemeralSecret = crypto.randomBytes(32).toString('hex');
  }
  return ephemeralSecret;
}
