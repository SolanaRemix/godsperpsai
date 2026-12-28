import crypto from 'node:crypto';
import { adminAppCheck, adminAuth } from '../src/lib/firebase-admin.ts';
import { logStructured } from './env.ts';
import { getDetectedGcpRuntimeSync } from './gcpKms.ts';
import { UserRole } from './types.ts';

const FIREBASE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const GOOGLE_OAUTH_CERTS_URL = 'https://www.googleapis.com/oauth2/v1/certs';

export interface VerifiedFirebaseToken {
  uid: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  roleClaim: UserRole | null;
  suspendedClaim: boolean;
  authTime: number;
  issuedAt: number;
  expiresAt: number;
  signInProvider: string | null;
}

export interface FirebaseAuthConfigStatus {
  configured: boolean;
  projectId: string | null;
  appCheckEnforced: boolean;
  certCacheLoaded: boolean;
  certCacheExpiresAt: number | null;
  mode: 'FIREBASE_AND_LOCAL_RBAC' | 'LOCAL_RBAC_PAPER_FALLBACK';
}

interface CertCache {
  certs: Record<string, string>;
  expiresAt: number;
}

let certCache: CertCache | null = null;

export function getFirebaseProjectId(): string {
  const detected = getDetectedGcpRuntimeSync();
  return (
    process.env.FIREBASE_PROJECT_ID ??
    detected.firebaseConfigProjectId ??
    process.env.GOOGLE_CLOUD_PROJECT ??
    process.env.VITE_FIREBASE_PROJECT_ID ??
    ''
  ).trim();
}

export function isFirebaseAppCheckEnforced(): boolean {
  return (process.env.FIREBASE_APP_CHECK_ENFORCED ?? '').trim().toLowerCase() === 'true';
}

export function getFirebaseAuthStatus(): FirebaseAuthConfigStatus {
  const projectId = getFirebaseProjectId();
  return {
    configured: Boolean(projectId),
    projectId: projectId || null,
    appCheckEnforced: isFirebaseAppCheckEnforced(),
    certCacheLoaded: Boolean(certCache && Date.now() < certCache.expiresAt),
    certCacheExpiresAt: certCache?.expiresAt ?? null,
    mode: projectId ? 'FIREBASE_AND_LOCAL_RBAC' : 'LOCAL_RBAC_PAPER_FALLBACK',
  };
}

function parseMaxAgeSeconds(cacheControl: string | null): number {
  if (!cacheControl) return 3600;
  const match = /max-age=(\d+)/i.exec(cacheControl);
  if (!match) return 3600;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 60 ? Math.min(parsed, 86_400) : 3600;
}

async function fetchGooglePublicCerts(now = Date.now()): Promise<Record<string, string>> {
  if (certCache && now < certCache.expiresAt) {
    return certCache.certs;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(FIREBASE_CERTS_URL, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch Firebase X.509 certs (HTTP ${res.status})`);
    }
    const certs = (await res.json()) as Record<string, string>;
    const maxAgeSec = parseMaxAgeSeconds(res.headers.get('cache-control'));
    certCache = {
      certs,
      expiresAt: now + maxAgeSec * 1000,
    };
    return certs;
  } finally {
    clearTimeout(timer);
  }
}

function decodeBase64UrlJson<T>(segment: string): T | null {
  try {
    const raw = Buffer.from(segment, 'base64url').toString('utf8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function parseRoleClaim(raw: unknown): UserRole | null {
  if (
    raw === 'OWNER' ||
    raw === 'ADMIN' ||
    raw === 'OPERATOR' ||
    raw === 'USER' ||
    raw === 'READ_ONLY'
  ) {
    return raw;
  }
  return null;
}

/**
 * Cryptographically verifies a Firebase ID Token (RS256 JWT) against a supplied
 * map of kid -> PEM public key / X.509 certificate.
 * Enforces official Firebase Admin SDK verification rules:
 * - alg === 'RS256'
 * - non-empty kid matching a Google public cert
 * - valid RSA-SHA256 signature
 * - aud === projectId
 * - iss === https://securetoken.google.com/<projectId>
 * - exp > nowSec
 * - iat <= nowSec + 300
 * - auth_time <= nowSec + 300
 * - non-empty sub (<= 128 chars)
 */
export function verifyFirebaseIdTokenWithCerts(
  idToken: string,
  projectId: string,
  certs: Record<string, string>,
  nowMs = Date.now()
): VerifiedFirebaseToken | null {
  if (!idToken || !projectId) return null;
  const parts = idToken.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;

  const header = decodeBase64UrlJson<{ alg?: string; kid?: string; typ?: string }>(headerB64);
  if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    return null;
  }

  const certPem = certs[header.kid];
  if (!certPem) return null;

  const payload = decodeBase64UrlJson<Record<string, unknown>>(payloadB64);
  if (!payload) return null;

  const nowSec = Math.floor(nowMs / 1000);
  const exp = Number(payload.exp);
  const iat = Number(payload.iat);
  const authTime = Number(payload.auth_time ?? iat);
  const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
  const aud = typeof payload.aud === 'string' ? payload.aud.trim() : '';
  const iss = typeof payload.iss === 'string' ? payload.iss.trim() : '';

  if (!sub || sub.length > 128) return null;
  if (aud !== projectId) return null;
  if (iss !== `https://securetoken.google.com/${projectId}`) return null;
  if (!Number.isFinite(exp) || exp <= nowSec) return null;
  if (!Number.isFinite(iat) || iat > nowSec + 300) return null;
  if (!Number.isFinite(authTime) || authTime > nowSec + 300) return null;

  try {
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${headerB64}.${payloadB64}`, 'utf8');
    verifier.end();
    const sigBuf = Buffer.from(sigB64, 'base64url');
    const validSig = verifier.verify(certPem, sigBuf);
    if (!validSig) return null;
  } catch {
    return null;
  }

  const firebaseMeta =
    payload.firebase && typeof payload.firebase === 'object'
      ? (payload.firebase as Record<string, unknown>)
      : null;

  return {
    uid: sub,
    email: typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : null,
    emailVerified: Boolean(payload.email_verified),
    name: typeof payload.name === 'string' ? payload.name.trim() : null,
    roleClaim: parseRoleClaim(payload.role),
    suspendedClaim: Boolean(payload.suspended),
    authTime,
    issuedAt: iat,
    expiresAt: exp,
    signInProvider:
      firebaseMeta && typeof firebaseMeta.sign_in_provider === 'string'
        ? firebaseMeta.sign_in_provider
        : null,
  };
}

/**
 * Cryptographically verifies a Firebase ID token via Firebase Admin SDK
 * (validates against Google public certs over HTTPS with zero IAM required).
 */
export async function verifyFirebaseIdToken(
  idToken: string
): Promise<VerifiedFirebaseToken | null> {
  const projectId = getFirebaseProjectId();
  if (!projectId) return null;
  if (!idToken || idToken.split('.').length !== 3) return null;

  try {
    const decoded = await adminAuth.verifyIdToken(idToken);
    return {
      uid: decoded.uid,
      email: typeof decoded.email === 'string' ? decoded.email.trim().toLowerCase() : null,
      emailVerified: Boolean(decoded.email_verified),
      name: typeof decoded.name === 'string' ? decoded.name.trim() : null,
      roleClaim: parseRoleClaim(decoded.role),
      suspendedClaim: Boolean(decoded.suspended),
      authTime: Number(decoded.auth_time ?? decoded.iat ?? 0),
      issuedAt: Number(decoded.iat ?? 0),
      expiresAt: Number(decoded.exp ?? 0),
      signInProvider: decoded.firebase?.sign_in_provider ?? null,
    };
  } catch {
    try {
      const certs = await fetchGooglePublicCerts();
      return verifyFirebaseIdTokenWithCerts(idToken, projectId, certs);
    } catch (err) {
      logStructured('warn', 'firebase_id_token_verify_error', {
        message: err instanceof Error ? err.message : 'unknown',
      });
      return null;
    }
  }
}

export interface AppCheckVerificationResult {
  enforced: boolean;
  ok: boolean;
  appId?: string;
  reason?: string;
}

export type AppCheckVerifierFn = (token: string) => Promise<{ appId: string }>;

/**
 * Cryptographically verifies a Firebase App Check JWT header using the official
 * Firebase Admin SDK (`adminAppCheck.verifyToken`) whenever
 * FIREBASE_APP_CHECK_ENFORCED=true (or when `forceEnforce` is explicitly set).
 * Fails closed on missing, malformed, forged, unsigned, expired, or wrong-project tokens.
 */
export async function verifyAppCheckToken(
  headerValue: string | undefined,
  options?: { forceEnforce?: boolean; verifier?: AppCheckVerifierFn }
): Promise<AppCheckVerificationResult> {
  const enforced = options?.forceEnforce ?? isFirebaseAppCheckEnforced();
  if (!enforced) return { enforced: false, ok: true };

  const token = (headerValue ?? '').trim();
  if (!token) {
    return {
      enforced: true,
      ok: false,
      reason: 'Missing X-Firebase-AppCheck attestation token.',
    };
  }
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => !p)) {
    return {
      enforced: true,
      ok: false,
      reason: 'Malformed X-Firebase-AppCheck token.',
    };
  }

  try {
    const verifier: AppCheckVerifierFn =
      options?.verifier ?? (async (t: string) => adminAppCheck.verifyToken(t));
    const verified = await verifier(token);
    if (!verified || typeof verified.appId !== 'string' || !verified.appId.trim()) {
      return {
        enforced: true,
        ok: false,
        reason: 'Firebase App Check verification returned an empty appId.',
      };
    }
    return {
      enforced: true,
      ok: true,
      appId: verified.appId,
    };
  } catch (err) {
    logStructured('warn', 'firebase_app_check_verify_failed', {
      message: err instanceof Error ? err.message : 'invalid_token',
    });
    return {
      enforced: true,
      ok: false,
      reason: 'Invalid, forged, or expired X-Firebase-AppCheck attestation token.',
    };
  }
}

export interface VerifiedGoogleOidcToken {
  email: string | null;
  emailVerified: boolean;
  sub: string;
  aud: string;
  iss: string;
  expiresAt: number;
  issuedAt: number;
}

let googleOauthCertCache: CertCache | null = null;

async function fetchGoogleOauthPublicCerts(now = Date.now()): Promise<Record<string, string>> {
  if (googleOauthCertCache && now < googleOauthCertCache.expiresAt) {
    return googleOauthCertCache.certs;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(GOOGLE_OAUTH_CERTS_URL, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch Google OAuth X.509 certs (HTTP ${res.status})`);
    }
    const certs = (await res.json()) as Record<string, string>;
    const maxAgeSec = parseMaxAgeSeconds(res.headers.get('cache-control'));
    googleOauthCertCache = {
      certs,
      expiresAt: now + maxAgeSec * 1000,
    };
    return certs;
  } finally {
    clearTimeout(timer);
  }
}

function normalizeAudience(aud: string): string {
  return aud.trim().replace(/\/+$/, '');
}

/**
 * Cryptographically verifies a Google Cloud Scheduler / IAM OIDC Bearer JWT
 * against Google OAuth2 X.509 certificates. Fails closed on missing/mismatched
 * audience, issuer, signature, expiry, or service account email.
 */
export function verifyGoogleOidcTokenWithCerts(
  idToken: string,
  certs: Record<string, string>,
  options: {
    expectedAudience: string;
    expectedEmail?: string;
    nowMs?: number;
  }
): VerifiedGoogleOidcToken | null {
  const expectedAudience = normalizeAudience(options.expectedAudience);
  if (!idToken || !expectedAudience) return null;
  const parts = idToken.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;

  const header = decodeBase64UrlJson<{ alg?: string; kid?: string }>(headerB64);
  if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    return null;
  }
  const certPem = certs[header.kid];
  if (!certPem) return null;

  const payload = decodeBase64UrlJson<Record<string, unknown>>(payloadB64);
  if (!payload) return null;

  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const exp = Number(payload.exp);
  const iat = Number(payload.iat);
  const iss = typeof payload.iss === 'string' ? payload.iss.trim() : '';
  const aud = typeof payload.aud === 'string' ? normalizeAudience(payload.aud) : '';
  const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
  const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : null;
  const emailVerified = Boolean(payload.email_verified);

  if (iss !== 'https://accounts.google.com' && iss !== 'accounts.google.com') return null;
  if (!aud || aud !== expectedAudience) return null;
  if (!sub || sub.length > 128) return null;
  if (!Number.isFinite(exp) || exp <= nowSec) return null;
  if (!Number.isFinite(iat) || iat > nowSec + 300) return null;

  const expectedEmail = (options.expectedEmail ?? '').trim().toLowerCase();
  if (expectedEmail && (!emailVerified || email !== expectedEmail)) {
    return null;
  }

  try {
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${headerB64}.${payloadB64}`, 'utf8');
    verifier.end();
    const sigBuf = Buffer.from(sigB64, 'base64url');
    if (!verifier.verify(certPem, sigBuf)) return null;
  } catch {
    return null;
  }

  return {
    email,
    emailVerified,
    sub,
    aud,
    iss,
    expiresAt: exp,
    issuedAt: iat,
  };
}

export async function verifyGoogleOidcToken(
  idToken: string,
  options?: { expectedAudience?: string; expectedEmail?: string; nowMs?: number }
): Promise<VerifiedGoogleOidcToken | null> {
  const expectedAudience = (
    options?.expectedAudience ??
    process.env.WORKER_OIDC_AUDIENCE ??
    ''
  ).trim();
  if (!expectedAudience) return null;
  const expectedEmail = (
    options?.expectedEmail ??
    process.env.WORKER_OIDC_SERVICE_ACCOUNT ??
    ''
  ).trim();
  try {
    const certs = await fetchGoogleOauthPublicCerts(options?.nowMs);
    return verifyGoogleOidcTokenWithCerts(idToken, certs, {
      expectedAudience,
      expectedEmail: expectedEmail || undefined,
      nowMs: options?.nowMs,
    });
  } catch (err) {
    logStructured('warn', 'google_oidc_verify_error', {
      message: err instanceof Error ? err.message : 'unknown',
    });
    return null;
  }
}

