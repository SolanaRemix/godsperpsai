import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { getSessionSecret } from './env.ts';
import {
  getFirebaseAuthStatus,
  verifyAppCheckToken,
  VerifiedFirebaseToken,
  verifyFirebaseIdToken,
} from './firebaseAuth.ts';
import { DurableStore } from './store.ts';
import {
  AuthCapabilities,
  AuthStatusPublic,
  AuthUserPublic,
  AuthUserRecord,
  DEFAULT_OWNER_EMAIL,
  UserRole,
} from './types.ts';

const ROLE_RANK: Record<UserRole, number> = {
  READ_ONLY: 1,
  USER: 1,
  OPERATOR: 2,
  ADMIN: 3,
  OWNER: 4,
};

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const PASSWORD_RESET_TTL_MS = 15 * 60 * 1000;
const EMAIL_VERIFY_TTL_MS = 15 * 60 * 1000;

interface TokenPayload {
  sub: string;
  username: string;
  role: UserRole;
  exp: number;
  src: 'ENV' | 'DB_CLAIMED';
  tv?: number;
}

// Sliding-window in-memory rate limiter for authentication endpoints
const authRateBuckets = new Map<string, number[]>();

export function checkAuthRateLimit(
  key: string,
  maxAttempts = 20,
  windowMs = 5 * 60 * 1000,
  now = Date.now()
): { allowed: boolean; remaining: number; retryAfterSec: number } {
  const cutoff = now - windowMs;
  const history = (authRateBuckets.get(key) ?? []).filter((ts) => ts > cutoff);
  if (history.length >= maxAttempts) {
    const oldest = history[0] ?? now;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    authRateBuckets.set(key, history);
    return { allowed: false, remaining: 0, retryAfterSec };
  }
  history.push(now);
  authRateBuckets.set(key, history);
  return { allowed: true, remaining: Math.max(0, maxAttempts - history.length), retryAfterSec: 0 };
}

export function resetAuthRateLimiter(): void {
  authRateBuckets.clear();
}

export function authRateLimitMiddleware(
  bucketPrefix: string,
  maxAttempts = 20,
  windowMs = 5 * 60 * 1000
) {
  return (req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const key = `${bucketPrefix}:${ip}`;
    const result = checkAuthRateLimit(key, maxAttempts, windowMs);
    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfterSec));
      res.status(429).json({
        error: `Too many authentication attempts. Try again in ${result.retryAfterSec}s.`,
        code: 'RATE_LIMITED',
        retryAfterSec: result.retryAfterSec,
      });
      return;
    }
    next();
  };
}

const WEAK_PASSWORDS = new Set([
  'password',
  'password123',
  '12345678',
  '123456789',
  '1234567890',
  'qwerty123',
  'admin123',
  'letmein123',
  'changeme',
  'godsperps',
]);

export function validatePasswordStrength(
  password: string,
  requireStrongComplexity = false
): { ok: boolean; error?: string } {
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    return { ok: false, error: 'Password must be between 8 and 128 characters.' };
  }
  if (WEAK_PASSWORDS.has(password.trim().toLowerCase())) {
    return { ok: false, error: 'Password is too common. Choose a stronger unique password.' };
  }
  if (/^(.)\1+$/.test(password)) {
    return { ok: false, error: 'Password cannot consist of a single repeated character.' };
  }
  if (requireStrongComplexity) {
    const hasUpper = /[A-Z]/.test(password);
    const hasLower = /[a-z]/.test(password);
    const hasDigit = /\d/.test(password);
    const hasSymbol = /[^A-Za-z0-9]/.test(password);
    if (!hasUpper || !hasLower || !hasDigit || !hasSymbol || password.length < 10) {
      return {
        ok: false,
        error:
          'Strong password required: at least 10 characters including uppercase, lowercase, number, and symbol.',
      };
    }
  }
  return { ok: true };
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function hashPassword(password: string, salt?: string): { hash: string; salt: string } {
  const actualSalt = salt ?? crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, actualSalt, 64).toString('hex');
  return { hash: derived, salt: actualSalt };
}

export function verifyPassword(password: string, storedHash: string, storedSalt: string): boolean {
  const derived = crypto.scryptSync(password, storedSalt, 64);
  const expected = Buffer.from(storedHash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function isValidEmail(val: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(val);
}

function signToken(payload: TokenPayload): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(body)
    .digest('base64url');
  return `${body}.${sig}`;
}

export function verifySessionToken(token: string): TokenPayload | null {
  if (!token || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(body)
    .digest('base64url');
  if (!timingSafeStringEqual(sig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TokenPayload;
    if (!parsed || typeof parsed.exp !== 'number' || Date.now() > parsed.exp) return null;
    if (!parsed.sub || !parsed.role || !ROLE_RANK[parsed.role]) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function hasMinRole(role: UserRole, required: UserRole): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[required];
}

export interface AuthedRequest extends Request {
  authUser?: AuthUserPublic;
}

export function getEnvOwnerPasscode(): string {
  return (process.env.GODS_OWNER_PASSCODE ?? '').trim();
}

export function getPrimaryAdminEmail(): string {
  const configured = (process.env.GODS_OWNER_EMAIL ?? '').trim().toLowerCase();
  return configured && isValidEmail(configured) ? configured : DEFAULT_OWNER_EMAIL;
}

function toPublicUser(
  u: AuthUserRecord,
  sourceOverride?: 'ENV' | 'DB_CLAIMED' | 'FIREBASE',
  isSetAdmin = false
): AuthUserPublic {
  return {
    id: u.id,
    username: u.username,
    firebaseUid: u.firebaseUid ?? null,
    email: u.email ?? (isValidEmail(u.username) ? u.username : null),
    emailVerified: Boolean(u.emailVerified),
    passwordChangedAt: u.passwordChangedAt ?? null,
    role: u.role,
    isSetAdmin,
    createdAt: u.createdAt,
    lastLoginAt: u.lastLoginAt,
    active: u.active,
    suspended: Boolean(u.suspended),
    suspensionReason: u.suspensionReason ?? null,
    source: sourceOverride ?? (u.firebaseUid ? 'FIREBASE' : 'DB_CLAIMED'),
  };
}

export class AuthService {
  private store: DurableStore;

  constructor(store: DurableStore) {
    this.store = store;
    this.ensureDesignatedOwnerRole();
  }

  /**
   * Ensures only the single designated primary admin (gxqstudio@gmail.com / GODS_OWNER_EMAIL)
   * holds verified Set-Admin OWNER authority when a verified primary-admin account exists,
   * and demotes any unauthorized duplicate OWNER records.
   */
  ensureDesignatedOwnerRole(): void {
    const primaryAdmin = getPrimaryAdminEmail();
    const users = this.getUsers();
    const verifiedPrimary = users.filter(
      (u) =>
        u.active &&
        !u.suspended &&
        Boolean(u.firebaseUid) &&
        Boolean(u.emailVerified) &&
        ((u.email && u.email.toLowerCase() === primaryAdmin) ||
          u.username.toLowerCase() === primaryAdmin)
    );
    const needsPromotion = verifiedPrimary.filter((u) => u.role !== 'OWNER');
    const unauthorizedOwners =
      verifiedPrimary.length > 0
        ? users.filter(
            (u) =>
              u.role === 'OWNER' &&
              !(
                (u.email && u.email.toLowerCase() === primaryAdmin) ||
                u.username.toLowerCase() === primaryAdmin
              )
          )
        : [];
    if (needsPromotion.length === 0 && unauthorizedOwners.length === 0) return;

    this.store.mutate((s) => {
      for (const rec of s.authUsers ?? []) {
        if (needsPromotion.some((c) => c.id === rec.id)) {
          rec.role = 'OWNER';
          rec.email = primaryAdmin;
          rec.emailVerified = true;
        }
        if (unauthorizedOwners.some((c) => c.id === rec.id)) {
          rec.role = 'ADMIN';
          rec.tokenVersion = (rec.tokenVersion ?? 1) + 1;
        }
      }
    });
    if (needsPromotion.length > 0) {
      this.store.appendAudit({
        category: 'AUTH',
        severity: 'INFO',
        message: `Designated primary Set-Admin (${primaryAdmin}) synchronized to OWNER role.`,
      });
    }
    if (unauthorizedOwners.length > 0) {
      this.store.appendAudit({
        category: 'SECURITY',
        severity: 'WARN',
        message: `Demoted ${unauthorizedOwners.length} non-designated OWNER record(s) to enforce single Set-Admin (${primaryAdmin}).`,
      });
    }
  }

  private getUsers(): AuthUserRecord[] {
    return this.store.getState().authUsers ?? [];
  }

  /**
   * Resolves the single authoritative Set-Admin record ID from server state.
   * Priority:
   *  1. Active, unsuspended OWNER record matching getPrimaryAdminEmail() (gxqstudio@gmail.com / GODS_OWNER_EMAIL).
   *  2. Earliest active, unsuspended claimed bootstrap OWNER record when no primary-email OWNER record exists.
   * No secondary ADMIN, OPERATOR, USER, or duplicate OWNER can ever satisfy this check.
   */
  private getSingleSetAdminRecordId(): string | null {
    const primaryAdmin = getPrimaryAdminEmail();
    const activeOwners = this.getUsers().filter((u) => u.active && !u.suspended && u.role === 'OWNER');
    if (activeOwners.length === 0) return null;
    const primaryMatch = activeOwners.find(
      (u) =>
        (u.email && u.email.toLowerCase() === primaryAdmin) ||
        u.username.toLowerCase() === primaryAdmin
    );
    if (primaryMatch) return primaryMatch.id;
    const sorted = [...activeOwners].sort((a, b) => a.createdAt - b.createdAt);
    return sorted[0]?.id ?? null;
  }

  private isSetAdminRecord(u: AuthUserRecord): boolean {
    if (!u.active || u.suspended || u.role !== 'OWNER') return false;
    return this.getSingleSetAdminRecordId() === u.id;
  }

  /**
   * Single server-verified Set-Admin authority check.
   * Always re-verifies against live server state (never trusts client claims or secondary roles).
   */
  isSetAdminUser(user: AuthUserPublic | null | undefined): boolean {
    if (!user || !user.active || user.suspended) return false;
    if (user.source === 'ENV' && user.id === 'env-owner' && user.role === 'OWNER') {
      return Boolean(getEnvOwnerPasscode());
    }
    const rec = this.getUsers().find((u) => u.id === user.id);
    if (!rec) return false;
    return this.isSetAdminRecord(rec);
  }

  getCapabilities(user: AuthUserPublic | null | undefined): AuthCapabilities {
    const setAdmin = this.isSetAdminUser(user);
    const activeNonSuspended = Boolean(user && user.active && !user.suspended);
    const operatorOrAbove = Boolean(
      setAdmin || (activeNonSuspended && user && hasMinRole(user.role, 'OPERATOR'))
    );
    return {
      canManageBot: setAdmin,
      canManageUsers: setAdmin,
      canSwitchNetwork: setAdmin,
      canConfigureAlerts: setAdmin,
      canManageInfra: setAdmin,
      canOperateTrading: operatorOrAbove,
      canTriggerKillSwitch: operatorOrAbove,
      canClearKillSwitch: setAdmin,
      canExportAudit: setAdmin,
    };
  }

  private findUserByIdentifier(identifier: string): AuthUserRecord | undefined {
    const clean = identifier.trim().toLowerCase();
    return this.getUsers().find(
      (u) =>
        u.active &&
        !u.suspended &&
        (u.username.toLowerCase() === clean || (u.email && u.email.toLowerCase() === clean))
    );
  }

  isSetupRequired(): boolean {
    if (getEnvOwnerPasscode()) return false;
    return !this.getUsers().some((u) => u.role === 'OWNER' && u.active && !u.suspended);
  }

  getStatus(req: AuthedRequest): AuthStatusPublic {
    const fb = getFirebaseAuthStatus();
    const setAdmin = this.isSetAdminUser(req.authUser);
    const primaryAdmin = getPrimaryAdminEmail();
    const userPublic = req.authUser ? { ...req.authUser, isSetAdmin: setAdmin } : null;
    return {
      authenticated: Boolean(userPublic),
      user: userPublic,
      isSetAdmin: setAdmin,
      setAdminEmail: primaryAdmin,
      capabilities: this.getCapabilities(userPublic),
      setupRequired: this.isSetupRequired(),
      envOwnerConfigured: Boolean(getEnvOwnerPasscode()),
      enforcementActive: true,
      defaultOwnerEmail: primaryAdmin,
      firebaseConfigured: fb.configured,
      firebaseAppCheckEnforced: fb.appCheckEnforced,
    };
  }

  /**
   * First-run Owner bootstrap (defaults to gxqstudio@gmail.com).
   * Never hardcodes a password; requires a fresh strong password at setup time and locks permanently once claimed.
   */
  claimInitialOwner(
    usernameOrEmail: string,
    password: string
  ): { ok: boolean; status: number; token?: string; user?: AuthUserPublic; error?: string } {
    if (getEnvOwnerPasscode()) {
      return {
        ok: false,
        status: 403,
        error: 'GODS_OWNER_PASSCODE is configured via server environment. Sign in instead of claiming.',
      };
    }
    if (!this.isSetupRequired()) {
      return {
        ok: false,
        status: 409,
        error: 'Owner account has already been claimed. Sign in with existing credentials.',
      };
    }
    const primaryAdmin = getPrimaryAdminEmail();
    const cleanInput = (usernameOrEmail || primaryAdmin).trim().toLowerCase();
    if (!/^[a-z0-9._@-]{3,80}$/.test(cleanInput)) {
      return {
        ok: false,
        status: 400,
        error: 'Owner email or username must be 3–80 valid characters.',
      };
    }
    const pwCheck = validatePasswordStrength(password, true);
    if (!pwCheck.ok) {
      return { ok: false, status: 400, error: pwCheck.error };
    }

    const email = isValidEmail(cleanInput) ? cleanInput : primaryAdmin;
    const { hash, salt } = hashPassword(password);
    const now = Date.now();
    const record: AuthUserRecord = {
      id: `usr-${crypto.randomBytes(4).toString('hex')}`,
      username: cleanInput,
      email,
      emailVerified: true,
      tokenVersion: 1,
      passwordChangedAt: now,
      role: 'OWNER',
      passwordHash: hash,
      passwordSalt: salt,
      createdAt: now,
      lastLoginAt: now,
      active: true,
    };
    this.store.mutate((s) => {
      const list = s.authUsers ?? [];
      list.push(record);
      s.authUsers = list;
    });
    this.store.appendAudit({
      category: 'AUTH',
      severity: 'INFO',
      message: `Initial OWNER account claimed (${cleanInput} / ${email}). Setup endpoint is now locked.`,
    });

    const pub = toPublicUser(record, 'DB_CLAIMED', this.isSetAdminRecord(record));
    const token = signToken({
      sub: pub.id,
      username: pub.username,
      role: pub.role,
      exp: now + SESSION_TTL_MS,
      src: 'DB_CLAIMED',
      tv: 1,
    });
    return { ok: true, status: 201, token, user: pub };
  }

  login(
    identifier: string,
    password: string
  ): { ok: boolean; status: number; token?: string; user?: AuthUserPublic; error?: string } {
    const cleanUser = identifier.trim().toLowerCase();
    const envPass = getEnvOwnerPasscode();
    const now = Date.now();

    // Env passcode always overrides any claimed fallback hash for OWNER sign-in
    const primaryAdmin = getPrimaryAdminEmail();
    const envOwnerUsername = (process.env.GODS_OWNER_USERNAME ?? 'owner').trim().toLowerCase();
    if (
      envPass &&
      (cleanUser === 'owner' ||
        cleanUser === envOwnerUsername ||
        cleanUser === primaryAdmin)
    ) {
      if (timingSafeStringEqual(password, envPass)) {
        const pub: AuthUserPublic = {
          id: 'env-owner',
          username: cleanUser,
          email: primaryAdmin,
          emailVerified: true,
          passwordChangedAt: null,
          role: 'OWNER',
          isSetAdmin: true,
          createdAt: now,
          lastLoginAt: now,
          active: true,
          source: 'ENV',
        };
        const token = signToken({
          sub: pub.id,
          username: pub.username,
          role: 'OWNER',
          exp: now + SESSION_TTL_MS,
          src: 'ENV',
          tv: 1,
        });
        this.store.appendAudit({
          category: 'AUTH',
          severity: 'INFO',
          message: `Set-Admin signed in via environment passcode (${cleanUser}).`,
        });
        return { ok: true, status: 200, token, user: pub };
      }
    }

    const user = this.findUserByIdentifier(cleanUser);
    if (!user || !verifyPassword(password, user.passwordHash, user.passwordSalt)) {
      this.store.appendAudit({
        category: 'AUTH',
        severity: 'WARN',
        message: `Failed sign-in attempt for user "${cleanUser.slice(0, 40)}".`,
      });
      return { ok: false, status: 401, error: 'Invalid credentials.' };
    }

    const tokenVersion = user.tokenVersion ?? 1;
    this.store.mutate((s) => {
      const target = (s.authUsers ?? []).find((u) => u.id === user.id);
      if (target) {
        target.lastLoginAt = now;
        if (!target.tokenVersion) target.tokenVersion = 1;
      }
    });

    const pub = toPublicUser({ ...user, lastLoginAt: now }, undefined, this.isSetAdminRecord(user));
    const token = signToken({
      sub: pub.id,
      username: pub.username,
      role: pub.role,
      exp: now + SESSION_TTL_MS,
      src: 'DB_CLAIMED',
      tv: tokenVersion,
    });
    this.store.appendAudit({
      category: 'AUTH',
      severity: 'INFO',
      message: `User "${pub.username}" (${pub.role}) signed in.`,
    });
    return { ok: true, status: 200, token, user: pub };
  }

  /**
   * Public self-service registration for individual multi-user Smart Wallet accounts.
   * Always assigns the non-privileged 'USER' role (never elevates to OPERATOR/ADMIN/OWNER).
   */
  registerUser(
    username: string,
    password: string,
    emailInput?: string
  ): { ok: boolean; status: number; token?: string; user?: AuthUserPublic; error?: string } {
    const cleanUser = username.trim().toLowerCase();
    if (!/^[a-z0-9._@-]{3,80}$/.test(cleanUser)) {
      return {
        ok: false,
        status: 400,
        error: 'Username must be 3–80 characters (letters, numbers, . _ @ -).',
      };
    }
    const cleanEmail = (emailInput ?? (isValidEmail(cleanUser) ? cleanUser : '')).trim().toLowerCase();
    if (cleanEmail && !isValidEmail(cleanEmail)) {
      return { ok: false, status: 400, error: 'Provide a valid email address.' };
    }

    const primaryAdmin = getPrimaryAdminEmail();
    const reservedOwner = (process.env.GODS_OWNER_USERNAME ?? 'owner').trim().toLowerCase();
    if (
      cleanUser === 'owner' ||
      cleanUser === reservedOwner ||
      cleanUser === primaryAdmin ||
      cleanEmail === primaryAdmin
    ) {
      return {
        ok: false,
        status: 409,
        error: 'This username/email is reserved for the system owner.',
      };
    }

    const pwCheck = validatePasswordStrength(password, true);
    if (!pwCheck.ok) {
      return { ok: false, status: 400, error: pwCheck.error };
    }

    if (
      this.getUsers().some(
        (u) =>
          u.username.toLowerCase() === cleanUser ||
          (cleanEmail && u.email && u.email.toLowerCase() === cleanEmail)
      )
    ) {
      return {
        ok: false,
        status: 409,
        error: 'Account with that username or email already exists.',
      };
    }

    const { hash, salt } = hashPassword(password);
    const now = Date.now();
    const rec: AuthUserRecord = {
      id: `usr-${crypto.randomBytes(6).toString('hex')}`,
      username: cleanUser,
      email: cleanEmail || null,
      emailVerified: false,
      tokenVersion: 1,
      passwordChangedAt: now,
      role: 'USER',
      passwordHash: hash,
      passwordSalt: salt,
      createdAt: now,
      lastLoginAt: now,
      active: true,
    };
    this.store.mutate((s) => {
      const list = s.authUsers ?? [];
      list.push(rec);
      s.authUsers = list;
    });
    this.store.appendAudit({
      category: 'AUTH',
      severity: 'INFO',
      message: `New multi-user account registered: "${cleanUser}" (role: USER).`,
    });

    const pub = toPublicUser(rec);
    const token = signToken({
      sub: pub.id,
      username: pub.username,
      role: 'USER',
      exp: now + SESSION_TTL_MS,
      src: 'DB_CLAIMED',
      tv: 1,
    });
    return { ok: true, status: 201, token, user: pub };
  }

  /**
   * Authenticated password change from Account Security.
   * Verifies current password, enforces strong new password, updates scrypt hash,
   * and increments tokenVersion to revoke all previously issued tokens.
   */
  changePassword(
    actor: AuthUserPublic,
    currentPassword: string,
    newPassword: string
  ): { ok: boolean; status: number; token?: string; user?: AuthUserPublic; error?: string } {
    if (actor.source === 'ENV') {
      return {
        ok: false,
        status: 400,
        error: 'Environment-configured OWNER password must be rotated via server environment variables.',
      };
    }
    const existing = this.getUsers().find((u) => u.id === actor.id && u.active);
    if (!existing) {
      return { ok: false, status: 404, error: 'Account record not found.' };
    }
    if (!verifyPassword(currentPassword, existing.passwordHash, existing.passwordSalt)) {
      this.store.appendAudit({
        category: 'AUTH',
        severity: 'WARN',
        message: `Rejected password change for "${actor.username}": current password mismatch.`,
      });
      return { ok: false, status: 401, error: 'Current password is incorrect.' };
    }
    if (currentPassword === newPassword) {
      return { ok: false, status: 400, error: 'New password must be different from current password.' };
    }
    const pwCheck = validatePasswordStrength(newPassword, true);
    if (!pwCheck.ok) {
      return { ok: false, status: 400, error: pwCheck.error };
    }

    const { hash, salt } = hashPassword(newPassword);
    const now = Date.now();
    const nextTokenVersion = (existing.tokenVersion ?? 1) + 1;
    let updatedRec: AuthUserRecord | null = null;
    this.store.mutate((s) => {
      const target = (s.authUsers ?? []).find((u) => u.id === existing.id);
      if (!target) return;
      target.passwordHash = hash;
      target.passwordSalt = salt;
      target.tokenVersion = nextTokenVersion;
      target.passwordChangedAt = now;
      target.passwordResetTokenHash = null;
      target.passwordResetExpiresAt = null;
      updatedRec = { ...target };
    });

    this.store.appendAudit({
      category: 'AUTH',
      severity: 'INFO',
      message: `Password changed for "${actor.username}". All previous sessions revoked (tokenVersion=${nextTokenVersion}).`,
    });

    const pub = toPublicUser(updatedRec ?? existing);
    const freshToken = signToken({
      sub: pub.id,
      username: pub.username,
      role: pub.role,
      exp: now + SESSION_TTL_MS,
      src: 'DB_CLAIMED',
      tv: nextTokenVersion,
    });
    return { ok: true, status: 200, token: freshToken, user: pub };
  }

  /**
   * Immediately revokes all active Bearer session tokens for the authenticated user
   * by incrementing their server-side tokenVersion.
   */
  revokeAllSessions(actor: AuthUserPublic): {
    ok: boolean;
    status: number;
    tokenVersion?: number;
    error?: string;
  } {
    if (actor.source === 'ENV') {
      return {
        ok: false,
        status: 400,
        error: 'Rotate SESSION_SECRET on the server to revoke environment-owner sessions.',
      };
    }
    const existing = this.getUsers().find((u) => u.id === actor.id && u.active);
    if (!existing) {
      return { ok: false, status: 404, error: 'Account record not found.' };
    }
    const nextTokenVersion = (existing.tokenVersion ?? 1) + 1;
    this.store.mutate((s) => {
      const target = (s.authUsers ?? []).find((u) => u.id === existing.id);
      if (target) target.tokenVersion = nextTokenVersion;
    });
    this.store.appendAudit({
      category: 'AUTH',
      severity: 'WARN',
      message: `All active sessions revoked for "${actor.username}" (tokenVersion=${nextTokenVersion}).`,
    });
    return { ok: true, status: 200, tokenVersion: nextTokenVersion };
  }

  /**
   * Requests a time-bounded single-use password reset token (stored ONLY as SHA-256 hash).
   * In non-production mode without SMTP configured, returns a local-dev reset token directly
   * so self-hosted/PAPER users can test password recovery end-to-end.
   */
  requestPasswordReset(identifier: string): {
    ok: boolean;
    status: number;
    expiresAt?: number;
    deliveryMode?: 'LOCAL_DEV_PREVIEW' | 'SMTP_REQUIRED';
    devResetToken?: string;
    message: string;
  } {
    const clean = identifier.trim().toLowerCase();
    const user = this.findUserByIdentifier(clean);
    const now = Date.now();
    const expiresAt = now + PASSWORD_RESET_TTL_MS;

    if (!user) {
      // Constant-shape response avoids username enumeration in production
      return {
        ok: true,
        status: 200,
        expiresAt,
        deliveryMode: process.env.NODE_ENV === 'production' ? 'SMTP_REQUIRED' : 'LOCAL_DEV_PREVIEW',
        message: 'If an account matches that username or email, a password reset token has been issued.',
      };
    }

    const rawToken = crypto.randomBytes(16).toString('hex');
    const tokenHash = sha256Hex(rawToken);
    this.store.mutate((s) => {
      const target = (s.authUsers ?? []).find((u) => u.id === user.id);
      if (!target) return;
      target.passwordResetTokenHash = tokenHash;
      target.passwordResetExpiresAt = expiresAt;
    });
    this.store.appendAudit({
      category: 'AUTH',
      severity: 'WARN',
      message: `Password reset requested for "${user.username}" (expires in 15m).`,
    });

    const isProd = process.env.NODE_ENV === 'production';
    const isPrivilegedAccount =
      this.isSetAdminRecord(user) || hasMinRole(user.role, 'OPERATOR');
    const allowLocalPreview = !isProd && !isPrivilegedAccount;
    return {
      ok: true,
      status: 200,
      expiresAt,
      deliveryMode: allowLocalPreview ? 'LOCAL_DEV_PREVIEW' : 'SMTP_REQUIRED',
      ...(allowLocalPreview ? { devResetToken: rawToken } : {}),
      message: allowLocalPreview
        ? 'Password reset token generated (local non-privileged preview mode — never logged or stored in plaintext).'
        : 'Password reset token generated. Privileged and production accounts require out-of-band delivery or Set-Admin rotation.',
    };
  }

  confirmPasswordReset(
    identifier: string,
    resetToken: string,
    newPassword: string
  ): { ok: boolean; status: number; error?: string } {
    const user = this.findUserByIdentifier(identifier);
    if (!user || !user.passwordResetTokenHash || !user.passwordResetExpiresAt) {
      return { ok: false, status: 400, error: 'Invalid or expired password reset token.' };
    }
    const now = Date.now();
    if (now > user.passwordResetExpiresAt) {
      return { ok: false, status: 400, error: 'Password reset token has expired. Request a new one.' };
    }
    const providedHash = sha256Hex(resetToken.trim());
    if (!timingSafeStringEqual(providedHash, user.passwordResetTokenHash)) {
      this.store.appendAudit({
        category: 'AUTH',
        severity: 'WARN',
        message: `Invalid password reset token submitted for "${user.username}".`,
      });
      return { ok: false, status: 401, error: 'Invalid or expired password reset token.' };
    }
    const pwCheck = validatePasswordStrength(newPassword, true);
    if (!pwCheck.ok) {
      return { ok: false, status: 400, error: pwCheck.error };
    }

    const { hash, salt } = hashPassword(newPassword);
    const nextTokenVersion = (user.tokenVersion ?? 1) + 1;
    this.store.mutate((s) => {
      const target = (s.authUsers ?? []).find((u) => u.id === user.id);
      if (!target) return;
      target.passwordHash = hash;
      target.passwordSalt = salt;
      target.tokenVersion = nextTokenVersion;
      target.passwordChangedAt = now;
      target.passwordResetTokenHash = null;
      target.passwordResetExpiresAt = null;
    });
    this.store.appendAudit({
      category: 'AUTH',
      severity: 'INFO',
      message: `Password reset completed for "${user.username}". All prior sessions revoked.`,
    });
    return { ok: true, status: 200 };
  }

  requestEmailVerification(
    actor: AuthUserPublic,
    emailInput?: string
  ): {
    ok: boolean;
    status: number;
    email?: string;
    expiresAt?: number;
    deliveryMode?: 'LOCAL_DEV_PREVIEW' | 'SMTP_REQUIRED';
    devVerificationCode?: string;
    error?: string;
  } {
    if (actor.source === 'ENV') {
      return { ok: true, status: 200, email: DEFAULT_OWNER_EMAIL };
    }
    const user = this.getUsers().find((u) => u.id === actor.id && u.active);
    if (!user) return { ok: false, status: 404, error: 'Account not found.' };
    const email = (emailInput ?? user.email ?? (isValidEmail(user.username) ? user.username : '')).trim().toLowerCase();
    if (!email || !isValidEmail(email)) {
      return { ok: false, status: 400, error: 'Provide a valid email address to verify.' };
    }
    const code = String(crypto.randomInt(100000, 999999));
    const codeHash = sha256Hex(code);
    const expiresAt = Date.now() + EMAIL_VERIFY_TTL_MS;
    this.store.mutate((s) => {
      const target = (s.authUsers ?? []).find((u) => u.id === user.id);
      if (!target) return;
      target.email = email;
      target.emailVerificationCodeHash = codeHash;
      target.emailVerificationExpiresAt = expiresAt;
    });
    this.store.appendAudit({
      category: 'AUTH',
      severity: 'INFO',
      message: `Email verification code issued for "${user.username}" (${email}).`,
    });
    const isProd = process.env.NODE_ENV === 'production';
    const isPrivilegedAccount =
      this.isSetAdminRecord(user) || hasMinRole(user.role, 'OPERATOR');
    const allowLocalPreview = !isProd && !isPrivilegedAccount;
    return {
      ok: true,
      status: 200,
      email,
      expiresAt,
      deliveryMode: allowLocalPreview ? 'LOCAL_DEV_PREVIEW' : 'SMTP_REQUIRED',
      ...(allowLocalPreview ? { devVerificationCode: code } : {}),
    };
  }

  verifyEmailCode(
    actor: AuthUserPublic,
    code: string
  ): { ok: boolean; status: number; user?: AuthUserPublic; error?: string } {
    const user = this.getUsers().find((u) => u.id === actor.id && u.active);
    if (!user || !user.emailVerificationCodeHash || !user.emailVerificationExpiresAt) {
      return { ok: false, status: 400, error: 'No active email verification code. Request a new code.' };
    }
    if (Date.now() > user.emailVerificationExpiresAt) {
      return { ok: false, status: 400, error: 'Verification code expired. Request a new code.' };
    }
    if (!timingSafeStringEqual(sha256Hex(code.trim()), user.emailVerificationCodeHash)) {
      return { ok: false, status: 401, error: 'Invalid verification code.' };
    }
    let updated: AuthUserRecord = user;
    this.store.mutate((s) => {
      const target = (s.authUsers ?? []).find((u) => u.id === user.id);
      if (!target) return;
      target.emailVerified = true;
      target.emailVerificationCodeHash = null;
      target.emailVerificationExpiresAt = null;
      updated = { ...target };
    });
    this.store.appendAudit({
      category: 'AUTH',
      severity: 'INFO',
      message: `Email verified for "${user.username}" (${updated.email ?? 'n/a'}).`,
    });
    return { ok: true, status: 200, user: toPublicUser(updated) };
  }

  createUser(
    actor: AuthUserPublic,
    username: string,
    password: string,
    role: UserRole
  ): { ok: boolean; status: number; user?: AuthUserPublic; error?: string } {
    if (!this.isSetAdminUser(actor)) {
      return { ok: false, status: 403, error: 'Only the server-verified Set-Admin may create user accounts.' };
    }
    if (role === 'OWNER') {
      return { ok: false, status: 403, error: 'Cannot create additional OWNER accounts; single Set-Admin authority is enforced.' };
    }
    const cleanUser = username.trim().toLowerCase();
    if (!/^[a-z0-9._@-]{3,80}$/.test(cleanUser)) {
      return { ok: false, status: 400, error: 'Invalid username format.' };
    }
    const pwCheck = validatePasswordStrength(password, false);
    if (!pwCheck.ok) {
      return { ok: false, status: 400, error: pwCheck.error };
    }
    if (this.getUsers().some((u) => u.username.toLowerCase() === cleanUser)) {
      return { ok: false, status: 409, error: 'Username already exists.' };
    }
    const { hash, salt } = hashPassword(password);
    const now = Date.now();
    const rec: AuthUserRecord = {
      id: `usr-${crypto.randomBytes(4).toString('hex')}`,
      username: cleanUser,
      email: isValidEmail(cleanUser) ? cleanUser : null,
      emailVerified: false,
      tokenVersion: 1,
      passwordChangedAt: now,
      role,
      passwordHash: hash,
      passwordSalt: salt,
      createdAt: now,
      lastLoginAt: null,
      active: true,
    };
    this.store.mutate((s) => {
      const list = s.authUsers ?? [];
      list.push(rec);
      s.authUsers = list;
    });
    this.store.appendAudit({
      category: 'AUTH',
      severity: 'INFO',
      message: `Set-Admin ${actor.username} created user ${cleanUser} with role ${role}.`,
    });
    return {
      ok: true,
      status: 201,
      user: toPublicUser(rec, 'DB_CLAIMED', false),
    };
  }

  updateUserRole(
    actor: AuthUserPublic,
    targetUserId: string,
    nextRole: Exclude<UserRole, 'OWNER'>
  ): { ok: boolean; status: number; user?: AuthUserPublic; error?: string } {
    if (!this.isSetAdminUser(actor)) {
      return { ok: false, status: 403, error: 'Only the server-verified Set-Admin may modify user roles.' };
    }
    const target = this.getUsers().find((u) => u.id === targetUserId);
    if (!target) return { ok: false, status: 404, error: 'User not found.' };
    if (this.isSetAdminRecord(target) || target.id === actor.id) {
      return { ok: false, status: 403, error: 'Cannot change the Set-Admin account role.' };
    }
    const prevRole = target.role;
    let updated: AuthUserRecord = target;
    this.store.mutate((s) => {
      const rec = (s.authUsers ?? []).find((u) => u.id === targetUserId);
      if (!rec) return;
      rec.role = nextRole;
      rec.tokenVersion = (rec.tokenVersion ?? 1) + 1;
      updated = { ...rec };
    });
    this.store.appendAudit({
      category: 'AUTH',
      severity: 'WARN',
      message: `Set-Admin ${actor.username} changed role for "${target.username}" from ${prevRole} to ${nextRole} (sessions rotated).`,
    });
    return { ok: true, status: 200, user: toPublicUser(updated, undefined, false) };
  }

  revokeUserSessions(
    actor: AuthUserPublic,
    targetUserId: string
  ): { ok: boolean; status: number; tokenVersion?: number; user?: AuthUserPublic; error?: string } {
    if (!this.isSetAdminUser(actor)) {
      return { ok: false, status: 403, error: 'Only the server-verified Set-Admin may revoke another user\'s sessions.' };
    }
    const target = this.getUsers().find((u) => u.id === targetUserId);
    if (!target) return { ok: false, status: 404, error: 'User not found.' };
    const nextTokenVersion = (target.tokenVersion ?? 1) + 1;
    let updated: AuthUserRecord = target;
    this.store.mutate((s) => {
      const rec = (s.authUsers ?? []).find((u) => u.id === targetUserId);
      if (!rec) return;
      rec.tokenVersion = nextTokenVersion;
      updated = { ...rec };
    });
    this.store.appendAudit({
      category: 'AUTH',
      severity: 'WARN',
      message: `Set-Admin ${actor.username} revoked all active sessions for "${target.username}" (tokenVersion=${nextTokenVersion}).`,
    });
    return {
      ok: true,
      status: 200,
      tokenVersion: nextTokenVersion,
      user: toPublicUser(updated, undefined, this.isSetAdminRecord(updated)),
    };
  }

  deleteUser(
    actor: AuthUserPublic,
    targetUserId: string
  ): { ok: boolean; status: number; deletedUserId?: string; error?: string } {
    if (!this.isSetAdminUser(actor)) {
      return { ok: false, status: 403, error: 'Only the server-verified Set-Admin may delete user accounts.' };
    }
    const target = this.getUsers().find((u) => u.id === targetUserId);
    if (!target) return { ok: false, status: 404, error: 'User not found.' };
    if (this.isSetAdminRecord(target) || target.id === actor.id) {
      return { ok: false, status: 403, error: 'Cannot delete the Set-Admin account.' };
    }
    this.store.mutate((s) => {
      s.authUsers = (s.authUsers ?? []).filter((u) => u.id !== targetUserId);
    });
    this.store.appendAudit({
      category: 'AUTH',
      severity: 'WARN',
      message: `Set-Admin ${actor.username} deleted user "${target.username}" (role: ${target.role}).`,
    });
    return { ok: true, status: 200, deletedUserId: targetUserId };
  }

  listUsersPublic(): AuthUserPublic[] {
    return this.getUsers().map((u) => toPublicUser(u, undefined, this.isSetAdminRecord(u)));
  }

  /**
   * Re-verifies an authenticated user's password for high-risk actions (e.g. Smart Wallet withdrawals).
   * Delegated Autopilot sessions can NEVER satisfy this check.
   */
  verifyUserPassword(user: AuthUserPublic, password: string): boolean {
    if (!password || typeof password !== 'string') return false;
    if (user.source === 'ENV' && user.id === 'env-owner') {
      const envPass = getEnvOwnerPasscode();
      return Boolean(envPass) && timingSafeStringEqual(password, envPass);
    }
    const record = this.getUsers().find((u) => u.id === user.id && u.active);
    if (!record) return false;
    return verifyPassword(password, record.passwordHash, record.passwordSalt);
  }

  /**
   * Synchronizes a cryptographically verified Firebase ID token into the internal user table.
   * - Uses Firebase UID as the stable external identity.
   * - Only the verified designated primary admin email (gxqstudio@gmail.com / GODS_OWNER_EMAIL)
   *   receives Set-Admin OWNER privileges; external role claims can NEVER escalate to OWNER or ADMIN.
   * - Rejects suspended users immediately.
   */
  syncFirebaseUser(verified: VerifiedFirebaseToken): {
    ok: boolean;
    status: number;
    user?: AuthUserPublic;
    error?: string;
  } {
    if (verified.suspendedClaim) {
      return { ok: false, status: 403, error: 'Account is suspended by administrator policy.' };
    }
    const now = Date.now();
    const users = this.getUsers();
    let existing = users.find((u) => u.firebaseUid === verified.uid);
    if (!existing && verified.email && verified.emailVerified) {
      existing = users.find(
        (u) =>
          (u.email && u.email.toLowerCase() === verified.email) ||
          u.username.toLowerCase() === verified.email
      );
    }

    const primaryAdmin = getPrimaryAdminEmail();
    const isDesignatedAdmin = Boolean(
      verified.emailVerified &&
        verified.email &&
        verified.email.toLowerCase() === primaryAdmin
    );
    const safeNonAdminClaim: UserRole | null =
      verified.roleClaim === 'OPERATOR' ||
      verified.roleClaim === 'USER' ||
      verified.roleClaim === 'READ_ONLY'
        ? verified.roleClaim
        : null;

    if (existing) {
      if (!existing.active || existing.suspended) {
        return {
          ok: false,
          status: 403,
          error: existing.suspensionReason || 'Account is suspended.',
        };
      }
      let updated: AuthUserRecord = existing;
      this.store.mutate((s) => {
        const target = (s.authUsers ?? []).find((u) => u.id === existing!.id);
        if (!target) return;
        target.firebaseUid = verified.uid;
        target.email = verified.email ?? target.email ?? null;
        target.emailVerified = Boolean(verified.emailVerified || target.emailVerified);
        target.lastLoginAt = now;
        if (isDesignatedAdmin) {
          target.role = 'OWNER';
        } else if (target.role === 'OWNER') {
          // Non-designated Firebase account cannot retain OWNER escalation
          target.role = 'USER';
        } else if (safeNonAdminClaim && target.role !== 'ADMIN') {
          target.role = safeNonAdminClaim;
        }
        updated = { ...target };
      });
      return {
        ok: true,
        status: 200,
        user: toPublicUser(updated, 'FIREBASE', this.isSetAdminRecord(updated)),
      };
    }

    // New user from Firebase Auth: strictly non-privileged USER unless verified designated Set-Admin email
    const assignedRole: UserRole = isDesignatedAdmin
      ? 'OWNER'
      : safeNonAdminClaim ?? 'USER';

    const cleanUsername = (verified.email || `fb_${verified.uid.slice(0, 12)}`).toLowerCase();
    // Firebase-only accounts have an unusable random scrypt hash (cannot sign in via local password endpoint)
    const { hash, salt } = hashPassword(crypto.randomBytes(32).toString('hex'));
    const rec: AuthUserRecord = {
      id: `usr-${crypto.randomBytes(6).toString('hex')}`,
      username: cleanUsername,
      firebaseUid: verified.uid,
      email: verified.email,
      emailVerified: verified.emailVerified,
      tokenVersion: 1,
      passwordChangedAt: null,
      role: assignedRole,
      passwordHash: hash,
      passwordSalt: salt,
      createdAt: now,
      lastLoginAt: now,
      active: true,
      suspended: false,
      suspendedAt: null,
      suspensionReason: null,
    };
    this.store.mutate((s) => {
      const list = s.authUsers ?? [];
      list.push(rec);
      s.authUsers = list;
    });
    this.store.appendAudit({
      category: 'AUTH',
      severity: 'INFO',
      message: `Firebase user linked: uid=${verified.uid.slice(0, 10)}… role=${assignedRole}.`,
    });
    return {
      ok: true,
      status: 201,
      user: toPublicUser(rec, 'FIREBASE', this.isSetAdminRecord(rec)),
    };
  }

  /**
   * Immediately suspends a user account and increments tokenVersion to revoke all active sessions.
   * Strictly bound to server-verified Set-Admin authority.
   */
  suspendUser(
    actor: AuthUserPublic,
    targetUserId: string,
    reason: string
  ): { ok: boolean; status: number; user?: AuthUserPublic; error?: string } {
    if (!this.isSetAdminUser(actor)) {
      return { ok: false, status: 403, error: 'Only the server-verified Set-Admin may suspend users.' };
    }
    const target = this.getUsers().find((u) => u.id === targetUserId);
    if (!target) return { ok: false, status: 404, error: 'User not found.' };
    if (this.isSetAdminRecord(target) || target.id === actor.id) {
      return { ok: false, status: 403, error: 'Cannot suspend the Set-Admin account.' };
    }
    let updated: AuthUserRecord = target;
    const now = Date.now();
    this.store.mutate((s) => {
      const rec = (s.authUsers ?? []).find((u) => u.id === targetUserId);
      if (!rec) return;
      rec.suspended = true;
      rec.active = false;
      rec.suspendedAt = now;
      rec.suspensionReason = reason.trim() || 'Suspended by Set-Admin';
      rec.tokenVersion = (rec.tokenVersion ?? 1) + 1;
      updated = { ...rec };
    });
    this.store.appendAudit({
      category: 'AUTH',
      severity: 'WARN',
      message: `User "${target.username}" suspended by Set-Admin ${actor.username}: ${reason.trim() || 'admin action'}.`,
    });
    return { ok: true, status: 200, user: toPublicUser(updated, undefined, false) };
  }

  unsuspendUser(
    actor: AuthUserPublic,
    targetUserId: string
  ): { ok: boolean; status: number; user?: AuthUserPublic; error?: string } {
    if (!this.isSetAdminUser(actor)) {
      return { ok: false, status: 403, error: 'Only the server-verified Set-Admin may restore users.' };
    }
    const target = this.getUsers().find((u) => u.id === targetUserId);
    if (!target) return { ok: false, status: 404, error: 'User not found.' };
    let updated: AuthUserRecord = target;
    this.store.mutate((s) => {
      const rec = (s.authUsers ?? []).find((u) => u.id === targetUserId);
      if (!rec) return;
      rec.suspended = false;
      rec.active = true;
      rec.suspendedAt = null;
      rec.suspensionReason = null;
      updated = { ...rec };
    });
    this.store.appendAudit({
      category: 'AUTH',
      severity: 'INFO',
      message: `User "${target.username}" unsuspended by Set-Admin ${actor.username}.`,
    });
    return { ok: true, status: 200, user: toPublicUser(updated, undefined, this.isSetAdminRecord(updated)) };
  }

  attachAuthUser = async (req: AuthedRequest, res: Response, next: NextFunction) => {
    // Optional cryptographic Firebase App Check enforcement on protected API mutations
    if (req.path.startsWith('/api/') && req.method !== 'GET' && !req.path.startsWith('/api/internal/')) {
      const appCheck = await verifyAppCheckToken(
        typeof req.headers['x-firebase-appcheck'] === 'string'
          ? req.headers['x-firebase-appcheck']
          : undefined
      );
      if (!appCheck.ok) {
        res.status(401).json({
          error: appCheck.reason || 'Firebase App Check attestation required.',
          code: 'APP_CHECK_FAILED',
        });
        return;
      }
    }

    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      const payload = verifySessionToken(token);
      if (payload) {
        if (payload.src === 'DB_CLAIMED') {
          const rec = this.getUsers().find((u) => u.id === payload.sub && u.active && !u.suspended);
          if (rec && (payload.tv ?? 1) === (rec.tokenVersion ?? 1)) {
            req.authUser = toPublicUser(rec, undefined, this.isSetAdminRecord(rec));
          }
        } else if (payload.src === 'ENV' && payload.sub === 'env-owner' && getEnvOwnerPasscode()) {
          req.authUser = {
            id: payload.sub,
            username: payload.username,
            email: getPrimaryAdminEmail(),
            emailVerified: true,
            passwordChangedAt: null,
            role: 'OWNER',
            isSetAdmin: true,
            createdAt: 0,
            lastLoginAt: null,
            active: true,
            suspended: false,
            source: 'ENV',
          };
        }
      } else if (token.split('.').length === 3) {
        // Cryptographically verify Firebase ID Token (RS256) when FIREBASE_PROJECT_ID is configured
        const verified = await verifyFirebaseIdToken(token);
        if (verified) {
          const synced = this.syncFirebaseUser(verified);
          if (synced.ok && synced.user) {
            req.authUser = synced.user;
          }
        }
      }
    }
    next();
  };

  /**
   * Enforces server-verified Single Set-Admin authority for all privileged Bot App
   * management, user/operator/owner CRUD, routing, pause/resume, and override endpoints.
   */
  requireSetAdmin = () => {
    return (req: AuthedRequest, res: Response, next: NextFunction) => {
      if (!req.authUser) {
        res.status(401).json({
          error: `Authentication required. Sign in as the designated Set-Admin (${getPrimaryAdminEmail()}).`,
          code: 'AUTH_REQUIRED',
          setupRequired: this.isSetupRequired(),
        });
        return;
      }
      if (!req.authUser.active || req.authUser.suspended) {
        res.status(403).json({
          error: req.authUser.suspensionReason || 'Account is suspended.',
          code: 'USER_SUSPENDED',
        });
        return;
      }
      if (!this.isSetAdminUser(req.authUser)) {
        this.store.appendAudit({
          category: 'SECURITY',
          severity: 'WARN',
          message: `Set-Admin RBAC denied: ${req.authUser.username} (${req.authUser.role}) attempted ${req.method} ${req.path} (requires Set-Admin ${getPrimaryAdminEmail()}).`,
        });
        res.status(403).json({
          error: `Set-Admin authority required (${getPrimaryAdminEmail()}). Current role "${req.authUser.role}" cannot perform this management action.`,
          code: 'SET_ADMIN_REQUIRED',
        });
        return;
      }
      next();
    };
  };

  requireRole = (minRole: UserRole) => {
    return (req: AuthedRequest, res: Response, next: NextFunction) => {
      if (!req.authUser) {
        res.status(401).json({
          error: 'Authentication required. Sign in via Operator Access in the header.',
          code: 'AUTH_REQUIRED',
          setupRequired: this.isSetupRequired(),
        });
        return;
      }
      if (!req.authUser.active || req.authUser.suspended) {
        res.status(403).json({
          error: req.authUser.suspensionReason || 'Account is suspended.',
          code: 'USER_SUSPENDED',
        });
        return;
      }
      if (!hasMinRole(req.authUser.role, minRole)) {
        this.store.appendAudit({
          category: 'AUTH',
          severity: 'WARN',
          message: `RBAC denied: ${req.authUser.username} (${req.authUser.role}) attempted ${req.method} ${req.path} (requires ${minRole}).`,
        });
        res.status(403).json({
          error: `Insufficient privileges. Required role: ${minRole} (current: ${req.authUser.role}).`,
          code: 'FORBIDDEN',
        });
        return;
      }
      next();
    };
  };
}

export function securityHeaders(_req: Request, res: Response, next: NextFunction) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  // Avoid X-Frame-Options so AI Studio preview iframe continues to render cleanly
  next();
}
