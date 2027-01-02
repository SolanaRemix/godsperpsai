import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AuthCapabilities, AuthStatusPublic } from '../server/types.ts';

interface ApiCallResult<T = Record<string, unknown>> {
  status: number;
  data: T;
}

async function createTestHarness() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gods-set-admin-rbac-'));
  const stateFile = path.join(tmpDir, 'state.json');

  const prevEnv = {
    GODS_OWNER_EMAIL: process.env.GODS_OWNER_EMAIL,
    GODS_OWNER_PASSCODE: process.env.GODS_OWNER_PASSCODE,
    ACTIVE_NETWORK: process.env.ACTIVE_NETWORK,
    TRADING_MODE: process.env.TRADING_MODE,
    PAPER_MODE_ALLOW_EXECUTION: process.env.PAPER_MODE_ALLOW_EXECUTION,
  };

  delete process.env.GODS_OWNER_PASSCODE;
  process.env.GODS_OWNER_EMAIL = 'gxqstudio@gmail.com';
  process.env.ACTIVE_NETWORK = 'PAPER';
  process.env.TRADING_MODE = 'PAPER';
  process.env.PAPER_MODE_ALLOW_EXECUTION = 'true';

  const { createServerRuntime } = await import('../server.ts');
  const runtime = await createServerRuntime({
    stateFile,
    persistEnabled: true,
    skipVite: true,
    skipPostgres: true,
    skipLoops: true,
  });

  const httpServer = http.createServer(runtime.app);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  const callApi = async <T = Record<string, unknown>>(
    method: string,
    urlPath: string,
    body?: unknown,
    token?: string
  ): Promise<ApiCallResult<T>> => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data: unknown = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    return { status: res.status, data: data as T };
  };

  const claimRes = await callApi<{ ok: boolean; token: string; user: { id: string; role: string } }>(
    'POST',
    '/api/auth/claim-owner',
    {
      username: 'gxqstudio@gmail.com',
      password: 'SetAdminStrong!2026',
    }
  );
  assert.equal(claimRes.status, 201);

  const createAccount = async (username: string, password: string, role: string) => {
    const created = await callApi<{ ok: boolean; user: { id: string; role: string } }>(
      'POST',
      '/api/auth/users',
      { username, password, role },
      claimRes.data.token
    );
    assert.equal(created.status, 201, `Expected 201 creating ${username} (${role})`);
    const login = await callApi<{ ok: boolean; token: string }>('POST', '/api/auth/login', {
      username,
      password,
    });
    assert.equal(login.status, 200, `Expected 200 logging in ${username}`);
    return { id: created.data.user.id, token: login.data.token };
  };

  const secAdmin = await createAccount('sec-admin@example.com', 'SecAdmin!2026', 'ADMIN');
  const operator = await createAccount('op-trader@example.com', 'Operator!2026', 'OPERATOR');
  const stdUser = await createAccount('std-user@example.com', 'StdUser!2026', 'USER');
  const readOnly = await createAccount('viewer@example.com', 'Viewer!2026', 'READ_ONLY');

  const cleanup = async () => {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    runtime.stop();
    if (prevEnv.GODS_OWNER_EMAIL === undefined) delete process.env.GODS_OWNER_EMAIL;
    else process.env.GODS_OWNER_EMAIL = prevEnv.GODS_OWNER_EMAIL;
    if (prevEnv.GODS_OWNER_PASSCODE === undefined) delete process.env.GODS_OWNER_PASSCODE;
    else process.env.GODS_OWNER_PASSCODE = prevEnv.GODS_OWNER_PASSCODE;
    if (prevEnv.ACTIVE_NETWORK === undefined) delete process.env.ACTIVE_NETWORK;
    else process.env.ACTIVE_NETWORK = prevEnv.ACTIVE_NETWORK;
    if (prevEnv.TRADING_MODE === undefined) delete process.env.TRADING_MODE;
    else process.env.TRADING_MODE = prevEnv.TRADING_MODE;
    if (prevEnv.PAPER_MODE_ALLOW_EXECUTION === undefined) delete process.env.PAPER_MODE_ALLOW_EXECUTION;
    else process.env.PAPER_MODE_ALLOW_EXECUTION = prevEnv.PAPER_MODE_ALLOW_EXECUTION;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return {
    runtime,
    callApi,
    setAdmin: { id: claimRes.data.user.id, token: claimRes.data.token },
    secAdmin,
    operator,
    stdUser,
    readOnly,
    cleanup,
  };
}

test('Single Set-Admin RBAC Matrix (Part 1): User CRUD, Bot Control, Network, Signer & Risk routes', async () => {
  const h = await createTestHarness();
  try {
    // Anonymous & Set-Admin capabilities check
    const anonStatus = await h.callApi<AuthStatusPublic>('GET', '/api/auth/status');
    assert.equal(anonStatus.status, 200);
    assert.equal(anonStatus.data.isSetAdmin, false);
    assert.equal(anonStatus.data.setAdminEmail, 'gxqstudio@gmail.com');
    assert.deepEqual(anonStatus.data.capabilities, {
      canManageBot: false,
      canManageUsers: false,
      canSwitchNetwork: false,
      canConfigureAlerts: false,
      canManageInfra: false,
      canOperateTrading: false,
      canTriggerKillSwitch: false,
      canClearKillSwitch: false,
      canExportAudit: false,
    } satisfies AuthCapabilities);

    const adminStatus = await h.callApi<AuthStatusPublic>('GET', '/api/auth/status', undefined, h.setAdmin.token);
    assert.equal(adminStatus.status, 200);
    assert.equal(adminStatus.data.isSetAdmin, true);
    assert.equal(adminStatus.data.user?.isSetAdmin, true);
    assert.deepEqual(adminStatus.data.capabilities, {
      canManageBot: true,
      canManageUsers: true,
      canSwitchNetwork: true,
      canConfigureAlerts: true,
      canManageInfra: true,
      canOperateTrading: true,
      canTriggerKillSwitch: true,
      canClearKillSwitch: true,
      canExportAudit: true,
    } satisfies AuthCapabilities);

    // Capabilities per non-Set-Admin role in /api/state
    const secAdminState = await h.callApi<{ auth: AuthStatusPublic }>('GET', '/api/state', undefined, h.secAdmin.token);
    assert.equal(secAdminState.data.auth.isSetAdmin, false);
    assert.equal(secAdminState.data.auth.capabilities?.canManageBot, false);
    assert.equal(secAdminState.data.auth.capabilities?.canManageUsers, false);
    assert.equal(secAdminState.data.auth.capabilities?.canClearKillSwitch, false);
    assert.equal(secAdminState.data.auth.capabilities?.canOperateTrading, true);
    assert.equal(secAdminState.data.auth.capabilities?.canTriggerKillSwitch, true);

    const userState = await h.callApi<{ auth: AuthStatusPublic }>('GET', '/api/state', undefined, h.stdUser.token);
    assert.equal(userState.data.auth.isSetAdmin, false);
    assert.equal(userState.data.auth.capabilities?.canOperateTrading, false);
    assert.equal(userState.data.auth.capabilities?.canTriggerKillSwitch, false);

    const routesPart1: Array<{ method: string; path: string; body?: unknown }> = [
      { method: 'GET', path: '/api/auth/users' },
      { method: 'POST', path: '/api/auth/users', body: { username: 'unauth-u', password: 'Password!2026', role: 'USER' } },
      { method: 'PATCH', path: `/api/auth/users/${h.stdUser.id}/role`, body: { role: 'OPERATOR' } },
      { method: 'POST', path: `/api/auth/users/${h.stdUser.id}/suspend`, body: { reason: 'test' } },
      { method: 'POST', path: `/api/auth/users/${h.stdUser.id}/unsuspend` },
      { method: 'POST', path: `/api/auth/users/${h.stdUser.id}/revoke-sessions` },
      { method: 'DELETE', path: `/api/auth/users/${h.stdUser.id}` },
      { method: 'PATCH', path: '/api/config', body: { maxLeverage: 3 } },
      { method: 'POST', path: '/api/automation/session/start', body: { durationHours: 2 } },
      { method: 'POST', path: '/api/automation/session/stop', body: { reason: 'test' } },
      { method: 'PATCH', path: '/api/automation/session/policy', body: { maxSlippageBps: 45 } },
      { method: 'POST', path: '/api/network/switch', body: { network: 'DEVNET' } },
      { method: 'POST', path: '/api/signer/revoke', body: { revoked: true } },
      { method: 'POST', path: '/api/risk/reset-cooldown' },
    ];

    const callers: Array<{ label: string; token?: string; expectedStatus: number }> = [
      { label: 'ANONYMOUS', token: undefined, expectedStatus: 401 },
      { label: 'READ_ONLY', token: h.readOnly.token, expectedStatus: 403 },
      { label: 'USER', token: h.stdUser.token, expectedStatus: 403 },
      { label: 'OPERATOR', token: h.operator.token, expectedStatus: 403 },
      { label: 'SECONDARY_ADMIN', token: h.secAdmin.token, expectedStatus: 403 },
    ];

    for (const route of routesPart1) {
      for (const caller of callers) {
        const res = await h.callApi<{ code?: string }>(route.method, route.path, route.body, caller.token);
        assert.equal(
          res.status,
          caller.expectedStatus,
          `Route ${route.method} ${route.path} for ${caller.label} returned ${res.status}, expected ${caller.expectedStatus}`
        );
        if (caller.expectedStatus === 403) {
          assert.equal(
            res.data.code,
            'SET_ADMIN_REQUIRED',
            `Route ${route.method} ${route.path} for ${caller.label} missing SET_ADMIN_REQUIRED`
          );
        }
      }
    }
  } finally {
    await h.cleanup();
  }
});

test('Single Set-Admin RBAC Matrix (Part 2): Infra, Audit, Alerts & Operational routes', async () => {
  const h = await createTestHarness();
  try {
    const routesPart2: Array<{ method: string; path: string; body?: unknown }> = [
      { method: 'POST', path: '/api/paper/reset' },
      { method: 'POST', path: '/api/mainnet/attempt-order', body: { symbol: 'SOL-PERP', side: 'LONG', sizeUsd: 50 } },
      { method: 'POST', path: '/api/gcp/autoconfig', body: {} },
      { method: 'POST', path: '/api/db/reconcile' },
      { method: 'POST', path: '/api/db/backup-snapshot' },
      { method: 'POST', path: '/api/smart-money/refresh' },
      { method: 'GET', path: '/api/audit/export' },
      { method: 'PUT', path: '/api/alerts/preferences', body: { enabled: true } },
      { method: 'POST', path: '/api/alerts/discord', body: { enabled: false } },
      { method: 'POST', path: '/api/alerts/telegram', body: { enabled: false } },
      { method: 'POST', path: '/api/alerts/webhook', body: { enabled: false } },
      { method: 'POST', path: '/api/alerts/daily-summary' },
      { method: 'POST', path: '/api/alerts/queue/flush' },
      { method: 'POST', path: '/api/alerts/test' },
    ];

    const callers: Array<{ label: string; token?: string; expectedStatus: number }> = [
      { label: 'ANONYMOUS', token: undefined, expectedStatus: 401 },
      { label: 'READ_ONLY', token: h.readOnly.token, expectedStatus: 403 },
      { label: 'USER', token: h.stdUser.token, expectedStatus: 403 },
      { label: 'OPERATOR', token: h.operator.token, expectedStatus: 403 },
      { label: 'SECONDARY_ADMIN', token: h.secAdmin.token, expectedStatus: 403 },
    ];

    for (const route of routesPart2) {
      for (const caller of callers) {
        const res = await h.callApi<{ code?: string }>(route.method, route.path, route.body, caller.token);
        assert.equal(
          res.status,
          caller.expectedStatus,
          `Route ${route.method} ${route.path} for ${caller.label} returned ${res.status}, expected ${caller.expectedStatus}`
        );
        if (caller.expectedStatus === 403) {
          assert.equal(
            res.data.code,
            'SET_ADMIN_REQUIRED',
            `Route ${route.method} ${route.path} for ${caller.label} missing SET_ADMIN_REQUIRED`
          );
        }
      }
    }

    // Operational endpoints /api/market/refresh & /api/jupiter/rpc-check reject unauth (401) and USER (403)
    for (const opRoute of ['/api/market/refresh', '/api/jupiter/rpc-check']) {
      const anonRes = await h.callApi('POST', opRoute, {});
      assert.equal(anonRes.status, 401, `${opRoute} must reject anonymous`);
      const userRes = await h.callApi('POST', opRoute, {}, h.stdUser.token);
      assert.equal(userRes.status, 403, `${opRoute} must reject USER`);
    }
  } finally {
    await h.cleanup();
  }
});

test('Single Set-Admin Lifecycle: User CRUD, Kill-Switch Split Authority, PAPER Bypass Removal, Token Hardening & Firebase Guard', async () => {
  const h = await createTestHarness();
  try {
    const adminStatus = await h.callApi<AuthStatusPublic>('GET', '/api/auth/status', undefined, h.setAdmin.token);

    // 1. Cannot create a second OWNER account (blocked at HTTP Zod validation AND AuthService layer)
    const secondOwnerRes = await h.callApi(
      'POST',
      '/api/auth/users',
      { username: 'rogue-owner@example.com', password: 'RogueOwner!2026', role: 'OWNER' },
      h.setAdmin.token
    );
    assert.ok(
      secondOwnerRes.status === 400 || secondOwnerRes.status === 403,
      `Expected 400 or 403 creating second OWNER via HTTP, got ${secondOwnerRes.status}`
    );
    const secondOwnerSvc = h.runtime.auth.createUser(
      adminStatus.data.user!,
      'rogue-owner-svc@example.com',
      'RogueOwner!2026',
      'OWNER'
    );
    assert.equal(secondOwnerSvc.ok, false);
    assert.equal(secondOwnerSvc.status, 403);

    // 2. Kill switch split-authority: OPERATOR can activate, ONLY Set-Admin can clear
    const opActivateKs = await h.callApi(
      'POST',
      '/api/kill-switch',
      { active: true, reason: 'Operator halt' },
      h.operator.token
    );
    assert.equal(opActivateKs.status, 200);

    const opClearKs = await h.callApi<{ code?: string }>('POST', '/api/kill-switch', { active: false }, h.operator.token);
    assert.equal(opClearKs.status, 403);
    assert.equal(opClearKs.data.code, 'SET_ADMIN_REQUIRED');

    const secAdminClearKs = await h.callApi<{ code?: string }>(
      'POST',
      '/api/kill-switch',
      { active: false },
      h.secAdmin.token
    );
    assert.equal(secAdminClearKs.status, 403);
    assert.equal(secAdminClearKs.data.code, 'SET_ADMIN_REQUIRED');

    const setAdminClearKs = await h.callApi('POST', '/api/kill-switch', { active: false }, h.setAdmin.token);
    assert.equal(setAdminClearKs.status, 200);

    // 3. Full User CRUD lifecycle & immediate session invalidation
    const roleUpdate = await h.callApi<{ ok: boolean; user: { role: string } }>(
      'PATCH',
      `/api/auth/users/${h.stdUser.id}/role`,
      { role: 'OPERATOR' },
      h.setAdmin.token
    );
    assert.equal(roleUpdate.status, 200);
    assert.equal(roleUpdate.data.user.role, 'OPERATOR');

    const oldTokenCheck = await h.callApi<AuthStatusPublic>('GET', '/api/auth/status', undefined, h.stdUser.token);
    assert.equal(oldTokenCheck.data.authenticated, false, 'Old JWT must be invalidated after role change');

    const relogin = await h.callApi<{ token: string }>('POST', '/api/auth/login', {
      username: 'std-user@example.com',
      password: 'StdUser!2026',
    });
    assert.equal(relogin.status, 200);
    const freshUserToken = relogin.data.token;

    const revokeRes = await h.callApi('POST', `/api/auth/users/${h.stdUser.id}/revoke-sessions`, {}, h.setAdmin.token);
    assert.equal(revokeRes.status, 200);
    const afterRevoke = await h.callApi<AuthStatusPublic>('GET', '/api/auth/status', undefined, freshUserToken);
    assert.equal(afterRevoke.data.authenticated, false, 'JWT must be invalidated after revoke-sessions');

    const suspendRes = await h.callApi(
      'POST',
      `/api/auth/users/${h.stdUser.id}/suspend`,
      { reason: 'Audit hold' },
      h.setAdmin.token
    );
    assert.equal(suspendRes.status, 200);
    const loginWhileSuspended = await h.callApi<{ token?: string }>('POST', '/api/auth/login', {
      username: 'std-user@example.com',
      password: 'StdUser!2026',
    });
    assert.ok(
      loginWhileSuspended.status === 401 || loginWhileSuspended.status === 403,
      `Suspended user login must be rejected with 401 or 403, got ${loginWhileSuspended.status}`
    );
    assert.equal(loginWhileSuspended.data.token, undefined);

    const unsuspendRes = await h.callApi('POST', `/api/auth/users/${h.stdUser.id}/unsuspend`, {}, h.setAdmin.token);
    assert.equal(unsuspendRes.status, 200);
    const loginAfterUnsuspend = await h.callApi('POST', '/api/auth/login', {
      username: 'std-user@example.com',
      password: 'StdUser!2026',
    });
    assert.equal(loginAfterUnsuspend.status, 200);

    const deleteRes = await h.callApi('DELETE', `/api/auth/users/${h.stdUser.id}`, undefined, h.setAdmin.token);
    assert.equal(deleteRes.status, 200);
    const listRes = await h.callApi<{ users: Array<{ id: string }> }>('GET', '/api/auth/users', undefined, h.setAdmin.token);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.data.users.some((u) => u.id === h.stdUser.id), false);

    // 4. Set-Admin self-protection: cannot demote, suspend, or delete Set-Admin
    assert.equal(
      (await h.callApi('PATCH', `/api/auth/users/${h.setAdmin.id}/role`, { role: 'ADMIN' }, h.setAdmin.token)).status,
      403
    );
    assert.equal(
      (await h.callApi('POST', `/api/auth/users/${h.setAdmin.id}/suspend`, { reason: 'self' }, h.setAdmin.token)).status,
      403
    );
    assert.equal(
      (await h.callApi('DELETE', `/api/auth/users/${h.setAdmin.id}`, undefined, h.setAdmin.token)).status,
      403
    );

    // 5. PAPER-mode bypass removal on /api/wallets/emergency-stop
    assert.equal(h.runtime.store.getState().config.killSwitchActive, false);
    const nonAdminEmergencyStop = await h.callApi(
      'POST',
      '/api/wallets/emergency-stop',
      { reason: 'Secondary admin attempt' },
      h.secAdmin.token
    );
    assert.equal(nonAdminEmergencyStop.status, 200);
    assert.equal(
      h.runtime.store.getState().config.killSwitchActive,
      false,
      'Secondary ADMIN must NOT trigger global kill switch via PAPER-mode emergency-stop'
    );

    const setAdminEmergencyStop = await h.callApi(
      'POST',
      '/api/wallets/emergency-stop',
      { reason: 'Set-Admin global stop' },
      h.setAdmin.token
    );
    assert.equal(setAdminEmergencyStop.status, 200);
    assert.equal(
      h.runtime.store.getState().config.killSwitchActive,
      true,
      'Set-Admin emergency-stop must trigger global emergency close & kill switch'
    );

    // 6. Privileged password reset never leaks devResetToken (HTTP + AuthService)
    const setAdminResetHttp = await h.callApi<{ deliveryMode?: string; devResetToken?: string }>(
      'POST',
      '/api/auth/password/reset-request',
      { identifier: 'gxqstudio@gmail.com' }
    );
    assert.equal(setAdminResetHttp.status, 200);
    assert.equal(setAdminResetHttp.data.devResetToken, undefined);
    assert.equal(setAdminResetHttp.data.deliveryMode, 'SMTP_REQUIRED');

    for (const privEmail of ['gxqstudio@gmail.com', 'sec-admin@example.com', 'op-trader@example.com']) {
      const resetRes = h.runtime.auth.requestPasswordReset(privEmail);
      assert.equal(resetRes.ok, true);
      assert.equal(
        resetRes.devResetToken,
        undefined,
        `Privileged account ${privEmail} must never receive devResetToken`
      );
      assert.equal(resetRes.deliveryMode, 'SMTP_REQUIRED');
    }

    // 7. Firebase custom claim escalation guard
    const fbEscalationOwner = h.runtime.auth.syncFirebaseUser({
      uid: 'fb-attacker-owner',
      email: 'attacker-owner@example.com',
      emailVerified: true,
      name: 'Attacker',
      roleClaim: 'OWNER',
      suspendedClaim: false,
      authTime: Math.floor(Date.now() / 1000),
      issuedAt: Math.floor(Date.now() / 1000),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      signInProvider: 'google.com',
    });
    assert.equal(fbEscalationOwner.ok, true);
    assert.equal(fbEscalationOwner.user?.role, 'USER');
    assert.equal(fbEscalationOwner.user?.isSetAdmin, false);

    const fbEscalationAdmin = h.runtime.auth.syncFirebaseUser({
      uid: 'fb-attacker-admin',
      email: 'attacker-admin@example.com',
      emailVerified: true,
      name: 'Attacker Admin',
      roleClaim: 'ADMIN',
      suspendedClaim: false,
      authTime: Math.floor(Date.now() / 1000),
      issuedAt: Math.floor(Date.now() / 1000),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      signInProvider: 'google.com',
    });
    assert.equal(fbEscalationAdmin.ok, true);
    assert.equal(fbEscalationAdmin.user?.role, 'USER');
    assert.equal(fbEscalationAdmin.user?.isSetAdmin, false);
  } finally {
    await h.cleanup();
  }
});
