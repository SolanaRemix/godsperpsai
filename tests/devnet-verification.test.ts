import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SOLANA_GENESIS_HASHES } from '../server/env.ts';
import { JupiterPerpsAdapter } from '../server/jupiter.ts';
import { NetworkController, NETWORK_PRESETS, verifyClusterGenesisHash } from '../server/network.ts';
import { DurableStore } from '../server/store.ts';
import { defaultSolanaTransactionSimulator } from '../server/walletProvider.ts';
import { verifyWalletVaultKmsHealth } from '../server/walletVault.ts';

function startMockSolanaRpc(opts: {
  genesisHash: string;
  slot?: number;
  executable?: boolean;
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

    // Switch to MAINNET stays HTTP 403 locked
    const switchAttempt = netCtrl.switchNetwork('MAINNET', 'test-operator');
    assert.equal(switchAttempt.ok, false);
    assert.equal(switchAttempt.status, 403);

    const status = netCtrl.getPublicStatus();
    assert.equal(status.mainnetLock, true);
    assert.equal(NETWORK_PRESETS.MAINNET.executionAllowed, false);
    assert.equal(status.presets?.MAINNET.executionAllowed, false);
    assert.equal(status.presets?.DEVNET.expectedGenesisHash, SOLANA_GENESIS_HASHES.DEVNET);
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
