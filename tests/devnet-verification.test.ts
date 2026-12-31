import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Keypair, PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js';
import { SOLANA_GENESIS_HASHES } from '../server/env.ts';
import { verifyGoogleOidcTokenWithCerts } from '../server/firebaseAuth.ts';
import { JupiterPerpsAdapter } from '../server/jupiter.ts';
import { NetworkController, NETWORK_PRESETS, verifyClusterGenesisHash } from '../server/network.ts';
import { createInitialReleaseGates, DurableStore } from '../server/store.ts';
import { DEFAULT_OWNER_EMAIL, JUPITER_PERPS_PROGRAM_ID } from '../server/types.ts';
import { defaultSolanaTransactionSimulator } from '../server/walletProvider.ts';
import { verifyWalletVaultKmsHealth } from '../server/walletVault.ts';

function startMockSolanaRpc(opts: {
  genesisHash: string;
  slot?: number;
  executable?: boolean;
  simulateErr?: unknown;
  simulateLogs?: string[];
}): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        try {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            id?: unknown;
            method?: string;
          };
          let result: unknown = null;
          if (payload.method === 'getGenesisHash') {
            result = opts.genesisHash;
          } else if (payload.method === 'getSlot') {
            result = opts.slot ?? 380000100;
          } else if (payload.method === 'getAccountInfo') {
            result = {
              context: { slot: opts.slot ?? 380000100 },
              value: opts.executable
                ? {
                    data: ['', 'base64'],
                    executable: true,
                    lamports: 1141440,
                    owner: 'BPFLoaderUpgradeab1e11111111111111111111111',
                    rentEpoch: 0,
                  }
                : null,
            };
          } else if (payload.method === 'simulateTransaction') {
            result = {
              context: { slot: opts.slot ?? 380000100 },
              value: {
                err: opts.simulateErr ?? null,
                logs: opts.simulateLogs ?? ['Program log: Jupiter Perps preflight simulation OK'],
                unitsConsumed: 18420,
              },
            };
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id ?? 1, result }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: String(err) }));
        }
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind mock Solana RPC'));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((res) => server.close(() => res())),
      });
    });
    server.on('error', reject);
  });
}

test('V1.6 Devnet Suite: verifyClusterGenesisHash passes exact match & fails closed on mismatch/timeout', async () => {
  const pass = await verifyClusterGenesisHash(
    'DEVNET',
    'https://api.devnet.solana.com',
    async () => SOLANA_GENESIS_HASHES.DEVNET
  );
  assert.equal(pass.ok, true);
  assert.equal(pass.genesisHash, SOLANA_GENESIS_HASHES.DEVNET);

  const mismatch = await verifyClusterGenesisHash(
    'DEVNET',
    'https://api.devnet.solana.com',
    async () => SOLANA_GENESIS_HASHES.MAINNET
  );
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.error ?? '', /GENESIS_HASH_MISMATCH/);

  const errCase = await verifyClusterGenesisHash(
    'MAINNET',
    'https://api.mainnet-beta.solana.com',
    async () => {
      throw new Error('upstream rpc unreachable');
    }
  );
  assert.equal(errCase.ok, false);
  assert.match(errCase.error ?? '', /upstream rpc unreachable/);
});

test('V1.6 Devnet Suite: JupiterPerpsAdapter.checkRpcHealth & simulator enforce Devnet genesis hash + executable check', async () => {
  const prevDevnetRpc = process.env.SOLANA_DEVNET_RPC_URL;
  const mockValid = await startMockSolanaRpc({
    genesisHash: SOLANA_GENESIS_HASHES.DEVNET,
    executable: true,
  });

  try {
    process.env.SOLANA_DEVNET_RPC_URL = mockValid.url;
    const jupiter = new JupiterPerpsAdapter();
    const health = await jupiter.checkRpcHealth('DEVNET');
    assert.equal(health.healthy, true);
    assert.equal(health.networkIdentityVerified, true);
    assert.equal(health.genesisHash, SOLANA_GENESIS_HASHES.DEVNET);
    assert.equal(health.programAccountExists, true);
  } finally {
    await mockValid.close();
    if (prevDevnetRpc === undefined) delete process.env.SOLANA_DEVNET_RPC_URL;
    else process.env.SOLANA_DEVNET_RPC_URL = prevDevnetRpc;
  }

  // Simulator must fail closed with GENESIS_HASH_VERIFICATION_FAILED if RPC returns Mainnet genesis hash for DEVNET
  const mockWrongCluster = await startMockSolanaRpc({
    genesisHash: SOLANA_GENESIS_HASHES.MAINNET,
    executable: true,
  });
  try {
    process.env.SOLANA_DEVNET_RPC_URL = mockWrongCluster.url;
    const simResult = await defaultSolanaTransactionSimulator({
      network: 'DEVNET',
      signedTransactionBase64: Buffer.from('01000101', 'hex').toString('base64'),
    });
    assert.equal(simResult.ok, false);
    assert.equal(simResult.err, 'GENESIS_HASH_VERIFICATION_FAILED');
    assert.match(simResult.error ?? '', /GENESIS_HASH_MISMATCH/);
  } finally {
    await mockWrongCluster.close();
    if (prevDevnetRpc === undefined) delete process.env.SOLANA_DEVNET_RPC_URL;
    else process.env.SOLANA_DEVNET_RPC_URL = prevDevnetRpc;
  }
});

test('V1.6 Devnet Suite: Devnet wallets are strictly isolated from Mainnet signing & NETWORK_PRESETS lock MAINNET', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gods-perps-devnet-'));
  const prevDev = process.env.DEVNET_SIGNER_PUBKEY;
  const prevMain = process.env.TRADING_SIGNER_PUBKEY;
  try {
    process.env.DEVNET_SIGNER_PUBKEY = 'DevnetSignerPubkey11111111111111111111111111';
    process.env.TRADING_SIGNER_PUBKEY = 'MainnetSignerPubkey111111111111111111111111';

    const store = new DurableStore(path.join(tmpDir, 'state.json'));
    const netCtrl = new NetworkController(store);

    // Devnet wallet must never enter Mainnet signing paths
    const devOnMainnet = netCtrl.assertWalletMatchesNetwork(
      process.env.DEVNET_SIGNER_PUBKEY,
      'MAINNET'
    );
    assert.equal(devOnMainnet.ok, false);
    assert.match(devOnMainnet.error ?? '', /never sign Mainnet/);

    // Mainnet wallet must never enter Devnet signing paths
    const mainOnDevnet = netCtrl.assertWalletMatchesNetwork(
      process.env.TRADING_SIGNER_PUBKEY,
      'DEVNET'
    );
    assert.equal(mainOnDevnet.ok, false);
    assert.match(mainOnDevnet.error ?? '', /never sign Devnet/);

    // Switch to MAINNET succeeds when enabled by default, and returns HTTP 403 when MAINNET_EXECUTION_LOCK=true
    const prevLock = process.env.MAINNET_EXECUTION_LOCK;
    try {
      delete process.env.MAINNET_EXECUTION_LOCK;
      const status = netCtrl.getPublicStatus();
      assert.equal(status.mainnetLock, false);
      assert.equal(NETWORK_PRESETS.MAINNET.executionAllowed, true);
      assert.equal(status.presets?.MAINNET.executionAllowed, true);
      assert.equal(status.presets?.DEVNET.expectedGenesisHash, SOLANA_GENESIS_HASHES.DEVNET);

      const switchEnabled = netCtrl.switchNetwork('MAINNET', 'test-operator');
      assert.equal(switchEnabled.ok, true);
      assert.equal(netCtrl.getActiveNetwork(), 'MAINNET');
      netCtrl.switchNetwork('PAPER', 'test-operator');

      process.env.MAINNET_EXECUTION_LOCK = 'true';
      const switchBlocked = netCtrl.switchNetwork('MAINNET', 'test-operator');
      assert.equal(switchBlocked.ok, false);
      assert.equal(switchBlocked.status, 403);
      assert.equal(netCtrl.getPublicStatus().mainnetLock, true);
    } finally {
      if (prevLock === undefined) delete process.env.MAINNET_EXECUTION_LOCK;
      else process.env.MAINNET_EXECUTION_LOCK = prevLock;
    }
  } finally {
    if (prevDev === undefined) delete process.env.DEVNET_SIGNER_PUBKEY;
    else process.env.DEVNET_SIGNER_PUBKEY = prevDev;
    if (prevMain === undefined) delete process.env.TRADING_SIGNER_PUBKEY;
    else process.env.TRADING_SIGNER_PUBKEY = prevMain;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V1.6 Devnet Suite: KMS envelope health fails closed on error & passes on round-trip', async () => {
  const prevKms = process.env.GCP_KMS_KEY_RESOURCE;
  try {
    delete process.env.GCP_KMS_KEY_RESOURCE;
    const unconfigured = await verifyWalletVaultKmsHealth();
    assert.equal(unconfigured.configured, false);
    assert.equal(unconfigured.status, 'NOT_CONFIGURED');

    process.env.GCP_KMS_KEY_RESOURCE =
      'projects/flowing-camera-sskhn/locations/us-west1/keyRings/gods-perps-keyring/cryptoKeys/wallet-vault-kek';

    const okRes = await verifyWalletVaultKmsHealth({
      async encrypt(plaintext) {
        return {
          ok: true,
          ciphertextBase64: Buffer.from(plaintext).reverse().toString('base64'),
          keyVersion: `${process.env.GCP_KMS_KEY_RESOURCE}/cryptoKeyVersions/1`,
        };
      },
      async decrypt(ciphertextBase64) {
        return {
          ok: true,
          plaintext: Buffer.from(ciphertextBase64, 'base64').reverse(),
        };
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.configured, true);
    assert.equal(okRes.status, 'HEALTHY');
    assert.equal(okRes.roundTripVerified, true);

    const failRes = await verifyWalletVaultKmsHealth({
      async encrypt() {
        return { ok: false, error: 'Simulated KMS IAM denied' };
      },
      async decrypt() {
        return { ok: false, error: 'Simulated KMS IAM denied' };
      },
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.configured, true);
    assert.equal(failRes.status, 'FAILED');
    assert.match(failRes.error ?? '', /Simulated KMS IAM denied/);
  } finally {
    if (prevKms === undefined) delete process.env.GCP_KMS_KEY_RESOURCE;
    else process.env.GCP_KMS_KEY_RESOURCE = prevKms;
  }
});

if (process.env.LIVE_DEVNET_PROBE === 'true') {
  test('V1.6 Live Devnet Network Check (optional LIVE_DEVNET_PROBE=true)', async () => {
    const jupiter = new JupiterPerpsAdapter();
    const health = await jupiter.checkRpcHealth('DEVNET');
    assert.equal(health.networkIdentityVerified, true);
    assert.equal(health.genesisHash, SOLANA_GENESIS_HASHES.DEVNET);
  });
}

test('V1.6 Production Gap Suite: /api/jupiter/simulate, /api/health, /api/ready, App Check & REQUIRE_POSTGRES fail-closed', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gods-perps-sim-'));
  const prevSkipBoot = process.env.GODS_SKIP_AUTO_BOOT;
  const prevDevnetRpc = process.env.SOLANA_DEVNET_RPC_URL;
  const prevAppCheck = process.env.FIREBASE_APP_CHECK_ENFORCED;
  const prevRequirePg = process.env.REQUIRE_POSTGRES;
  const prevDbUrl = process.env.DATABASE_URL;
  const prevSqlHost = process.env.SQL_HOST;

  process.env.GODS_SKIP_AUTO_BOOT = 'true';
  delete process.env.FIREBASE_APP_CHECK_ENFORCED;

  const mockValidRpc = await startMockSolanaRpc({
    genesisHash: SOLANA_GENESIS_HASHES.DEVNET,
    executable: true,
  });

  let runtime: Awaited<ReturnType<(typeof import('../server.ts'))['createServerRuntime']>> | null = null;
  let server: http.Server | null = null;

  try {
    process.env.SOLANA_DEVNET_RPC_URL = mockValidRpc.url;
    const { createServerRuntime } = await import('../server.ts');
    runtime = await createServerRuntime({
      skipVite: true,
      skipLoops: true,
      skipPostgres: true,
      stateFile: path.join(tmpDir, 'state.json'),
    });

    server = runtime.app.listen(0, '127.0.0.1');
    await new Promise<void>((res, rej) => {
      server!.once('listening', () => res());
      server!.once('error', rej);
    });
    const addr = server.address();
    assert(addr && typeof addr !== 'string');
    const base = `http://127.0.0.1:${addr.port}`;

    // 1. /api/health & /api/ready expose authoritative region + safety posture
    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      version: string;
      region: string;
      mainnetLock: boolean;
    };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.version, '1.6.0');
    assert.equal(healthJson.region, 'us-west1');
    assert.equal(healthJson.mainnetLock, false);

    const readyRes = await fetch(`${base}/api/ready`);
    assert.equal(readyRes.status, 200);
    const readyJson = (await readyRes.json()) as {
      ready: boolean;
      region: string;
      mainnetLock: boolean;
      appCheckEnforced: boolean;
    };
    assert.equal(readyJson.ready, true);
    assert.equal(readyJson.region, 'us-west1');
    assert.equal(readyJson.mainnetLock, false);
    assert.equal(readyJson.appCheckEnforced, false);

    // 2. Claim initial owner token
    const claimRes = await fetch(`${base}/api/auth/claim-owner`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: DEFAULT_OWNER_EMAIL,
        password: 'GapClosure#Owner2026!',
      }),
    });
    assert.equal(claimRes.status, 201);
    const claimJson = (await claimRes.json()) as { token: string };
    assert(claimJson.token.length > 20);

    // 3. Preflight simulation requires auth
    const unauthSim = await fetch(`${base}/api/jupiter/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ serializedTxBase64: 'AAAA'.repeat(16), network: 'DEVNET' }),
    });
    assert.equal(unauthSim.status, 401);

    // Construct real allowlisted Jupiter Perps legacy Transaction (never signed)
    const feePayer = (await Keypair.generate()).publicKey;
    const recentBlockhash = new PublicKey(crypto.randomBytes(32)).toBase58();
    const validTx = new Transaction({
      recentBlockhash: recentBlockhash as never,
      feePayer,
    });
    validTx.add(
      new TransactionInstruction({
        keys: [{ pubkey: feePayer, isSigner: true, isWritable: true }],
        programId: new PublicKey(JUPITER_PERPS_PROGRAM_ID),
        data: Buffer.from([1, 2, 3]),
      })
    );
    const validTxB64 = Buffer.from(
      await validTx.serialize({ requireAllSignatures: false, verifySignatures: false })
    ).toString('base64');

    // PAPER rejects preflight Solana RPC simulation with HTTP 400
    const paperSim = await fetch(`${base}/api/jupiter/simulate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${claimJson.token}`,
      },
      body: JSON.stringify({ serializedTxBase64: validTxB64, network: 'PAPER' }),
    });
    assert.equal(paperSim.status, 400);

    // DEVNET succeeds against genesis-verified RPC
    const devnetSim = await fetch(`${base}/api/jupiter/simulate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${claimJson.token}`,
      },
      body: JSON.stringify({ serializedTxBase64: validTxB64, network: 'DEVNET' }),
    });
    assert.equal(devnetSim.status, 200);
    const devnetJson = (await devnetSim.json()) as {
      ok: boolean;
      mainnetLock: boolean;
      simulation: { ok: boolean; networkIdentityVerified: boolean; programIdsFound: string[] };
    };
    assert.equal(devnetJson.ok, true);
    assert.equal(devnetJson.mainnetLock, false);
    assert.equal(devnetJson.simulation.ok, true);
    assert.equal(devnetJson.simulation.networkIdentityVerified, true);
    assert(devnetJson.simulation.programIdsFound.includes(JUPITER_PERPS_PROGRAM_ID));

    // Non-allowlisted program fails closed (HTTP 422) before RPC simulate
    const rogueProgram = (await Keypair.generate()).publicKey;
    const rogueTx = new Transaction({
      recentBlockhash: recentBlockhash as never,
      feePayer,
    });
    rogueTx.add(
      new TransactionInstruction({
        keys: [{ pubkey: feePayer, isSigner: true, isWritable: true }],
        programId: rogueProgram,
        data: Buffer.from([9]),
      })
    );
    const rogueTxB64 = Buffer.from(
      await rogueTx.serialize({ requireAllSignatures: false, verifySignatures: false })
    ).toString('base64');
    const rogueSim = await fetch(`${base}/api/jupiter/simulate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${claimJson.token}`,
      },
      body: JSON.stringify({ serializedTxBase64: rogueTxB64, network: 'DEVNET' }),
    });
    assert.equal(rogueSim.status, 422);
    const rogueJson = (await rogueSim.json()) as { simulation: { error: string } };
    assert.match(rogueJson.simulation.error, /unauthorized program/i);

    // 4. FIREBASE_APP_CHECK_ENFORCED=true rejects non-GET /api requests missing X-Firebase-AppCheck
    process.env.FIREBASE_APP_CHECK_ENFORCED = 'true';
    const appCheckBlocked = await fetch(`${base}/api/network/switch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${claimJson.token}`,
      },
      body: JSON.stringify({ network: 'DEVNET' }),
    });
    assert.equal(appCheckBlocked.status, 401);
    const appCheckJson = (await appCheckBlocked.json()) as { code: string };
    assert.equal(appCheckJson.code, 'APP_CHECK_FAILED');

    // 5. REQUIRE_POSTGRES=true fails closed on boot when DB credentials are absent
    process.env.REQUIRE_POSTGRES = 'true';
    delete process.env.DATABASE_URL;
    delete process.env.SQL_HOST;
    await assert.rejects(
      () =>
        createServerRuntime({
          skipVite: true,
          skipLoops: true,
          skipPostgres: false,
          stateFile: path.join(tmpDir, 'fail-closed-state.json'),
        }),
      /REQUIRE_POSTGRES=true requires Cloud SQL/
    );
  } finally {
    if (server) {
      await new Promise<void>((res) => server!.close(() => res()));
    }
    if (runtime) await runtime.stop();
    await mockValidRpc.close();
    if (prevSkipBoot === undefined) delete process.env.GODS_SKIP_AUTO_BOOT;
    else process.env.GODS_SKIP_AUTO_BOOT = prevSkipBoot;
    if (prevDevnetRpc === undefined) delete process.env.SOLANA_DEVNET_RPC_URL;
    else process.env.SOLANA_DEVNET_RPC_URL = prevDevnetRpc;
    if (prevAppCheck === undefined) delete process.env.FIREBASE_APP_CHECK_ENFORCED;
    else process.env.FIREBASE_APP_CHECK_ENFORCED = prevAppCheck;
    if (prevRequirePg === undefined) delete process.env.REQUIRE_POSTGRES;
    else process.env.REQUIRE_POSTGRES = prevRequirePg;
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevSqlHost === undefined) delete process.env.SQL_HOST;
    else process.env.SQL_HOST = prevSqlHost;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V1.6 Production Gap Suite: Cloud Scheduler OIDC RS256 verification & Release Gates 2-5/7-8 invariants', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const kid = 'scheduler-test-kid-1';
  const expectedAudience = 'https://gods-perps-api-test.us-west1.run.app';
  const expectedEmail = 'scheduler-invoker@flowing-camera-sskhn.iam.gserviceaccount.com';

  const signJwt = (payload: Record<string, unknown>, jwtKid = kid) => {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: jwtKid })).toString('base64url');
    const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(`${h}.${p}`, 'utf8');
    signer.end();
    const sig = signer.sign(privateKey).toString('base64url');
    return `${h}.${p}.${sig}`;
  };

  const nowSec = Math.floor(Date.now() / 1000);
  const validJwt = signJwt({
    iss: 'https://accounts.google.com',
    aud: `${expectedAudience}/`,
    sub: '1122334455',
    email: expectedEmail,
    email_verified: true,
    iat: nowSec - 10,
    exp: nowSec + 300,
  });

  const verified = verifyGoogleOidcTokenWithCerts(
    validJwt,
    { [kid]: publicPem },
    { expectedAudience, expectedEmail, nowMs: nowSec * 1000 }
  );
  assert(verified);
  assert.equal(verified.email, expectedEmail);

  // Fails closed on wrong audience, unverified email, or expired token
  assert.equal(
    verifyGoogleOidcTokenWithCerts(
      validJwt,
      { [kid]: publicPem },
      { expectedAudience: 'https://wrong-aud.run.app', expectedEmail, nowMs: nowSec * 1000 }
    ),
    null
  );
  const unverifiedJwt = signJwt({
    iss: 'https://accounts.google.com',
    aud: expectedAudience,
    sub: '1122334455',
    email: expectedEmail,
    email_verified: false,
    iat: nowSec - 10,
    exp: nowSec + 300,
  });
  assert.equal(
    verifyGoogleOidcTokenWithCerts(
      unverifiedJwt,
      { [kid]: publicPem },
      { expectedAudience, expectedEmail, nowMs: nowSec * 1000 }
    ),
    null
  );
  const expiredJwt = signJwt({
    iss: 'https://accounts.google.com',
    aud: expectedAudience,
    sub: '1122334455',
    email: expectedEmail,
    email_verified: true,
    iat: nowSec - 600,
    exp: nowSec - 5,
  });
  assert.equal(
    verifyGoogleOidcTokenWithCerts(
      expiredJwt,
      { [kid]: publicPem },
      { expectedAudience, expectedEmail, nowMs: nowSec * 1000 }
    ),
    null
  );

  // Verify Gates 2-5 remain BLOCKED and Gates 7-8 are TESTED
  const gates = createInitialReleaseGates();
  for (const id of [2, 3, 4, 5]) {
    const g = gates.find((x) => x.id === id);
    assert(g, `Gate ${id} missing`);
    assert.equal(g.status, 'BLOCKED');
    assert.equal(g.blocksMainnet, true);
  }
  for (const id of [7, 8]) {
    const g = gates.find((x) => x.id === id);
    assert(g, `Gate ${id} missing`);
    assert.equal(g.status, 'TESTED');
  }
});

