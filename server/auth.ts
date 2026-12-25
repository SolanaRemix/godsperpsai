import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { getSessionSecret } from './env.ts';
import { DurableStore } from './store.ts';
import { AuthStatusPublic, AuthUserPublic, AuthUserRecord, UserRole } from './types.ts';

const ROLE_RANK: Record<UserRole, number> = {
  READ_ONLY: 1,
  OPERATOR: 2,
  ADMIN: 3,
  OWNER: 4,
};

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

interface TokenPayload {
  sub: string;
  username: string;
  role: UserRole;
  exp: number;
  src: 'ENV' | 'DB_CLAIMED';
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

export class AuthService {
  private store: DurableStore;

  constructor(store: DurableStore) {
    this.store = store;
  }

  private getUsers(): AuthUserRecord[] {
    return this.store.getState().authUsers ?? [];
  }

  isSetupRequired(): boolean {
    if (getEnvOwnerPasscode()) return false;
    return !this.getUsers().some((u) => u.role === 'OWNER' && u.active);
  }

  getStatus(req: AuthedRequest): AuthStatusPublic {
    return {
      authenticated: Boolean(req.authUser),
      user: req.authUser ?? null,
      setupRequired: this.isSetupRequired(),
      envOwnerConfigured: Boolean(getEnvOwnerPasscode()),
      enforcementActive: true,
    };
  }

  claimInitialOwner(
    username: string,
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
    const cleanUser = username.trim().toLowerCase();
    if (!/^[a-z0-9._@-]{3,64}$/.test(cleanUser)) {
      return { ok: false, status: 400, error: 'Username must be 3–64 characters (letters, numbers, . _ @ -).' };
    }
    if (password.length < 8 || password.length > 128) {
      return { ok: false, status: 400, error: 'Password must be at least 8 characters.' };
    }

    const { hash, salt } = hashPassword(password);
    const now = Date.now();
    const record: AuthUserRecord = {
      id: `usr-${crypto.randomBytes(4).toString('hex')}`,
      username: cleanUser,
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
      message: `Initial OWNER account claimed (${cleanUser}). Setup endpoint is now locked.`,
    });

    const pub: AuthUserPublic = {
      id: record.id,
      username: record.username,
      role: record.role,
      createdAt: record.createdAt,
      lastLoginAt: record.lastLoginAt,
      active: true,
      source: 'DB_CLAIMED',
    };
    const token = signToken({
      sub: pub.id,
      username: pub.username,
      role: pub.role,
      exp: now + SESSION_TTL_MS,
      src: 'DB_CLAIMED',
    });
    return { ok: true, status: 201, token, user: pub };
  }

  login(
    username: string,
    password: string
  ): { ok: boolean; status: number; token?: string; user?: AuthUserPublic; error?: string } {
    const cleanUser = username.trim().toLowerCase();
    const envPass = getEnvOwnerPasscode();
    const now = Date.now();

    // Env passcode always overrides any claimed fallback hash for OWNER sign-in
    if (envPass && (cleanUser === 'owner' || cleanUser === (process.env.GODS_OWNER_USERNAME ?? 'owner').toLowerCase())) {
      if (timingSafeStringEqual(password, envPass)) {
        const pub: AuthUserPublic = {
          id: 'env-owner',
          username: cleanUser,
          role: 'OWNER',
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
        });
        this.store.appendAudit({
          category: 'AUTH',
          severity: 'INFO',
          message: `OWNER signed in via environment passcode (${cleanUser}).`,
        });
        return { ok: true, status: 200, token, user: pub };
      }
    }

    const user = this.getUsers().find((u) => u.username === cleanUser && u.active);
    if (!user || !verifyPassword(password, user.passwordHash, user.passwordSalt)) {
      this.store.appendAudit({
        category: 'AUTH',
        severity: 'WARN',
        message: `Failed sign-in attempt for user "${cleanUser.slice(0, 32)}".`,
      });
      return { ok: false, status: 401, error: 'Invalid username or password.' };
    }

    this.store.mutate((s) => {
      const target = (s.authUsers ?? []).find((u) => u.id === user.id);
      if (target) target.lastLoginAt = now;
    });

    const pub: AuthUserPublic = {
      id: user.id,
      username: user.username,
      role: user.role,
      createdAt: user.createdAt,
      lastLoginAt: now,
      active: user.active,
      source: 'DB_CLAIMED',
    };
    const token = signToken({
      sub: pub.id,
      username: pub.username,
      role: pub.role,
      exp: now + SESSION_TTL_MS,
      src: 'DB_CLAIMED',
    });
    this.store.appendAudit({
      category: 'AUTH',
      severity: 'INFO',
      message: `User "${pub.username}" (${pub.role}) signed in.`,
    });
    return { ok: true, status: 200, token, user: pub };
  }

  createUser(
    actor: AuthUserPublic,
    username: string,
    password: string,
    role: UserRole
  ): { ok: boolean; status: number; user?: AuthUserPublic; error?: string } {
    if (!hasMinRole(actor.role, 'OWNER')) {
      return { ok: false, status: 403, error: 'Only OWNER may create user accounts.' };
    }
    const cleanUser = username.trim().toLowerCase();
    if (!/^[a-z0-9._@-]{3,64}$/.test(cleanUser)) {
      return { ok: false, status: 400, error: 'Invalid username format.' };
    }
    if (password.length < 8) {
      return { ok: false, status: 400, error: 'Password must be at least 8 characters.' };
    }
    if (this.getUsers().some((u) => u.username === cleanUser)) {
      return { ok: false, status: 409, error: 'Username already exists.' };
    }
    const { hash, salt } = hashPassword(password);
    const rec: AuthUserRecord = {
      id: `usr-${crypto.randomBytes(4).toString('hex')}`,
      username: cleanUser,
      role,
      passwordHash: hash,
      passwordSalt: salt,
      createdAt: Date.now(),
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
      message: `OWNER ${actor.username} created user ${cleanUser} with role ${role}.`,
    });
    return {
      ok: true,
      status: 201,
      user: {
        id: rec.id,
        username: rec.username,
        role: rec.role,
        createdAt: rec.createdAt,
        lastLoginAt: null,
        active: true,
        source: 'DB_CLAIMED',
      },
    };
  }

  listUsersPublic(): AuthUserPublic[] {
    return this.getUsers().map((u) => ({
      id: u.id,
      username: u.username,
      role: u.role,
      createdAt: u.createdAt,
      lastLoginAt: u.lastLoginAt,
      active: u.active,
      source: 'DB_CLAIMED' as const,
    }));
  }

  attachAuthUser = (req: AuthedRequest, _res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      const payload = verifySessionToken(token);
      if (payload) {
        req.authUser = {
          id: payload.sub,
          username: payload.username,
          role: payload.role,
          createdAt: 0,
          lastLoginAt: null,
          active: true,
          source: payload.src,
        };
      }
    }
    next();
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
