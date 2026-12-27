import firebaseAppletConfig from '../firebase-applet-config.json';
import { logStructured } from './env.ts';

const GCP_METADATA_BASE = 'http://metadata.google.internal/computeMetadata/v1';
const GCP_METADATA_TOKEN_URL = `${GCP_METADATA_BASE}/instance/service-accounts/default/token`;

export interface GcpDetectedRuntime {
  checkedAt: number | null;
  onCloudRun: boolean;
  metadataReachable: boolean;
  metadataProjectId: string | null;
  metadataRegion: string | null;
  serviceAccountEmailMasked: string | null;
  workloadIdentityActive: boolean;
  firebaseConfigFilePresent: boolean;
  firebaseConfigProjectId: string | null;
  firebaseConfigAppId: string | null;
}

export interface GcpServiceProvisioningItem {
  id: string;
  name: string;
  category:
    | 'AUTO_CONFIGURED'
    | 'PROVISIONING_REQUIRED'
    | 'MANUAL_OWNER_ACTION'
    | 'OPTIONAL'
    | 'NOT_REQUIRED';
  status: 'ACTIVE' | 'NEEDS_APPROVAL' | 'NOT_CONFIGURED' | 'NOT_REQUIRED';
  detail: string;
}

export interface GcpInfrastructureStatus {
  projectId: string | null;
  projectSource: 'ENV' | 'FIREBASE_CONFIG' | 'GCP_METADATA' | 'UNSET';
  region: string;
  regionSource: 'ENV' | 'GCP_METADATA' | 'DEFAULT';
  cloudRunService: string | null;
  cloudRunRevision: string | null;
  workloadIdentityActive: boolean;
  serviceAccountMasked: string | null;
  workerRole: WorkerServiceRole;
  workerDispatchConfigured: boolean;
  cloudSqlConfigured: boolean;
  sqlConnectConfigured: boolean;
  secretManagerConfigured: boolean;
  cloudKmsConfigured: boolean;
  cloudKmsKeyRefMasked: string | null;
  backupBucketConfigured: boolean;
  backupBucketName: string | null;
  firebaseAuthConfigured: boolean;
  firebaseProjectId: string | null;
  firebaseAppId: string | null;
  firebaseAppCheckEnforced: boolean;
  sessionSecretMode: 'SECRET_MANAGER_OR_ENV' | 'AUTO_GENERATED_EPHEMERAL';
  services: GcpServiceProvisioningItem[];
  estimatedMonthlyCosts: GcpCostEstimate;
  lastAutoDetectedAt: number | null;
}

export type WorkerServiceRole =
  | 'ALL'
  | 'API_SERVICE'
  | 'MARKET_WORKER'
  | 'EXECUTION_WORKER'
  | 'RECONCILIATION_WORKER';

export interface GcpCostLineItem {
  service: string;
  tier: string;
  freeTierEligible: boolean;
  estimatedMonthlyUsdMin: number;
  estimatedMonthlyUsdMax: number;
  notes: string;
}

export interface GcpCostEstimate {
  currency: 'USD';
  profile: 'STARTER_LOW_TRAFFIC' | 'PRODUCTION_ACTIVE';
  estimatedMonthlyTotalUsdMin: number;
  estimatedMonthlyTotalUsdMax: number;
  budgetAlertRecommendedUsd: number;
  requiresOwnerApprovalBeforeProvisioning: true;
  lineItems: GcpCostLineItem[];
}

let detectedRuntimeCache: GcpDetectedRuntime = {
  checkedAt: null,
  onCloudRun: Boolean(process.env.K_SERVICE || process.env.GOOGLE_CLOUD_RUN_ENV),
  metadataReachable: false,
  metadataProjectId: null,
  metadataRegion: null,
  serviceAccountEmailMasked: null,
  workloadIdentityActive: false,
  firebaseConfigFilePresent: Boolean(firebaseAppletConfig?.projectId),
  firebaseConfigProjectId: firebaseAppletConfig?.projectId || null,
  firebaseConfigAppId: firebaseAppletConfig?.appId || null,
};

function maskServiceAccountEmail(email: string | null): string | null {
  if (!email) return null;
  const trimmed = email.trim();
  const at = trimmed.indexOf('@');
  if (at <= 2) return trimmed;
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  return `${local.slice(0, 4)}…@${domain}`;
}

function readFirebaseAppletConfigSafe(): {
  present: boolean;
  projectId: string | null;
  appId: string | null;
} {
  const rawProject = typeof firebaseAppletConfig?.projectId === 'string'
    ? firebaseAppletConfig.projectId.trim()
    : '';
  const projectId = rawProject && rawProject !== 'remixed-project-id' ? rawProject : null;
  const appId =
    typeof firebaseAppletConfig?.appId === 'string' && firebaseAppletConfig.appId.trim()
      ? firebaseAppletConfig.appId.trim()
      : null;
  return { present: Boolean(projectId), projectId, appId };
}

async function fetchMetadataString(subpath: string): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const res = await fetch(`${GCP_METADATA_BASE}/${subpath}`, {
      signal: controller.signal,
      headers: { 'Metadata-Flavor': 'Google' },
    });
    if (!res.ok) return null;
    const text = (await res.text()).trim();
    return text || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Automatically detects Google Cloud Run runtime identity (Project ID, Region,
 * Workload Identity service account) and Firebase applet config without requiring
 * manual environment-variable entry or inventing credentials.
 */
export async function detectGcpRuntimeMetadata(force = false): Promise<GcpDetectedRuntime> {
  const now = Date.now();
  if (!force && detectedRuntimeCache.checkedAt && now - detectedRuntimeCache.checkedAt < 60_000) {
    return detectedRuntimeCache;
  }

  const fbCfg = readFirebaseAppletConfigSafe();
  const onCloudRun = Boolean(process.env.K_SERVICE || process.env.GOOGLE_CLOUD_RUN_ENV);

  let metadataProjectId: string | null = null;
  let metadataRegion: string | null = null;
  let saEmail: string | null = null;

  if (onCloudRun) {
    const [proj, regRaw, email] = await Promise.all([
      fetchMetadataString('project/project-id'),
      fetchMetadataString('instance/region'),
      fetchMetadataString('instance/service-accounts/default/email'),
    ]);
    metadataProjectId = proj;
    if (regRaw) {
      const parts = regRaw.split('/').filter(Boolean);
      metadataRegion = parts[parts.length - 1] ?? null;
    }
    saEmail = email;
  }

  detectedRuntimeCache = {
    checkedAt: now,
    onCloudRun,
    metadataReachable: Boolean(metadataProjectId || metadataRegion || saEmail),
    metadataProjectId,
    metadataRegion,
    serviceAccountEmailMasked: maskServiceAccountEmail(saEmail),
    workloadIdentityActive: Boolean(saEmail),
    firebaseConfigFilePresent: fbCfg.present,
    firebaseConfigProjectId: fbCfg.projectId,
    firebaseConfigAppId: fbCfg.appId,
  };

  logStructured('info', 'gcp_runtime_auto_detected', {
    onCloudRun,
    metadataReachable: detectedRuntimeCache.metadataReachable,
    region: metadataRegion ?? process.env.GCP_REGION ?? 'us-west1',
    workloadIdentityActive: detectedRuntimeCache.workloadIdentityActive,
    firebaseConfigPresent: fbCfg.present,
  });

  return detectedRuntimeCache;
}

export function getDetectedGcpRuntimeSync(): GcpDetectedRuntime {
  const fbCfg = readFirebaseAppletConfigSafe();
  return {
    ...detectedRuntimeCache,
    onCloudRun: Boolean(process.env.K_SERVICE || process.env.GOOGLE_CLOUD_RUN_ENV),
    firebaseConfigFilePresent: fbCfg.present,
    firebaseConfigProjectId: fbCfg.projectId,
    firebaseConfigAppId: fbCfg.appId,
  };
}

export function resolveWorkerRole(raw?: string): WorkerServiceRole {
  const val = (raw ?? process.env.WORKER_ROLE ?? 'ALL').trim().toUpperCase();
  if (
    val === 'API_SERVICE' ||
    val === 'MARKET_WORKER' ||
    val === 'EXECUTION_WORKER' ||
    val === 'RECONCILIATION_WORKER'
  ) {
    return val;
  }
  return 'ALL';
}

export function getCloudKmsKeyResourceName(): string | null {
  const raw = (process.env.GCP_KMS_KEY_RESOURCE ?? process.env.ENCRYPTED_SIGNER_KEYREF ?? '').trim();
  if (!raw) return null;
  // Valid GCP KMS resource format: projects/{p}/locations/{l}/keyRings/{r}/cryptoKeys/{k}
  if (/^projects\/[^/]+\/locations\/[^/]+\/keyRings\/[^/]+\/cryptoKeys\/[^/]+$/.test(raw)) {
    return raw;
  }
  return null;
}

export function estimateGcpInfrastructureCosts(
  profile: 'STARTER_LOW_TRAFFIC' | 'PRODUCTION_ACTIVE' = 'STARTER_LOW_TRAFFIC'
): GcpCostEstimate {
  const isStarter = profile === 'STARTER_LOW_TRAFFIC';
  const lineItems: GcpCostLineItem[] = [
    {
      service: 'Cloud SQL for PostgreSQL (Developer / Starter)',
      tier: isStarter ? 'Developer Edition (scale-to-zero, 10GB SSD)' : 'Enterprise db-f1-micro / custom-1-3840',
      freeTierEligible: isStarter,
      estimatedMonthlyUsdMin: isStarter ? 0 : 25,
      estimatedMonthlyUsdMax: isStarter ? 12 : 65,
      notes: 'Developer Edition supports scale-to-zero with free tier; continuous production instance scales with vCPU/storage.',
    },
    {
      service: 'Google Cloud Run (API + Workers)',
      tier: 'Serverless request-based billing (min-instances=0 in dev, 1 in prod)',
      freeTierEligible: true,
      estimatedMonthlyUsdMin: isStarter ? 0 : 18,
      estimatedMonthlyUsdMax: isStarter ? 8 : 45,
      notes: 'First 2M requests, 180k vCPU-seconds, and 360k GiB-seconds/month are within GCP Free Tier.',
    },
    {
      service: 'Firebase Hosting',
      tier: 'Spark / Blaze pay-as-you-go (10GB storage, 360MB/day transfer free)',
      freeTierEligible: true,
      estimatedMonthlyUsdMin: 0,
      estimatedMonthlyUsdMax: isStarter ? 2 : 10,
      notes: 'Serves Vite/React SPA and rewrites /api/** to Cloud Run over HTTPS.',
    },
    {
      service: 'Firebase Authentication + App Check',
      tier: 'Up to 50,000 MAU free (Email/Password + Google Sign-In)',
      freeTierEligible: true,
      estimatedMonthlyUsdMin: 0,
      estimatedMonthlyUsdMax: 0,
      notes: 'Standard email/password and Google login are free up to 50,000 monthly active users.',
    },
    {
      service: 'Firebase SQL Connect (Data Connect)',
      tier: 'Blaze (250k operations/mo free tier, backed by Cloud SQL)',
      freeTierEligible: true,
      estimatedMonthlyUsdMin: 0,
      estimatedMonthlyUsdMax: isStarter ? 2 : 10,
      notes: 'Uses the same Cloud SQL PostgreSQL instance; no duplicate database required.',
    },
    {
      service: 'Cloud Scheduler + Cloud Tasks',
      tier: '3 free Scheduler jobs + 1M free Cloud Tasks operations/month',
      freeTierEligible: true,
      estimatedMonthlyUsdMin: 0,
      estimatedMonthlyUsdMax: isStarter ? 1 : 5,
      notes: 'Drives durable 1h/4h/8h/24h market, execution, and reconciliation ticks.',
    },
    {
      service: 'Secret Manager + Cloud KMS',
      tier: '6 active secret versions free; KMS ~$0.06/key-version/month',
      freeTierEligible: true,
      estimatedMonthlyUsdMin: 0,
      estimatedMonthlyUsdMax: isStarter ? 2 : 6,
      notes: 'Protects DATABASE credentials, SESSION_SECRET, WALLET_MASTER_KEY envelope, and worker secrets.',
    },
    {
      service: 'Cloud Storage + Cloud Logging / Monitoring',
      tier: '5GB standard storage + 50GB logs/month free',
      freeTierEligible: true,
      estimatedMonthlyUsdMin: 0,
      estimatedMonthlyUsdMax: isStarter ? 2 : 12,
      notes: 'Stores encrypted SHA-256 verified database backup snapshots and structured audit/runtime logs.',
    },
  ];

  const minTotal = lineItems.reduce((s, i) => s + i.estimatedMonthlyUsdMin, 0);
  const maxTotal = lineItems.reduce((s, i) => s + i.estimatedMonthlyUsdMax, 0);

  return {
    currency: 'USD',
    profile,
    estimatedMonthlyTotalUsdMin: minTotal,
    estimatedMonthlyTotalUsdMax: maxTotal,
    budgetAlertRecommendedUsd: isStarter ? 25 : 150,
    requiresOwnerApprovalBeforeProvisioning: true,
    lineItems,
  };
}

let cachedMetadataToken: { token: string; expiresAt: number } | null = null;

/**
 * Fetches a short-lived OAuth2 access token from the Cloud Run / GCE Metadata Server
 * using Workload Identity (zero service-account JSON key files on disk).
 */
async function getGcpMetadataAccessToken(): Promise<string | null> {
  if (cachedMetadataToken && Date.now() < cachedMetadataToken.expiresAt - 60_000) {
    return cachedMetadataToken.token;
  }
  if (!process.env.K_SERVICE && !process.env.GOOGLE_CLOUD_RUN_ENV) {
    return null;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(GCP_METADATA_TOKEN_URL, {
      signal: controller.signal,
      headers: { 'Metadata-Flavor': 'Google' },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) return null;
    cachedMetadataToken = {
      token: data.access_token,
      expiresAt: Date.now() + (data.expires_in ?? 3000) * 1000,
    };
    return data.access_token;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Envelope-encrypts a plaintext Buffer using Google Cloud KMS when GCP_KMS_KEY_RESOURCE
 * and Cloud Run Workload Identity are active. Fails closed if KMS is not reachable.
 */
export async function gcpKmsEncrypt(
  plaintext: Buffer,
  aad?: Buffer
): Promise<{ ok: boolean; ciphertextBase64?: string; keyVersion?: string; error?: string }> {
  const keyName = getCloudKmsKeyResourceName();
  if (!keyName) {
    return { ok: false, error: 'GCP_KMS_KEY_RESOURCE is not configured.' };
  }
  const token = await getGcpMetadataAccessToken();
  if (!token) {
    return {
      ok: false,
      error: 'Cloud Run Workload Identity metadata token unavailable in local runtime.',
    };
  }
  try {
    const res = await fetch(`https://cloudkms.googleapis.com/v1/${keyName}:encrypt`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        plaintext: plaintext.toString('base64'),
        ...(aad ? { additionalAuthenticatedData: aad.toString('base64') } : {}),
      }),
    });
    if (!res.ok) {
      return { ok: false, error: `Cloud KMS encrypt failed (HTTP ${res.status}).` };
    }
    const json = (await res.json()) as { ciphertext?: string; name?: string };
    if (!json.ciphertext) {
      return { ok: false, error: 'Cloud KMS returned empty ciphertext.' };
    }
    return { ok: true, ciphertextBase64: json.ciphertext, keyVersion: json.name };
  } catch (err) {
    logStructured('error', 'gcp_kms_encrypt_error', {
      message: err instanceof Error ? err.message : 'unknown',
    });
    return { ok: false, error: 'Cloud KMS encrypt request failed.' };
  }
}

/**
 * Envelope-decrypts a base64 ciphertext using Google Cloud KMS via Workload Identity.
 */
export async function gcpKmsDecrypt(
  ciphertextBase64: string,
  aad?: Buffer
): Promise<{ ok: boolean; plaintext?: Buffer; error?: string }> {
  const keyName = getCloudKmsKeyResourceName();
  if (!keyName) {
    return { ok: false, error: 'GCP_KMS_KEY_RESOURCE is not configured.' };
  }
  const token = await getGcpMetadataAccessToken();
  if (!token) {
    return {
      ok: false,
      error: 'Cloud Run Workload Identity metadata token unavailable in local runtime.',
    };
  }
  try {
    const res = await fetch(`https://cloudkms.googleapis.com/v1/${keyName}:decrypt`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ciphertext: ciphertextBase64,
        ...(aad ? { additionalAuthenticatedData: aad.toString('base64') } : {}),
      }),
    });
    if (!res.ok) {
      return { ok: false, error: `Cloud KMS decrypt failed (HTTP ${res.status}).` };
    }
    const json = (await res.json()) as { plaintext?: string };
    if (!json.plaintext) {
      return { ok: false, error: 'Cloud KMS returned empty plaintext.' };
    }
    return { ok: true, plaintext: Buffer.from(json.plaintext, 'base64') };
  } catch (err) {
    logStructured('error', 'gcp_kms_decrypt_error', {
      message: err instanceof Error ? err.message : 'unknown',
    });
    return { ok: false, error: 'Cloud KMS decrypt request failed.' };
  }
}

export interface KmsHealthProbeResult {
  ok: boolean;
  configured: boolean;
  status: 'HEALTHY' | 'FAILED' | 'NOT_CONFIGURED';
  keyResourceMasked: string | null;
  keyVersion: string | null;
  roundTripVerified: boolean;
  latencyMs: number | null;
  checkedAt: number;
  error: string | null;
}

export async function runCloudKmsHealthProbe(transport?: {
  encrypt: typeof gcpKmsEncrypt;
  decrypt: typeof gcpKmsDecrypt;
}): Promise<KmsHealthProbeResult> {
  const checkedAt = Date.now();
  const rawResource = (process.env.GCP_KMS_KEY_RESOURCE ?? process.env.ENCRYPTED_SIGNER_KEYREF ?? '').trim();
  const keyName = getCloudKmsKeyResourceName();

  if (rawResource && !keyName && !transport) {
    return {
      ok: false,
      configured: true,
      status: 'FAILED',
      keyResourceMasked: `${rawResource.slice(0, 16)}…`,
      keyVersion: null,
      roundTripVerified: false,
      latencyMs: null,
      checkedAt,
      error: 'GCP_KMS_KEY_RESOURCE format is invalid (expected projects/.../locations/.../keyRings/.../cryptoKeys/...).',
    };
  }

  if (!keyName && !transport) {
    return {
      ok: false,
      configured: false,
      status: 'NOT_CONFIGURED',
      keyResourceMasked: null,
      keyVersion: null,
      roundTripVerified: false,
      latencyMs: null,
      checkedAt,
      error: 'GCP_KMS_KEY_RESOURCE is not configured.',
    };
  }

  const keyResourceMasked = keyName
    ? `${keyName.split('/').slice(0, 4).join('/')}/…/${keyName.split('/').pop()}`
    : 'custom-kms-transport';

  const cryptoMod = await import('node:crypto');
  const challenge = cryptoMod.randomBytes(32);
  const aad = Buffer.from(`gods-perps-kms-health|${checkedAt}|${cryptoMod.randomBytes(8).toString('hex')}`, 'utf8');
  const started = Date.now();
  const encFn = transport?.encrypt ?? gcpKmsEncrypt;
  const decFn = transport?.decrypt ?? gcpKmsDecrypt;

  let unwrapped: Buffer | undefined;
  try {
    const enc = await encFn(challenge, aad);
    if (!enc.ok || !enc.ciphertextBase64) {
      return {
        ok: false,
        configured: true,
        status: 'FAILED',
        keyResourceMasked,
        keyVersion: enc.keyVersion ?? null,
        roundTripVerified: false,
        latencyMs: Date.now() - started,
        checkedAt,
        error: enc.error ?? 'Cloud KMS encrypt round-trip failed.',
      };
    }

    const dec = await decFn(enc.ciphertextBase64, aad);
    unwrapped = dec.plaintext;
    if (!dec.ok || !unwrapped || unwrapped.length !== challenge.length) {
      return {
        ok: false,
        configured: true,
        status: 'FAILED',
        keyResourceMasked,
        keyVersion: enc.keyVersion ?? null,
        roundTripVerified: false,
        latencyMs: Date.now() - started,
        checkedAt,
        error: dec.error ?? 'Cloud KMS decrypt round-trip returned invalid length.',
      };
    }

    const matches = cryptoMod.timingSafeEqual(challenge, unwrapped);
    return {
      ok: matches,
      configured: true,
      status: matches ? 'HEALTHY' : 'FAILED',
      keyResourceMasked,
      keyVersion: enc.keyVersion ?? null,
      roundTripVerified: matches,
      latencyMs: Date.now() - started,
      checkedAt,
      error: matches ? null : 'Cloud KMS round-trip plaintext mismatch.',
    };
  } catch (err) {
    return {
      ok: false,
      configured: true,
      status: 'FAILED',
      keyResourceMasked,
      keyVersion: null,
      roundTripVerified: false,
      latencyMs: Date.now() - started,
      checkedAt,
      error: err instanceof Error ? err.message : 'Cloud KMS health probe threw unexpectedly.',
    };
  } finally {
    challenge.fill(0);
    if (unwrapped) unwrapped.fill(0);
  }
}

/**
 * Reads a secret version from Google Secret Manager via Cloud Run Workload Identity.
 * Never logs the returned secret value.
 */
export async function accessGcpSecret(
  secretName: string,
  version = 'latest'
): Promise<{ ok: boolean; value?: string; error?: string }> {
  const runtime = getDetectedGcpRuntimeSync();
  const projectId = (
    process.env.GOOGLE_CLOUD_PROJECT ??
    process.env.FIREBASE_PROJECT_ID ??
    runtime.firebaseConfigProjectId ??
    runtime.metadataProjectId ??
    ''
  ).trim();
  if (!projectId) {
    return { ok: false, error: 'GOOGLE_CLOUD_PROJECT is not configured.' };
  }
  if (!/^[a-zA-Z0-9_-]{1,255}$/.test(secretName) || !/^(latest|\d+)$/.test(version)) {
    return { ok: false, error: 'Invalid Secret Manager secret name or version.' };
  }
  const token = await getGcpMetadataAccessToken();
  if (!token) {
    return { ok: false, error: 'GCP Workload Identity metadata token unavailable.' };
  }
  try {
    const url = `https://secretmanager.googleapis.com/v1/projects/${encodeURIComponent(
      projectId
    )}/secrets/${encodeURIComponent(secretName)}/versions/${encodeURIComponent(version)}:access`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      return { ok: false, error: `Secret Manager access failed (HTTP ${res.status}).` };
    }
    const json = (await res.json()) as { payload?: { data?: string } };
    if (!json.payload?.data) {
      return { ok: false, error: 'Secret Manager returned empty payload.' };
    }
    return { ok: true, value: Buffer.from(json.payload.data, 'base64').toString('utf8') };
  } catch {
    return { ok: false, error: 'Secret Manager request failed.' };
  }
}

export function getGcpInfrastructureStatus(postgresConfigured: boolean): GcpInfrastructureStatus {
  const runtime = getDetectedGcpRuntimeSync();
  const envProject = (process.env.GOOGLE_CLOUD_PROJECT ?? '').trim();
  const envFirebaseProject = (process.env.FIREBASE_PROJECT_ID ?? '').trim();
  const envRegion = (process.env.GCP_REGION ?? '').trim();

  const projectId =
    envProject ||
    envFirebaseProject ||
    runtime.firebaseConfigProjectId ||
    runtime.metadataProjectId ||
    null;

  const projectSource: GcpInfrastructureStatus['projectSource'] = envProject || envFirebaseProject
    ? 'ENV'
    : runtime.firebaseConfigProjectId
    ? 'FIREBASE_CONFIG'
    : runtime.metadataProjectId
    ? 'GCP_METADATA'
    : 'UNSET';

  const region = envRegion || runtime.metadataRegion || 'us-west1';
  const regionSource: GcpInfrastructureStatus['regionSource'] = envRegion
    ? 'ENV'
    : runtime.metadataRegion
    ? 'GCP_METADATA'
    : 'DEFAULT';

  const firebaseProjectId = envFirebaseProject || runtime.firebaseConfigProjectId || null;
  const firebaseAppId = (process.env.FIREBASE_APP_ID ?? '').trim() || runtime.firebaseConfigAppId || null;
  const kmsKey = getCloudKmsKeyResourceName();
  const backupBucket = (process.env.GCS_BACKUP_BUCKET ?? '').trim();
  const workerDispatchConfigured = (process.env.WORKER_DISPATCH_SECRET ?? '').trim().length >= 16;
  const sessionEnvConfigured = (process.env.SESSION_SECRET ?? '').trim().length >= 16;
  const cloudRunService = (process.env.K_SERVICE ?? '').trim() || null;
  const cloudRunRevision = (process.env.K_REVISION ?? '').trim() || null;

  const services: GcpServiceProvisioningItem[] = [
    {
      id: 'cloud-run',
      name: 'Google Cloud Run Runtime',
      category: cloudRunService ? 'AUTO_CONFIGURED' : 'PROVISIONING_REQUIRED',
      status: cloudRunService ? 'ACTIVE' : 'NOT_CONFIGURED',
      detail: cloudRunService
        ? `Detected service ${cloudRunService} in ${region} (${runtime.workloadIdentityActive ? 'Workload Identity active' : 'local identity'}).`
        : 'Not running on Cloud Run yet; deploy via infra/gcp/cloudrun-service.yaml.',
    },
    {
      id: 'cloud-sql',
      name: 'Cloud SQL for PostgreSQL',
      category: postgresConfigured ? 'AUTO_CONFIGURED' : 'PROVISIONING_REQUIRED',
      status: postgresConfigured ? 'ACTIVE' : 'NEEDS_APPROVAL',
      detail: postgresConfigured
        ? 'Connected via server-side SQL credentials (migrations 001–007 ready).'
        : 'Eligible for Developer Edition Starter Tier ($0–$12/mo). Tap Enable Cloud SQL to provision automatically.',
    },
    {
      id: 'firebase-auth',
      name: 'Firebase Authentication',
      category: firebaseProjectId ? 'AUTO_CONFIGURED' : 'PROVISIONING_REQUIRED',
      status: firebaseProjectId ? 'ACTIVE' : 'NEEDS_APPROVAL',
      detail: firebaseProjectId
        ? `Linked to Firebase project ${firebaseProjectId}${firebaseAppId ? ` (${firebaseAppId})` : ''}.`
        : 'Automatically configured together when you approve Cloud SQL setup.',
    },
    {
      id: 'cloud-kms',
      name: 'Cloud KMS Wallet Encryption',
      category: kmsKey ? 'AUTO_CONFIGURED' : 'PROVISIONING_REQUIRED',
      status: kmsKey ? 'ACTIVE' : 'NOT_CONFIGURED',
      detail: kmsKey
        ? 'Cloud KMS envelope encryption configured for per-user native wallets.'
        : 'Required before DEVNET/MAINNET live wallet signing (not required for PAPER mode).',
    },
    {
      id: 'secret-manager',
      name: 'Google Secret Manager',
      category: projectId && runtime.workloadIdentityActive ? 'AUTO_CONFIGURED' : 'PROVISIONING_REQUIRED',
      status: projectId && runtime.workloadIdentityActive ? 'ACTIVE' : 'NOT_CONFIGURED',
      detail:
        projectId && runtime.workloadIdentityActive
          ? 'Workload Identity token available for Secret Manager access (zero static key files).'
          : 'Bind Secret Manager secrets to Cloud Run service account during production deploy.',
    },
    {
      id: 'gcs-backups',
      name: 'Cloud Storage Encrypted Backups',
      category: backupBucket ? 'AUTO_CONFIGURED' : 'OPTIONAL',
      status: backupBucket ? 'ACTIVE' : 'NOT_CONFIGURED',
      detail: backupBucket
        ? `Snapshots targeting gs://${backupBucket}.`
        : 'Optional for PAPER; configure GCS_BACKUP_BUCKET for off-instance SHA-256 backup storage.',
    },
    {
      id: 'cloud-scheduler',
      name: 'Cloud Scheduler Worker Dispatch',
      category: workerDispatchConfigured ? 'AUTO_CONFIGURED' : 'OPTIONAL',
      status: workerDispatchConfigured ? 'ACTIVE' : 'NOT_CONFIGURED',
      detail: workerDispatchConfigured
        ? 'WORKER_DISPATCH_SECRET active for /api/internal/workers/*.'
        : 'Optional in single-service mode (internal worker tick loop is active); configure for split Cloud Run workers.',
    },
    {
      id: 'external-wallet-saas',
      name: 'External Wallet Providers (Turnkey / Privy)',
      category: 'NOT_REQUIRED',
      status: 'NOT_REQUIRED',
      detail: 'Not required. GODS PERPS AI uses native per-user Solana wallets with AES-256-GCM / Cloud KMS.',
    },
  ];

  return {
    projectId,
    projectSource,
    region,
    regionSource,
    cloudRunService,
    cloudRunRevision,
    workloadIdentityActive: runtime.workloadIdentityActive,
    serviceAccountMasked: runtime.serviceAccountEmailMasked,
    workerRole: resolveWorkerRole(),
    workerDispatchConfigured,
    cloudSqlConfigured: postgresConfigured,
    sqlConnectConfigured: Boolean(firebaseProjectId && postgresConfigured),
    secretManagerConfigured: Boolean(
      projectId && (runtime.workloadIdentityActive || process.env.GCP_SECRET_MANAGER_ENABLED === 'true')
    ),
    cloudKmsConfigured: Boolean(kmsKey),
    cloudKmsKeyRefMasked: kmsKey
      ? `${kmsKey.split('/').slice(0, 4).join('/')}/…/${kmsKey.split('/').pop()}`
      : null,
    backupBucketConfigured: Boolean(backupBucket),
    backupBucketName: backupBucket || null,
    firebaseAuthConfigured: Boolean(firebaseProjectId),
    firebaseProjectId,
    firebaseAppId,
    firebaseAppCheckEnforced: (process.env.FIREBASE_APP_CHECK_ENFORCED ?? '').trim().toLowerCase() === 'true',
    sessionSecretMode: sessionEnvConfigured ? 'SECRET_MANAGER_OR_ENV' : 'AUTO_GENERATED_EPHEMERAL',
    services,
    estimatedMonthlyCosts: estimateGcpInfrastructureCosts('STARTER_LOW_TRAFFIC'),
    lastAutoDetectedAt: runtime.checkedAt,
  };
}
