import crypto from 'node:crypto';
import { getDetectedGcpRuntimeSync, getCloudKmsKeyResourceName, resolveWorkerRole } from './gcpKms.ts';
import { NetworkMode, NetworkPresetSpec } from './types.ts';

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

/**
 * Explicit 3-network operating presets shared by runtime, API status, and UI controls.
 */
export const NETWORK_PRESETS: Record<NetworkMode, NetworkPresetSpec> = {
  PAPER: {
    mode: 'PAPER',
    label: 'Paper',
    rpcDefault: DEFAULT_JUPITER_PERPS_API_ORIGIN,
    expectedGenesisHash: null,
    available: true,
    executionAllowed: true,
    walletIsolationRule:
      'Simulated ledger bucket only; zero real private keys or on-chain signing permitted.',
    requiredEnv: [],
    lockReason: null,
  },
  DEVNET: {
    mode: 'DEVNET',
    label: 'Devnet',
    rpcDefault: DEFAULT_SOLANA_DEVNET_RPC_URL,
    expectedGenesisHash: SOLANA_GENESIS_HASHES.DEVNET,
    available: true,
    executionAllowed: false,
    walletIsolationRule:
      'Dedicated DEVNET wallets only (separate from MAINNET); simulation requires verified Devnet genesis hash.',
    requiredEnv: ['GCP_KMS_KEY_RESOURCE or WALLET_MASTER_KEY'],
    lockReason: 'Simulation & program probe only unless Jupiter Perps is executable on Devnet.',
  },
  MAINNET: {
    mode: 'MAINNET',
    label: 'Mainnet',
    rpcDefault: DEFAULT_SOLANA_MAINNET_RPC_URL,
    expectedGenesisHash: SOLANA_GENESIS_HASHES.MAINNET,
    available: true,
    executionAllowed: true,
    walletIsolationRule:
      'Strictly isolated Mainnet custody & signing; Devnet wallets permanently forbidden.',
    requiredEnv: [
      'SOLANA_RPC_URL (or public Mainnet-Beta default)',
      'WALLET_MASTER_KEY or GCP_KMS_KEY_RESOURCE (for live signing)',
    ],
    lockReason: null,
  },
};

export type EnvItemStatus =
  | 'CONFIGURED'
  | 'PUBLIC_DEFAULT'
  | 'OPTIONAL_UNSET'
  | 'REQUIRED_FOR_LIVE_MISSING'
  | 'INVALID';

export type EnvSetupCategory =
  | 'AUTO_CONFIGURED'
  | 'PROVISIONING_REQUIRED'
  | 'MANUAL_OWNER_ACTION'
  | 'OPTIONAL'
  | 'NOT_REQUIRED';

export interface EnvConfigItem {
  key: string;
  group: 'CORE' | 'GCP' | 'NETWORK' | 'SIGNER' | 'DATABASE' | 'OPTIONAL';
  setupCategory: EnvSetupCategory;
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
  mainnetExecutionLock: boolean;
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
  storageMode: 'BROWSER_CACHE' | 'POSTGRES';
  autoStartAutomation: boolean;
  postgresConfigured: boolean;
  requirePostgres: boolean;
  postgresPartialConfig: boolean;
  sqlPort: number;
  sqlPortValid: boolean;
  sqlSsl: boolean;
  ownerPasscodeEnvConfigured: boolean;
  discordConfigured: boolean;
  telegramConfigured: boolean;
  paperReady: boolean;
  categoryCounts: Record<EnvSetupCategory, number>;
  items: EnvConfigItem[];
  warnings: string[];
}

export function resolveMainnetExecutionLock(): boolean {
  const raw = (process.env.MAINNET_EXECUTION_LOCK ?? '').trim().toLowerCase();
  return raw === 'true' || raw === '1';
}

export function resolveAutoStartAutomation(): boolean {
  const raw = (process.env.AUTO_START_AUTOMATION ?? '').trim().toLowerCase();
  if (raw === 'false' || raw === '0' || raw === 'off') return false;
  return true;
}

export function isPostgresEnabledByConfig(): boolean {
  const requirePg = (process.env.REQUIRE_POSTGRES ?? '').trim().toLowerCase() === 'true';
  if (requirePg) return true;
  const enablePg = (process.env.ENABLE_POSTGRES ?? '').trim().toLowerCase() === 'true';
  if (enablePg) return true;
  const storageMode = (process.env.STORAGE_MODE ?? '').trim().toUpperCase();
  return storageMode === 'POSTGRES';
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
  const envRaw =
    (overrideUrl !== undefined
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
    const locked = resolveMainnetExecutionLock();
    return { requested: 'MAINNET', effective: locked ? 'PAPER' : 'MAINNET', invalidRaw: null };
  }
  return { requested: 'PAPER', effective: 'PAPER', invalidRaw: raw };
}

export function validateEnvironment(): EnvValidationReport {
  const nodeEnv = process.env.NODE_ENV || 'development';
  const port = Number(process.env.PORT || 3000);
  const warnings: string[] = [];

  const gcpRuntime = getDetectedGcpRuntimeSync();
  const activeNet = resolveActiveNetworkEnv();
  const mainnetExecutionLock = resolveMainnetExecutionLock();
  const mainnetUnlockAttempted = !mainnetExecutionLock;

  const jupApi = resolveJupiterPerpsApiBase();
  const solanaMainnetRpc = resolveNetworkRpcUrl('MAINNET');
  const solanaDevnetRpc = resolveNetworkRpcUrl('DEVNET');

  const geminiConfigured = isNonPlaceholder(process.env.GEMINI_API_KEY, 'MY_GEMINI_API_KEY');
  const solanaMainnetRpcConfigured = isNonPlaceholder(process.env.SOLANA_RPC_URL);
  const solanaDevnetRpcConfigured = isNonPlaceholder(process.env.SOLANA_DEVNET_RPC_URL);
  const mainnetWalletConfigured = isNonPlaceholder(process.env.TRADING_SIGNER_PUBKEY);
  const devnetWalletConfigured = isNonPlaceholder(process.env.DEVNET_SIGNER_PUBKEY);
  const kmsKeyResource = getCloudKmsKeyResourceName();
  const kmsKeyRefConfigured = Boolean(kmsKeyResource) || isNonPlaceholder(process.env.ENCRYPTED_SIGNER_KEYREF);
  const walletMasterKeyConfigured = (process.env.WALLET_MASTER_KEY ?? '').trim().length >= 32;

  const gcpProjectDetected =
    (process.env.GOOGLE_CLOUD_PROJECT ?? '').trim() ||
    (process.env.FIREBASE_PROJECT_ID ?? '').trim() ||
    gcpRuntime.firebaseConfigProjectId ||
    gcpRuntime.metadataProjectId ||
    '';
  const gcpRegionDetected =
    (process.env.GCP_REGION ?? '').trim() || gcpRuntime.metadataRegion || 'us-west1';
  const firebaseProjectId =
    (process.env.FIREBASE_PROJECT_ID ?? '').trim() || gcpRuntime.firebaseConfigProjectId || '';
  const firebaseAppId =
    (process.env.FIREBASE_APP_ID ?? '').trim() || gcpRuntime.firebaseConfigAppId || '';
  const gcsBackupBucket = (process.env.GCS_BACKUP_BUCKET ?? '').trim();
  const workerDispatchConfigured = (process.env.WORKER_DISPATCH_SECRET ?? '').trim().length >= 16;
  const sessionSecretConfigured = (process.env.SESSION_SECRET ?? '').trim().length >= 16;
  const workerRole = resolveWorkerRole();

  const databaseUrlRaw = (process.env.DATABASE_URL ?? '').trim();
  const databaseUrlValid = /^postgres(ql)?:\/\//i.test(databaseUrlRaw);
  const databaseUrlInvalid = Boolean(databaseUrlRaw) && !databaseUrlValid;
  const sqlHostSet = isNonPlaceholder(process.env.SQL_HOST);
  const sqlUserSet = isNonPlaceholder(process.env.SQL_USER);
  const sqlPassSet = isNonPlaceholder(process.env.SQL_PASSWORD);
  const sqlDbSet = isNonPlaceholder(process.env.SQL_DB_NAME);
  const sqlSetCount = [sqlHostSet, sqlUserSet, sqlPassSet, sqlDbSet].filter(Boolean).length;
  const postgresEnabled = isPostgresEnabledByConfig();
  const postgresConfigured = postgresEnabled && (databaseUrlValid || sqlSetCount === 4);
  const storageMode: 'BROWSER_CACHE' | 'POSTGRES' = postgresConfigured ? 'POSTGRES' : 'BROWSER_CACHE';
  const autoStartAutomation = resolveAutoStartAutomation();
  const requirePostgres = (process.env.REQUIRE_POSTGRES ?? '').trim().toLowerCase() === 'true';
  const postgresPartialConfig =
    postgresEnabled && (databaseUrlInvalid || (!databaseUrlValid && sqlSetCount > 0 && sqlSetCount < 4));

  const portParsed = parseSqlPort(process.env.SQL_PORT);
  const sslParsed = parseSqlSsl(process.env.SQL_SSL);

  const ownerPasscodeEnvConfigured = isNonPlaceholder(process.env.GODS_OWNER_PASSCODE);
  const discordConfigured = isNonPlaceholder(process.env.DISCORD_WEBHOOK_URL);
  const telegramBotSet = isNonPlaceholder(process.env.TELEGRAM_BOT_TOKEN);
  const telegramChatSet = isNonPlaceholder(process.env.TELEGRAM_CHAT_ID);
  const telegramConfigured = telegramBotSet && telegramChatSet;
  const smartMoneyConfigured = isNonPlaceholder(process.env.SMART_MONEY_WALLETS);

  if (activeNet.requested === 'MAINNET' && mainnetExecutionLock) {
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
  if (postgresPartialConfig) {
    warnings.push(
      'Incomplete PostgreSQL SQL_* configuration — set all of SQL_HOST, SQL_USER, SQL_PASSWORD, SQL_DB_NAME or leave all unset to use browser cache / local WAL.'
    );
  } else if (requirePostgres && !postgresConfigured) {
    warnings.push(
      'REQUIRE_POSTGRES=true is enabled but PostgreSQL is unconfigured — server startup will fail closed until DATABASE_URL or complete SQL_* credentials are provided.'
    );
  }
  if (!portParsed.valid) {
    warnings.push('SQL_PORT is invalid (expected integer 1..65535); defaulting to 5432.');
  }
  if (!sslParsed.valid) {
    warnings.push('SQL_SSL is invalid (expected true/false); defaulting to false.');
  }
  if (telegramBotSet !== telegramChatSet) {
    warnings.push(
      'Telegram alerting partially configured — set both TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID or leave both unset.'
    );
  }

  const items: EnvConfigItem[] = [
    // --- Automatically Configured ---
    {
      key: 'MAINNET_EXECUTION_LOCK',
      group: 'CORE',
      setupCategory: 'AUTO_CONFIGURED',
      status: 'CONFIGURED',
      requiredFor: 'Mainnet execution lock toggle (set true to lock, false to enable Mainnet)',
      effectiveValueMasked: mainnetExecutionLock ? 'true (locked)' : 'false (Mainnet enabled)',
      note: mainnetExecutionLock
        ? 'Mainnet execution locked; set MAINNET_EXECUTION_LOCK=false to enable Solana Mainnet.'
        : 'Solana Mainnet enabled with deterministic 5x leverage, drawdown, and kill-switch guardrails.',
    },
    {
      key: 'ACTIVE_NETWORK',
      group: 'CORE',
      setupCategory: 'AUTO_CONFIGURED',
      status:
        activeNet.invalidRaw || (activeNet.requested === 'MAINNET' && mainnetExecutionLock)
          ? 'INVALID'
          : activeNet.effective === 'PAPER' && !process.env.ACTIVE_NETWORK
          ? 'PUBLIC_DEFAULT'
          : 'CONFIGURED',
      requiredFor: 'PAPER / DEVNET / MAINNET selector',
      effectiveValueMasked: activeNet.effective,
      note: 'Supports PAPER, DEVNET, and MAINNET with isolated state buckets.',
    },
    {
      key: 'GOOGLE_CLOUD_PROJECT / GCP_REGION',
      group: 'GCP',
      setupCategory: gcpProjectDetected ? 'AUTO_CONFIGURED' : 'PROVISIONING_REQUIRED',
      status: gcpProjectDetected ? 'CONFIGURED' : 'OPTIONAL_UNSET',
      requiredFor: 'Google Cloud Run, Secret Manager & KMS target',
      effectiveValueMasked: gcpProjectDetected
        ? `${gcpProjectDetected} (${gcpRegionDetected})`
        : `Region default ${gcpRegionDetected}`,
      note: gcpRuntime.metadataReachable
        ? 'Auto-detected from Cloud Run Managed Service Identity metadata.'
        : 'Set automatically when deployed on Cloud Run or linked via Cloud SQL setup.',
    },
    {
      key: 'WORKER_ROLE',
      group: 'GCP',
      setupCategory: 'AUTO_CONFIGURED',
      status: process.env.WORKER_ROLE ? 'CONFIGURED' : 'PUBLIC_DEFAULT',
      requiredFor: 'Cloud Run API / Worker role separation',
      effectiveValueMasked: workerRole,
      note: 'Automatically defaults to ALL in unified mode; split per Cloud Run service in prod.',
    },
    {
      key: 'SESSION_SECRET',
      group: 'CORE',
      setupCategory: 'AUTO_CONFIGURED',
      status: sessionSecretConfigured ? 'CONFIGURED' : 'PUBLIC_DEFAULT',
      requiredFor: 'Signed server session tokens',
      effectiveValueMasked: sessionSecretConfigured
        ? 'Configured via Secret Manager / Env'
        : 'Auto-generated CSPRNG (in-memory)',
      note: 'Automatically generated securely at boot; mount via Secret Manager for multi-instance Cloud Run.',
    },
    {
      key: 'JUPITER_PERPS_API_URL',
      group: 'NETWORK',
      setupCategory: 'AUTO_CONFIGURED',
      status: !jupApi.valid ? 'INVALID' : jupApi.source === 'ENV' ? 'CONFIGURED' : 'PUBLIC_DEFAULT',
      requiredFor: 'Live Jupiter Perps market stats & pool info',
      effectiveValueMasked: jupApi.origin,
      note: 'Public Jupiter Perps API (free, no key needed).',
    },
    {
      key: 'SOLANA_DEVNET_RPC_URL',
      group: 'NETWORK',
      setupCategory: 'AUTO_CONFIGURED',
      status: !solanaDevnetRpc.valid
        ? 'INVALID'
        : solanaDevnetRpcConfigured
        ? 'CONFIGURED'
        : 'PUBLIC_DEFAULT',
      requiredFor: 'Solana Devnet RPC (genesis-hash verified)',
      effectiveValueMasked: solanaDevnetRpc.masked,
      note: 'Automatically uses public Devnet RPC when unset.',
    },
    {
      key: 'SOLANA_RPC_URL',
      group: 'NETWORK',
      setupCategory: solanaMainnetRpcConfigured ? 'AUTO_CONFIGURED' : 'OPTIONAL',
      status: !solanaMainnetRpc.valid
        ? 'INVALID'
        : solanaMainnetRpcConfigured
        ? 'CONFIGURED'
        : 'PUBLIC_DEFAULT',
      requiredFor: 'Solana Mainnet RPC (public default works for PAPER)',
      effectiveValueMasked: solanaMainnetRpc.masked,
      note: 'Uses free public Mainnet RPC by default; dedicated RPC optional for live trading.',
    },
    {
      key: 'GEMINI_API_KEY',
      group: 'OPTIONAL',
      setupCategory: geminiConfigured ? 'AUTO_CONFIGURED' : 'OPTIONAL',
      status: geminiConfigured ? 'CONFIGURED' : 'OPTIONAL_UNSET',
      requiredFor: 'Hybrid AI market commentary',
      effectiveValueMasked: geminiConfigured ? 'Auto-configured (masked)' : 'NOT_CONFIGURED',
      note: 'Already injected when available; deterministic engine runs cleanly without it.',
    },

    // --- Provisioning Required (One-Tap Cloud SQL + Firebase Auth + GCP KMS) ---
    {
      key: 'CLOUD_SQL (SQL_HOST / SQL_USER / SQL_DB_NAME)',
      group: 'DATABASE',
      setupCategory: postgresConfigured ? 'AUTO_CONFIGURED' : 'PROVISIONING_REQUIRED',
      status: postgresConfigured
        ? 'CONFIGURED'
        : postgresPartialConfig
        ? 'INVALID'
        : 'OPTIONAL_UNSET',
      requiredFor: 'Authoritative PostgreSQL ledger (migrations 001–007)',
      effectiveValueMasked: databaseUrlValid
        ? 'DATABASE_URL configured (masked)'
        : postgresConfigured
        ? 'Cloud SQL connected (4/4)'
        : 'JSON_WAL active (awaiting Cloud SQL approval)',
      note: 'Provisioned automatically via Enable Cloud SQL — never paste DB passwords into UI.',
    },
    {
      key: 'FIREBASE_PROJECT_ID / FIREBASE_APP_ID',
      group: 'GCP',
      setupCategory: firebaseProjectId ? 'AUTO_CONFIGURED' : 'PROVISIONING_REQUIRED',
      status: firebaseProjectId ? 'CONFIGURED' : 'OPTIONAL_UNSET',
      requiredFor: 'Firebase Authentication (Google Sign-In & RS256 verification)',
      effectiveValueMasked: firebaseProjectId
        ? `${firebaseProjectId}${firebaseAppId ? ` · ${firebaseAppId.slice(0, 12)}…` : ''}`
        : 'Awaiting Cloud SQL + Firebase approval',
      note: 'Provisioned automatically alongside Cloud SQL setup.',
    },
    {
      key: 'GCP_KMS_KEY_RESOURCE',
      group: 'SIGNER',
      setupCategory: kmsKeyRefConfigured ? 'AUTO_CONFIGURED' : 'PROVISIONING_REQUIRED',
      status: kmsKeyRefConfigured ? 'CONFIGURED' : 'REQUIRED_FOR_LIVE_MISSING',
      requiredFor: 'Cloud KMS envelope encryption for per-user wallets',
      effectiveValueMasked: kmsKeyRefConfigured ? 'Configured (masked)' : 'Not provisioned (PAPER safe)',
      note: 'Provisioned in GCP KMS before enabling DEVNET/MAINNET live wallets; never uses a shared wallet key.',
    },

    // --- Manual Owner Action Required (Only before live DEVNET/MAINNET trading) ---
    {
      key: 'WALLET_MASTER_KEY',
      group: 'SIGNER',
      setupCategory: walletMasterKeyConfigured ? 'AUTO_CONFIGURED' : 'MANUAL_OWNER_ACTION',
      status: walletMasterKeyConfigured ? 'CONFIGURED' : 'OPTIONAL_UNSET',
      requiredFor: 'Per-user AES-256-GCM wallet vault (DEVNET/MAINNET only)',
      effectiveValueMasked: walletMasterKeyConfigured ? 'Configured in Secret Manager' : 'Not set (PAPER safe)',
      note: 'Store in Google Secret Manager only when unlocking DEVNET/MAINNET; never enter in browser.',
    },

    // --- Optional ---
    {
      key: 'GCS_BACKUP_BUCKET',
      group: 'GCP',
      setupCategory: gcsBackupBucket ? 'AUTO_CONFIGURED' : 'OPTIONAL',
      status: gcsBackupBucket ? 'CONFIGURED' : 'OPTIONAL_UNSET',
      requiredFor: 'Off-instance SHA-256 verified backup snapshots',
      effectiveValueMasked: gcsBackupBucket ? `gs://${gcsBackupBucket}` : 'NOT_CONFIGURED',
      note: 'Optional; local verified snapshots remain available until bucket is attached.',
    },
    {
      key: 'WORKER_DISPATCH_SECRET',
      group: 'GCP',
      setupCategory: workerDispatchConfigured ? 'AUTO_CONFIGURED' : 'OPTIONAL',
      status: workerDispatchConfigured ? 'CONFIGURED' : 'OPTIONAL_UNSET',
      requiredFor: 'Cloud Scheduler authenticated worker trigger',
      effectiveValueMasked: workerDispatchConfigured ? 'Configured (masked)' : 'NOT_CONFIGURED',
      note: 'Optional in unified single-service mode; bind from Secret Manager for split Cloud Run workers.',
    },
    {
      key: 'SMART_MONEY_WALLETS',
      group: 'OPTIONAL',
      setupCategory: smartMoneyConfigured ? 'AUTO_CONFIGURED' : 'OPTIONAL',
      status: smartMoneyConfigured ? 'CONFIGURED' : 'OPTIONAL_UNSET',
      requiredFor: 'Verified external trader wallet tracking',
      effectiveValueMasked: smartMoneyConfigured ? 'Configured' : 'NOT_CONFIGURED',
      note: 'Optional; reports NOT_CONFIGURED cleanly without fabricated traders.',
    },
    {
      key: 'DISCORD_WEBHOOK_URL',
      group: 'OPTIONAL',
      setupCategory: discordConfigured ? 'AUTO_CONFIGURED' : 'OPTIONAL',
      status: discordConfigured ? 'CONFIGURED' : 'OPTIONAL_UNSET',
      requiredFor: 'Discord alert notifications',
      effectiveValueMasked: discordConfigured ? 'Configured (masked)' : 'NOT_CONFIGURED',
      note: 'Optional; not required for core trading and skips cleanly when unset.',
    },
    {
      key: 'TELEGRAM_BOT_TOKEN / CHAT_ID',
      group: 'OPTIONAL',
      setupCategory: telegramConfigured ? 'AUTO_CONFIGURED' : 'OPTIONAL',
      status: telegramConfigured
        ? 'CONFIGURED'
        : telegramBotSet !== telegramChatSet
        ? 'INVALID'
        : 'OPTIONAL_UNSET',
      requiredFor: 'Telegram alert notifications',
      effectiveValueMasked: telegramConfigured
        ? 'Configured (masked)'
        : telegramBotSet !== telegramChatSet
        ? 'Partial (1/2)'
        : 'NOT_CONFIGURED',
      note: 'Optional; not required for core trading and skips cleanly when unset.',
    },

    // --- Not Required ---
    {
      key: 'EXTERNAL_WALLET_PROVIDERS (Turnkey / Privy)',
      group: 'SIGNER',
      setupCategory: 'NOT_REQUIRED',
      status: 'OPTIONAL_UNSET',
      requiredFor: 'No external wallet SaaS subscription needed',
      effectiveValueMasked: 'Not required (Native Smart Wallet)',
      note: 'Removed as a dependency; per-user wallets are encrypted natively with AES-256-GCM / Cloud KMS.',
    },
    {
      key: 'SHARED_WALLET_PRIVATE_KEY (Legacy single-owner)',
      group: 'SIGNER',
      setupCategory: 'NOT_REQUIRED',
      status: 'OPTIONAL_UNSET',
      requiredFor: 'Prohibited in multi-user architecture',
      effectiveValueMasked: 'Disabled (isolated per-user wallets only)',
      note: 'Shared application-wide private keys are never used; each user gets isolated wallet custody.',
    },
    {
      key: 'GODS_OWNER_PASSCODE',
      group: 'OPTIONAL',
      setupCategory: ownerPasscodeEnvConfigured ? 'AUTO_CONFIGURED' : 'NOT_REQUIRED',
      status: ownerPasscodeEnvConfigured ? 'CONFIGURED' : 'OPTIONAL_UNSET',
      requiredFor: 'Handled automatically by Firebase Auth or in-app Owner setup',
      effectiveValueMasked: ownerPasscodeEnvConfigured ? 'Configured (masked)' : 'In-app Owner claim active',
      note: 'No manual env entry required.',
    },
  ];

  const categoryCounts: Record<EnvSetupCategory, number> = {
    AUTO_CONFIGURED: 0,
    PROVISIONING_REQUIRED: 0,
    MANUAL_OWNER_ACTION: 0,
    OPTIONAL: 0,
    NOT_REQUIRED: 0,
  };
  for (const item of items) {
    categoryCounts[item.setupCategory] += 1;
  }

  const paperReady = jupApi.valid;

  return {
    nodeEnv,
    port,
    activeNetworkRequested: activeNet.requested,
    activeNetworkEffective: activeNet.effective,
    mainnetExecutionLock,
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
    storageMode,
    autoStartAutomation,
    postgresConfigured,
    requirePostgres,
    postgresPartialConfig,
    sqlPort: portParsed.port,
    sqlPortValid: portParsed.valid,
    sqlSsl: sslParsed.ssl,
    ownerPasscodeEnvConfigured,
    discordConfigured,
    telegramConfigured,
    paperReady,
    categoryCounts,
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
  const sanitizedMeta = meta ? { ...meta } : undefined;
  if (sanitizedMeta && level === 'info' && (sanitizedMeta.error === null || sanitizedMeta.error === undefined)) {
    delete sanitizedMeta.error;
  }
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    service: 'gods-perps-ai',
    event,
    ...(sanitizedMeta ?? {}),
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
